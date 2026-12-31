import { gateCommandProcedure, REFUSAL_MESSAGE } from "./helpers/command-outbox";
import { githubAppManifestErrorMessage } from "@/lib/github-app-manifest-return";
import { z } from "zod";
import { jsonValueSchema, type JsonValue } from "@/lib/json-value";
import { RUNTIME_NAME_MAX_LENGTH } from "@/lib/runtime-limits";
import { loginViaApi } from "./helpers/login";
import { openAccountSettings } from "./helpers/sidebar";
import { expect, test, type Locator, type Route, type Request } from "@playwright/test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createTrpcClient } from "./helpers/trpc-client";
import {
  E2E_INSTANCE_ADMIN_EMAIL,
  openVerificationLink,
  seedAuthUserAndOrg,
} from "./helpers/seed-auth-user";
import { registerGithubInstallation, scriptForgeIdentity } from "./helpers/fake-forge-oauth";
import { connectFakeRuntime } from "./helpers/fake-runtime";
import {
  startFakeGitLabProvider,
  FAKE_GITLAB_BOT_TOKEN,
  FAKE_GITLAB_BOT_LOGIN,
} from "./helpers/fake-gitlab";
import {
  FAKE_GITLAB_RUNTIME_CAPABILITIES,
  fakeGitLabRuntimeResults,
} from "./helpers/fake-gitlab-runtime";
import { routeOnce, unroute } from "./helpers/routes";
import { sealedSecretInputSchema } from "@/lib/sealed-secret";

test.use({ ignoreHTTPSErrors: true });

const STATUS_FAILURE = "The setup status read failed in this test";

/**
 * `unroute` stops new calls but leaves a running handler behind. One still
 * awaiting `route.fetch()` when the test ends fails the worker with a
 * non-test error, which skips every test that depends on this setup project.
 * Register `track(handler)` and `await drain()` after unrouting it.
 */
function routeTracker() {
  const running = new Set<Promise<void>>();
  return {
    track(handler: (route: Route) => Promise<void>) {
      return (route: Route) => {
        const run = handler(route);
        running.add(run);
        const settle = () => running.delete(run);
        run.then(settle, settle);
        return run;
      };
    },
    drain: () => Promise.allSettled([...running]),
  };
}
/**
 * `route.fetch` replays the request over Playwright's own keep-alive pool. The
 * server's idle close can race a reused socket, which fails before the request
 * reaches the server, so only that failure is retried, and only for queries.
 */
async function fetchRoute(route: Route, postData?: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await route.fetch({ postData });
    } catch (error) {
      const reset =
        error instanceof Error && /socket hang up|ECONNRESET/.test(error.message) && attempt < 3;
      if (!reset) throw error;
    }
  }
}
/** The error is under `input`: it is the input's description, the only alert with the text, and no toast. */
async function expectFieldError(input: Locator, text: string) {
  await expect(input).toHaveAttribute("aria-invalid", "true");
  const id = await input.getAttribute("aria-describedby");
  if (!id) throw new Error("The invalid input names no description");
  const page = input.page();
  const alert = page.locator(`[id="${id}"]`);
  await expect(alert).toHaveAttribute("role", "alert");
  await expect(alert).toContainText(text);
  await expect(page.getByRole("alert").filter({ hasText: text })).toHaveCount(1);
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: text })).toHaveCount(0);
}
async function expectFieldCleared(input: Locator) {
  await expect(input).not.toHaveAttribute("aria-invalid", "true");
  await expect(input).not.toHaveAttribute("aria-describedby", /./);
}
test("first-run onboarding resumes runtime and forge redirects, offers each repository source and completes once", async ({
  page,
  request,
}) => {
  // One journey of dozens of page loads and two-width captures: about 40s on a
  // free machine, past 4 minutes on one contended core. The budget covers a
  // slow CI runner, and every other project in the shard depends on this one.
  test.setTimeout(600_000);
  const procedureCounts = new Map<string, number>();
  function procedures(request: Request): string[] {
    return decodeURIComponent(new URL(request.url()).pathname.split("/api/trpc/")[1] ?? "").split(
      ",",
    );
  }
  const pendingRequests = new Set<Request>();
  page.on("request", (sent) => {
    const names = procedures(sent);
    for (const procedure of names)
      procedureCounts.set(procedure, (procedureCounts.get(procedure) ?? 0) + 1);
    if (
      names.some((name) =>
        ["bootstrap.status", "runtime.list", "runtime.repositoryStatus"].includes(name),
      )
    )
      pendingRequests.add(sent);
  });
  page.on("requestfinished", (sent) => pendingRequests.delete(sent));
  page.on("requestfailed", (sent) => pendingRequests.delete(sent));
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) pendingRequests.clear();
  });
  const count = (procedure: string) => procedureCounts.get(procedure) ?? 0;
  async function assertIdleWithoutPolling() {
    await expect.poll(() => [...pendingRequests].map((sent) => sent.url())).toEqual([]);
    const statusReads = count("bootstrap.status");
    const runtimeReads = count("runtime.list");
    const repositoryReads = count("runtime.repositoryStatus");
    await page.clock.runFor(12_000);
    expect(count("bootstrap.status")).toBe(statusReads);
    expect(count("runtime.list")).toBe(runtimeReads);
    expect(count("runtime.repositoryStatus")).toBe(repositoryReads);
  }

  /** Makes the page read its status again, as a return to this tab does. */
  const returnToTab = () =>
    page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    });
  /** Starts a status read and holds it; reads the page asks for meanwhile queue behind it. */
  async function holdStatusRead() {
    const reached = Promise.withResolvers<undefined>();
    const released = Promise.withResolvers<"pass" | "fail">();
    const routes = routeTracker();
    const pattern = "**/api/trpc/**";
    const hold = routes.track(async (route) => {
      const names = procedures(route.request());
      if (!names.includes("bootstrap.status")) {
        await route.fallback();
        return;
      }
      reached.resolve(undefined);
      if ((await released.promise) === "pass") {
        await route.continue();
        return;
      }
      await route.fulfill({
        status: 500,
        json: names.map((name) => ({
          error: {
            json: {
              message: STATUS_FAILURE,
              code: -32603,
              data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: name },
            },
          },
        })),
      });
    });
    const dispose = async () => {
      released.resolve("pass");
      // A released handler must answer its route before the route is removed.
      await routes.drain();
      await page.unroute(pattern, hold);
      await routes.drain();
    };
    await page.route(pattern, hold);
    try {
      await returnToTab();
      await reached.promise;
    } catch (error) {
      await dispose();
      throw error;
    }
    return {
      release: async (outcome: "pass" | "fail") => {
        const answered = page.waitForResponse((response) =>
          procedures(response.request()).includes("bootstrap.status"),
        );
        released.resolve(outcome);
        await answered;
      },
      dispose,
    };
  }

  async function abortMutationAndRecover(
    matches: (request: Request) => boolean,
    submit: () => Promise<void>,
    assertStep: () => Promise<void>,
    mutationCount: () => number,
    commitBeforeAbort = false,
  ) {
    const before = mutationCount();
    const releaseHealth = Promise.withResolvers<undefined>();
    const healthReached = Promise.withResolvers<undefined>();
    const routes = routeTracker();
    const health = routes.track(async (route) => {
      healthReached.resolve(undefined);
      await releaseHealth.promise;
      await route.continue();
    });
    const matchUrl = "**/api/**";
    const abort = routes.track(async (route: Route) => {
      if (!matches(route.request())) {
        await route.fallback();
        return;
      }
      if (commitBeforeAbort) {
        // Commit exactly once, then lose the response to the browser.
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
      }
      await route.abort("failed");
    });
    await page.route("**/api/health", health);
    await page.route(matchUrl, abort);
    try {
      await submit();
      const disconnected = page.locator('.connection-edge[data-state="disconnected"]');
      await expect(disconnected).toBeVisible({ timeout: 15_000 });
      await healthReached.promise;
      await expect(disconnected.getByRole("status")).toHaveText("Disconnected — retrying…");
      await expect(page.locator('p[role="alert"]')).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Reload", exact: true })).toHaveCount(0);
      await expect(page.getByText("Couldn't complete the request", { exact: false })).toHaveCount(
        0,
      );
      expect(mutationCount()).toBe(before + 1);
      const recoveredStatus = page.waitForResponse(
        (response) => procedures(response.request()).includes("bootstrap.status") && response.ok(),
      );
      await unroute(page, matchUrl, abort);
      releaseHealth.resolve(undefined);
      await recoveredStatus;
      await expect(disconnected).toHaveCount(0);
      await assertStep();
      await expect(page.locator('p[role="alert"]')).toHaveCount(0);
      await assertIdleWithoutPolling();
      expect(mutationCount()).toBe(before + 1);
    } finally {
      releaseHealth.resolve(undefined);
      await unroute(page, matchUrl, abort);
      await unroute(page, "**/api/health", health);
      await routes.drain();
    }
  }

  const screenshots = process.env.UNC_AGENT_DIR
    ? path.join(process.env.UNC_AGENT_DIR, "scratch")
    : test.info().outputDir;
  mkdirSync(screenshots, { recursive: true });
  async function capture(name: string) {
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
      await page.screenshot({
        path: path.join(screenshots, `${name}-${width}.png`),
        fullPage: true,
        animations: "disabled",
      });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  async function exerciseCreation(surface: "onboarding" | "settings") {
    // The e2e server has an env App. Preview creation while keeping the real callback refusal.
    const posted: boolean[] = [];
    const routes = routeTracker();
    const preview = routes.track(async (route: Route) => {
      if (route.request().url().includes("instanceAdmin.githubApp.startManifest")) {
        const input = z
          .record(
            z.string(),
            z.object({ json: z.object({ public: z.boolean(), type: z.string() }) }),
          )
          .parse(route.request().postDataJSON());
        // Onboarding's organization login check runs on the real server.
        if (surface === "onboarding" && input["0"]?.json.type === "organization") {
          await route.continue();
          return;
        }
        const isPublic = input["0"]?.json.public;
        if (isPublic === undefined) throw new Error("Visibility missing from creation input");
        await route.fulfill({
          json: [
            {
              result: {
                data: {
                  json: {
                    actionUrl: `https://github.com/settings/apps/new?uncVisibilityPreview=${surface}`,
                    manifest: JSON.stringify({ public: isPublic }),
                  },
                },
              },
            },
          ],
        });
        return;
      }
      if (
        !route.request().url().includes("instanceAdmin.githubApp.get") &&
        !route.request().url().includes("accountGithubApp.installStatus")
      ) {
        await route.continue();
        return;
      }
      const response = await fetchRoute(route);
      const payload = jsonValueSchema.parse(await response.json());
      await route.fulfill({
        response,
        body: JSON.stringify(payload, (key, value: JsonValue) =>
          key === "configured" || key === "appConfigured" ? false : value,
        ),
      });
    });
    const githubPreview = async (route: Route) => {
      expect(route.request().method()).toBe("POST");
      const form = new URLSearchParams(route.request().postData() ?? "");
      const manifest = z
        .object({ public: z.boolean() })
        .parse(JSON.parse(form.get("manifest") ?? "null"));
      posted.push(manifest.public);
      const callback = new URL(
        "/api/admin/github-app/manifest/callback?code=preview&state=expired",
        baseURL,
      );
      await route.fulfill({ status: 302, headers: { location: callback.href }, body: "" });
    };
    // Onboarding offers App creation only with a usable public origin, which a
    // loopback e2e server never has.
    const health = (route: Route) =>
      route.fulfill({
        json: {
          status: "ok",
          externalPublicOrigin: "https://e2e-health.example.test",
          externalPublicOriginConfigured: true,
        },
      });
    await page.route("**/api/health", health);
    await page.route("**/api/trpc/**", preview);
    await page.route("https://github.com/settings/apps/new?uncVisibilityPreview=*", githubPreview);
    /** `afterCallback`: the page has just come back from the (expired) GitHub round trip. */
    const reloadSurface = async (afterCallback = false) => {
      if (surface === "settings") {
        // The callback opens settings and consumes its query params asynchronously.
        await expect(page).toHaveURL(/\/home$/);
        // The expired round trip reports itself once. At phone width that toast
        // covers the settings header, and the pointer resting on it pauses its
        // timer, so it has to be gone before the close control is clicked.
        if (afterCallback) {
          const expired = page.getByText(githubAppManifestErrorMessage("invalid_state"));
          await expect(expired).toBeVisible();
          await expect(expired).toHaveCount(0);
        }
        // The explicit close control is in the mobile settings header.
        await page.setViewportSize({ width: 375, height: 900 });
        await page.getByTestId("settings-modal-close").click();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await page.setViewportSize({ width: 1280, height: 900 });
      }
      await page.reload();
      if (surface === "settings") await openAccountSettings(page, "instance-github-app");
    };
    try {
      await reloadSurface();
      if (surface === "onboarding") {
        await expect(page.getByRole("switch", { name: "GitHub App", exact: true })).toBeChecked();
        await expect(
          page.getByRole("button", { name: "Link GitHub account", exact: true }),
        ).toHaveCount(0);
        await expect(
          page.getByRole("button", { name: "Install on GitHub", exact: true }),
        ).toHaveCount(0);
      }
      // Both surfaces pick visibility from a segmented control (pressed toggles).
      const choice = (name: string) => page.getByRole("button", { name, exact: true });
      const expectChosen = async (name: string) => {
        await expect(choice(name)).toHaveAttribute("aria-pressed", "true");
      };
      await expectChosen("Any GitHub account");
      if (surface === "settings") await page.getByTestId("github-app-org").fill("acme-inc");
      await expect(
        choice(surface === "settings" ? "Only acme-inc" : "Only my GitHub account"),
      ).toBeVisible();
      await capture(`${surface}-github-app-creation`);
      if (surface === "onboarding") {
        const owner = page.getByTestId("github-app-owner");
        await owner.getByRole("button", { name: "Organization", exact: true }).click();
        const login = page.getByTestId("onboarding-github-login");
        await login.fill("-acme-");
        await page.getByRole("button", { name: "Create GitHub App", exact: true }).click();
        await expectFieldError(login, "Invalid GitHub organization");
        expect(posted).toEqual([]);
        await login.fill("acme-inc");
        await expectFieldCleared(login);
        await owner.getByRole("button", { name: "My GitHub account", exact: true }).click();
      }
      for (const isPublic of [false, true]) {
        if (surface === "settings") await page.getByTestId("github-app-org").fill("acme-inc");
        await choice(
          isPublic
            ? "Any GitHub account"
            : surface === "settings"
              ? "Only acme-inc"
              : "Only my GitHub account",
        ).click();
        await page.getByRole("button", { name: "Create GitHub App", exact: true }).click();
        await expect.poll(() => posted.length).toBe(isPublic ? 2 : 1);
        const chosen = isPublic
          ? "Any GitHub account"
          : surface === "settings"
            ? "Only this organization"
            : "Only my GitHub account";
        await expectChosen(chosen);
        await reloadSurface(true);
        await expectChosen(chosen);
      }
      expect(posted).toEqual([false, true]);
    } finally {
      await unroute(page, "**/api/health", health);
      await unroute(page, "**/api/trpc/**", preview);
      await unroute(
        page,
        "https://github.com/settings/apps/new?uncVisibilityPreview=*",
        githubPreview,
      );
      await routes.drain();
      await reloadSurface();
    }
  }
  async function expectGithubLinkReady() {
    await expect(
      page.getByRole("button", { name: "Link GitHub account", exact: true }),
    ).toBeEnabled();
    await expect(page.getByRole("button", { name: "Install on GitHub", exact: true })).toHaveCount(
      0,
    );
  }
  async function expectConfiguredGithubFixture() {
    // API client calls bypass page response previews and prove the launcher's real App state.
    await expect(client.instanceAdmin.githubApp.get.query()).resolves.toMatchObject({
      configured: true,
      source: "env",
      metadataError: null,
      name: "unc e2e",
      ownerLogin: "e2e-owner",
    });
    const accountId = (await client.bootstrap.status.query()).progress?.accountId;
    if (!accountId) throw new Error("Onboarding account missing");
    await expect(client.accountGithubApp.installStatus.query({ accountId })).resolves.toMatchObject(
      { appConfigured: true, githubLinked: false, appCreation: null },
    );
  }
  async function captureConfiguredOnboarding() {
    let isPublic = true;
    const routes = routeTracker();
    const preview = routes.track(async (route: Route) => {
      const procedures = decodeURIComponent(
        new URL(route.request().url()).pathname.split("/api/trpc/")[1] ?? "",
      ).split(",");
      const configIndex = procedures.indexOf("instanceAdmin.githubApp.get");
      const statusIndex = procedures.indexOf("accountGithubApp.installStatus");
      if (configIndex === -1 && statusIndex === -1) return route.continue();
      const response = await fetchRoute(route);
      const payload = z.array(jsonValueSchema).parse(await response.json());
      if (configIndex !== -1)
        payload[configIndex] = {
          result: {
            data: {
              json: {
                configured: true,
                source: "db",
                createdPublic: isPublic,
                appId: 42,
                slug: "e2e-created-app",
                name: "e2e-created-app",
                ownerLogin: "e2e-owner",
                ownerType: "Organization",
                htmlUrl: "https://github.com/apps/e2e-created-app",
                webhookUrl: `${baseURL}/api/webhooks/github-app`,
                permissions: {},
                events: [],
                metadataError: null,
              },
            },
          },
        };
      if (statusIndex !== -1)
        payload[statusIndex] = {
          result: {
            data: {
              json: {
                appConfigured: true,
                githubLinked: false,
                appCreation: { public: isPublic, ownerLogin: "e2e-owner" },
              },
            },
          },
        };
      await route.fulfill({ response, body: JSON.stringify(payload) });
    });
    await page.route("**/api/trpc/**", preview);
    try {
      for (const visibility of [true, false]) {
        isPublic = visibility;
        await page.reload();
        const label = page.getByTestId("onboarding-github-created-visibility");
        const expected = isPublic ? "Created as public" : "Created as private (owner only)";
        await expect(label).toHaveText(expected);
        await expectGithubLinkReady();
        await expect(
          page.getByText("Visibility can be changed in the App's settings on GitHub.", {
            exact: true,
          }),
        ).toBeVisible();
        await capture(`onboarding-github-configured-${isPublic ? "public" : "private"}`);
        await page.reload();
        await expect(label).toHaveText(expected);
        await expectGithubLinkReady();
      }
    } finally {
      await unroute(page, "**/api/trpc/**", preview);
      await routes.drain();
      await page.reload();
    }
  }
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is not set");
  expect((await createTrpcClient(baseURL).bootstrap.status.query()).isFirstRun).toBe(true);
  await page.goto("/onboarding");
  await expect(page.getByTestId("onboarding-email")).toBeEditable();
  await page.getByTestId("onboarding-email").fill("wrong@example.com");
  const passwordInput = page.getByTestId("onboarding-password");
  await passwordInput.fill("short");
  await page.getByTestId("onboarding-register-submit").click();
  await expectFieldError(passwordInput, "Password must be at least 8 characters");
  await passwordInput.fill("password12345");
  await expectFieldCleared(passwordInput);
  await page.getByTestId("onboarding-register-submit").click();
  await expectFieldError(
    page.getByTestId("onboarding-email"),
    "Use the email set as instance admin for this server.",
  );
  await page.getByTestId("onboarding-email").fill(E2E_INSTANCE_ADMIN_EMAIL);
  await expectFieldCleared(page.getByTestId("onboarding-email"));
  // With email enabled the account step collects no organization.
  await expect(page.getByTestId("onboarding-org-handle")).toHaveCount(0);
  let signupRequests = 0;
  let bootstrapRequests = 0;
  page.on("request", (sent) => {
    const pathname = new URL(sent.url()).pathname;
    if (sent.method() !== "POST") return;
    if (pathname === "/api/account/sign-up") signupRequests++;
    if (pathname === "/api/account/bootstrap") bootstrapRequests++;
  });
  // The real signup commits the account, but its session never arrives: the
  // page must route through /login instead of bootstrapping signed out.
  // Keep the route registered until explicit cleanup: Chromium can drop the
  // login request if the last interception expires while navigation starts.
  let signupIntercepted = false;
  await page.route("**/api/account/sign-up", async (route) => {
    if (signupIntercepted || route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    signupIntercepted = true;
    const response = await route.fetch();
    const { userId } = z.object({ userId: z.string() }).parse(await response.json());
    await route.fulfill({ status: 200, json: { userId, signInRequired: true } });
  });
  await page.getByTestId("onboarding-register-submit").click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByTestId("login-email")).toBeEditable();
  expect(bootstrapRequests).toBe(0);
  expect((await createTrpcClient(baseURL).bootstrap.status.query()).isFirstRun).toBe(false);
  // Verify from a separate request context, so the browser stays signed out.
  await openVerificationLink(request, E2E_INSTANCE_ADMIN_EMAIL);
  await page.getByTestId("login-email").fill(E2E_INSTANCE_ADMIN_EMAIL);
  await page.getByTestId("login-password").fill("password12345");
  await page.getByTestId("login-submit").click();
  await expect(page).toHaveURL(/\/onboarding$/);
  await expect(page.getByTestId("onboarding-org-handle")).toBeEditable();
  await expect(page.getByText(E2E_INSTANCE_ADMIN_EMAIL, { exact: true })).toBeVisible();
  expect(bootstrapRequests).toBe(0);
  await page.getByTestId("onboarding-org-handle").fill("admin");
  await page.getByTestId("onboarding-register-submit").click();
  await expectFieldError(page.getByTestId("onboarding-org-handle"), "This name is reserved");
  expect(bootstrapRequests).toBe(0);
  await page.getByTestId("onboarding-org-handle").fill("onboarding-org");
  await expectFieldCleared(page.getByTestId("onboarding-org-handle"));
  let bootstrapReached!: (route: Route) => void;
  const bootstrapRequest = new Promise<Route>((resolve) => {
    bootstrapReached = resolve;
  });
  await routeOnce(page, "**/api/account/bootstrap", (route) => {
    bootstrapReached(route);
  });
  const register = page.getByTestId("onboarding-register-submit");
  await register.click();
  const bootstrapRoute = await bootstrapRequest;
  await expect(register).toBeDisabled();
  await expect(register).toContainText("Create organization");
  await expect(register.getByRole("status", { name: "Loading" })).toBeVisible();
  const orgHandle = page.getByTestId("onboarding-org-handle");
  await expect(orgHandle).toHaveValue("onboarding-org");
  let releaseStatus!: () => void;
  const statusReleased = new Promise<void>((resolve) => {
    releaseStatus = resolve;
  });
  let statusReached!: () => void;
  const statusRequested = new Promise<void>((resolve) => {
    statusReached = resolve;
  });
  const statusPattern = "**/api/trpc/bootstrap.status?*";
  const routes = routeTracker();
  const holdStatus = routes.track(async (route: Route) => {
    statusReached();
    await statusReleased;
    await route.continue();
  });
  await page.route(statusPattern, holdStatus);
  try {
    await bootstrapRoute.fulfill({ status: 500, json: { error: "bootstrap_failed" } });
    await statusRequested;
    await expect(
      page
        .getByTestId("onboarding-signup-error")
        .filter({ hasText: "Organization creation failed (HTTP 500): bootstrap_failed" }),
    ).toBeVisible();
    await expect(register).toBeEnabled();
    await expect(register.getByRole("status", { name: "Loading" })).not.toBeVisible();
    await expect(orgHandle).toBeEditable();
    await expect(orgHandle).toHaveValue("onboarding-org");
    await expect(
      page.getByRole("button", { name: "Create organization", exact: true }),
    ).toBeVisible();
    let retryReached!: (route: Route) => void;
    const retryRequest = new Promise<Route>((resolve) => {
      retryReached = resolve;
    });
    await routeOnce(page, "**/api/account/bootstrap", (route) => {
      retryReached(route);
    });
    await register.click();
    const retryRoute = await retryRequest;
    expect(retryRoute.request().postDataJSON()).toEqual({ slug: "onboarding-org" });
    expect(signupRequests).toBe(1);
    await expect(register).toBeDisabled();
    await expect(register.getByRole("status", { name: "Loading" })).toBeVisible();
    await retryRoute.fulfill({ status: 500, json: { error: "bootstrap_failed" } });
    await expect(
      page
        .getByTestId("onboarding-signup-error")
        .filter({ hasText: "Organization creation failed (HTTP 500): bootstrap_failed" }),
    ).toBeVisible();
    await expect(register).toBeEnabled();
    await expect(orgHandle).toHaveValue("onboarding-org");
  } finally {
    releaseStatus();
    await unroute(page, statusPattern, holdStatus);
    await routes.drain();
  }
  await page.goto("about:blank");
  await page.clock.install();
  await page.goto("/onboarding");
  await expect(page.getByText(E2E_INSTANCE_ADMIN_EMAIL, { exact: true })).toBeVisible();
  await expect(page.getByText(E2E_INSTANCE_ADMIN_EMAIL, { exact: true })).toHaveCSS(
    "font-size",
    "13px",
  );
  await capture("onboarding-organization");
  await page.getByTestId("onboarding-org-handle").fill("onboarding-org");
  const createOrganization = page.getByRole("button", { name: "Create organization", exact: true });
  await abortMutationAndRecover(
    (sent) => new URL(sent.url()).pathname === "/api/account/bootstrap" && sent.method() === "POST",
    () => createOrganization.click(),
    async () => {
      await expect(createOrganization).toBeEnabled();
      await expect(orgHandle).toHaveValue("onboarding-org");
    },
    () => bootstrapRequests,
  );
  await createOrganization.click();
  await expect(page.getByRole("heading", { name: "Create a runtime" })).toBeVisible();
  await expect(page.getByText("Dedicated to", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("runtime-toolchains")).toHaveCount(0);
  const cookies = await page.context().cookies();
  const client = createTrpcClient(baseURL, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
  const self = await client.user.getSelf.query();
  if (!self) throw new Error("Missing onboarding user");
  const accountId = (await client.bootstrap.status.query()).progress?.accountId;
  if (!accountId) throw new Error("Missing onboarding organization");
  const gitHeading = page.getByRole("heading", { name: "Connect Git", exact: true });
  const projectHeading = page.getByRole("heading", { name: "Create your first project" });
  const repoInput = page.getByTestId("onboarding-repo-url");
  const githubSource = page.getByRole("switch", {
    name: "GitHub App",
    exact: true,
    includeHidden: true,
  });
  const gitlabSource = page.getByRole("switch", {
    name: "GitLab bot",
    exact: true,
    includeHidden: true,
  });
  const patSwitch = page.getByRole("switch", {
    name: "Personal access token",
    exact: true,
    includeHidden: true,
  });
  const gitContinue = page.getByTestId("onboarding-git-continue");
  const gitSkip = page.getByTestId("onboarding-git-skip");
  const projectBack = page.getByTestId("new-project-back-git");
  const createProject = page.getByTestId("new-project-save");
  const tokenInput = page.getByTestId("onboarding-token");
  const resumeRepo = "https://github.com/e2e-owner/resume-project";
  const otherRepo = "https://github.com/e2e-other/web-app";
  const coveredRepo = "https://github.com/e2e-owner/web-app";
  const patRepo = "https://github.com/pat-owner/web-app";
  const secretMarker = "url-secret-must-not-persist";
  const pat = "ghp_onboarding-fixture-token";
  const sentTrpc: string[] = [];
  page.on("request", (sent) => {
    if (new URL(sent.url()).pathname.startsWith("/api/trpc/"))
      sentTrpc.push(`${sent.url()} ${sent.postData() ?? ""}`);
  });
  async function expectSources(source: "github" | "gitlab" | "pat" | null) {
    await expect(githubSource).toHaveAttribute("aria-checked", String(source === "github"));
    await expect(gitlabSource).toHaveAttribute("aria-checked", String(source === "gitlab"));
    await expect(patSwitch).toHaveAttribute("aria-checked", String(source === "pat"));
    await expect
      .poll(async () => (await client.bootstrap.status.query()).progress?.sources)
      .toEqual({
        github: source === "github",
        gitlab: source === "gitlab",
        pat: source === "pat",
      });
  }
  async function expectRuntimeDialog(savedRuntime: boolean) {
    const dialog = page.getByRole("alertdialog");
    await expect(dialog.getByRole("heading", { name: "Connect a runtime first?" })).toBeVisible();
    await expect(dialog).toContainText(
      savedRuntime ? "yours isn't connected yet" : "that step was skipped",
    );
    await expectSources(null);
    expect((await client.bootstrap.status.query()).progress?.draft.repoUrl).toBe(resumeRepo);
    await gitContinue.waitFor({ state: "visible" });
    await expect(gitContinue).toBeDisabled();
  }
  const skipRuntime = page.getByRole("button", { name: "Skip", exact: true });
  await abortMutationAndRecover(
    (sent) => sent.method() === "POST" && procedures(sent).includes("bootstrap.save"),
    () => skipRuntime.click(),
    async () => {
      await expect(page.getByRole("heading", { name: "Create a runtime" })).toBeVisible();
      await expect(skipRuntime).toBeEnabled();
    },
    () => count("bootstrap.save"),
  );
  await abortMutationAndRecover(
    (sent) => sent.method() === "POST" && procedures(sent).includes("bootstrap.save"),
    () => skipRuntime.click(),
    async () => {
      await expect(gitHeading).toBeVisible();
      await expect.poll(() => count("runtime.repositoryStatus")).toBeGreaterThan(0);
    },
    () => count("bootstrap.save"),
    true,
  );
  await expect(gitHeading).toBeVisible();
  await expect(repoInput).toHaveValue("");
  await expect(githubSource).toHaveCount(0);
  await expect(gitlabSource).toHaveCount(0);
  await expect(patSwitch).toHaveCount(0);
  await expect(gitContinue).toBeDisabled();
  await repoInput.fill("not a repository URL");
  await expect(githubSource).toHaveCount(0);
  await expectFieldError(repoInput, "Paste a full https:// link to the repository.");
  // Valid, but longer than the 2048 characters the onboarding draft keeps.
  const longRepoPrefix = "https://github.com/e2e-owner/";
  await repoInput.fill(`${longRepoPrefix}${"r".repeat(2049 - longRepoPrefix.length)}`);
  await expectFieldError(repoInput, "2048");
  await repoInput.fill(
    `https://oauth2:${secretMarker}@github.com/e2e-owner/resume-project?access_token=${secretMarker}#${secretMarker}`,
  );
  await expectFieldCleared(repoInput);
  await expect(gitlabSource).toBeDisabled();
  await expect(githubSource).toBeEnabled();
  await patSwitch.click();
  await expectRuntimeDialog(false);
  expect(sentTrpc.join("\n")).not.toContain(secretMarker);
  await capture("onboarding-runtime-skipped");
  await page.getByRole("alertdialog").getByRole("button", { name: "Not now" }).click();
  await expect(gitHeading).toBeVisible();
  await patSwitch.click();
  await expectRuntimeDialog(false);
  await page.getByRole("alertdialog").getByRole("button", { name: "Go back" }).click();
  await expect(page.getByRole("heading", { name: "Create a runtime" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Create a runtime" })).toBeVisible();
  await page.getByTestId("settings-runtime-name").fill("x".repeat(RUNTIME_NAME_MAX_LENGTH + 1));
  await page.getByTestId("settings-runtime-submit").click();
  await expectFieldError(
    page.getByTestId("settings-runtime-name"),
    `Name must be at most ${String(RUNTIME_NAME_MAX_LENGTH)} characters`,
  );
  await page.getByTestId("settings-runtime-name").focus();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => {
          resolve();
        }),
      ),
  );
  await page.getByTestId("settings-runtime-name").fill("First runtime");
  await expectFieldCleared(page.getByTestId("settings-runtime-name"));
  const readHeldOverCreate = await holdStatusRead();
  try {
    await page.getByTestId("settings-runtime-submit").click();
    await expect(page.getByTestId("settings-runtime-api-key")).toBeVisible();
    await readHeldOverCreate.release("pass");
  } finally {
    await readHeldOverCreate.dispose();
  }
  await expect(page.getByTestId("settings-runtime-api-key")).toBeVisible();
  const oldId = await page.getByTestId("settings-runtime-id").inputValue();
  const revealedKey = await page.getByTestId("settings-runtime-api-key").inputValue();
  const methods = page.getByTestId("settings-runtime-connect-method");
  await expect(methods.getByRole("button")).toHaveText(["Docker Compose", "Install"]);
  await expect(methods.getByRole("button", { name: "Docker Compose" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByTestId("settings-runtime-compose-env")).toHaveValue(
    `UNC_RUNTIME_ID=${oldId}\nUNC_RUNTIME_API_KEY=${revealedKey}`,
  );
  await expect(
    page.getByText("docker compose --profile runtime up -d", { exact: true }),
  ).toBeVisible();
  await capture("onboarding-connect-compose");
  await methods.getByRole("button", { name: "Install" }).click();
  await expect(methods.getByRole("button", { name: "Install" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(
    page.getByText(
      "git clone https://github.com/uncooks/unc.git && cd unc && cargo install --path runtime --locked --bin runtime --bin mem --bin doc --bin workers --bin todos",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByText("Needs a Rust toolchain.", { exact: false })).toBeVisible();
  const connection = page.locator("pre").filter({ hasText: "runtime connect" });
  await expect(connection).toContainText(`UNC_RUNTIME_API_KEY='${revealedKey}' runtime connect`);
  await expect(connection).toContainText(`--runtime-id '${oldId}'`);
  await expect(connection).toContainText("--repos-dir ~/unc-repos");
  const server = new URL(baseURL);
  await expect(connection).toContainText(
    `--url '${server.protocol === "https:" ? "wss:" : "ws:"}//${server.host}/ws/runtime'`,
  );
  await expect(connection).toContainText(`--mcp-url '${server.origin}/mcp'`);
  await expect(page.getByTestId("settings-runtime-compose-env")).toHaveCount(0);
  await capture("onboarding-connect-install");
  await methods.getByRole("button", { name: "Docker Compose" }).click();
  await expect(page.getByTestId("settings-runtime-compose-env")).toBeVisible();
  const bootReadsOnConnect = count("bootstrap.status");
  const initialRuntimeReads = count("runtime.list");
  await expect
    .poll(() => count("runtime.list"), { timeout: 15_000 })
    .toBeGreaterThanOrEqual(initialRuntimeReads + 2);
  await page.clock.runFor(12_000);
  expect(count("bootstrap.status")).toBe(bootReadsOnConnect);
  expect(
    (await client.runtime.listDedicatedToMe.query()).find((row) => row.id === oldId),
  ).toMatchObject({ kind: "dedicated", assigneeUserId: self.id, toolchains: [] });
  const repositoryReadsBeforeSkip = count("runtime.repositoryStatus");
  await page.getByTestId("onboarding-connect-skip").click();
  await expect(gitHeading).toBeVisible();
  await expect(repoInput).toHaveValue(resumeRepo);
  await expect
    .poll(() => count("runtime.repositoryStatus"))
    .toBeGreaterThan(repositoryReadsBeforeSkip);
  await githubSource.click();
  await expectRuntimeDialog(true);
  await capture("onboarding-runtime-disconnected");
  await page.getByRole("alertdialog").getByRole("button", { name: "Go back" }).click();
  await expect(page.getByRole("heading", { name: "Connect your runtime" })).toBeVisible();
  await expect(page.getByTestId("settings-runtime-api-key")).toHaveValue(revealedKey);
  await page.reload();
  await expect(
    page.getByText("The runtime key is shown only once and was lost when the page reloaded."),
  ).toBeVisible();
  await capture("onboarding-connect-lost-key");
  await expect(
    page
      .getByTestId("onboarding-connect-skip")
      .locator("..")
      .getByRole("button", { name: "Replace runtime", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Replace runtime", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await capture("onboarding-connect-replace");
  const replaceDialog = page.getByRole("alertdialog", { name: "Replace runtime?" });
  const replaceGate = await gateCommandProcedure(page, "bootstrap.replaceOnboardingRuntime");
  try {
    await replaceDialog.getByRole("button", { name: "Replace", exact: true }).click();
    await expect.poll(() => replaceGate.calls.length).toBe(1);
    await expect(replaceDialog.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(replaceDialog).toBeVisible();
    replaceGate.release("refuse");
    await expect(replaceDialog.getByTestId("onboarding-replace-error")).toHaveText(REFUSAL_MESSAGE);
    await expect(page.getByText(REFUSAL_MESSAGE, { exact: true })).toHaveCount(1);
  } finally {
    await replaceGate.dispose();
  }
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("alertdialog")).not.toBeVisible();
  await page.getByRole("button", { name: "Replace runtime", exact: true }).click();
  await expect(replaceDialog.getByTestId("onboarding-replace-error")).toHaveCount(0);
  const statusFailure = page.getByRole("alert").filter({ hasText: STATUS_FAILURE });
  const readHeldOverReplace = await holdStatusRead();
  let replacedId: string;
  try {
    await replaceDialog.getByRole("button", { name: "Replace", exact: true }).click();
    await expect(page.getByTestId("settings-runtime-api-key")).toBeVisible();
    await expect(replaceDialog).toHaveCount(0);
    replacedId = await page.getByTestId("settings-runtime-id").inputValue();
    expect(replacedId).not.toBe(oldId);
    const replacedKey = await page.getByTestId("settings-runtime-api-key").inputValue();
    expect(replacedKey).not.toBe(revealedKey);
    await readHeldOverReplace.release("fail");
    await expect(statusFailure).toBeVisible();
    await expect(page.getByTestId("settings-runtime-id")).toHaveValue(replacedId);
    await expect(page.getByTestId("settings-runtime-api-key")).toHaveValue(replacedKey);
  } finally {
    await readHeldOverReplace.dispose();
  }
  await returnToTab();
  await expect(statusFailure).toHaveCount(0);
  await expect(page.getByTestId("settings-runtime-id")).toHaveValue(replacedId);

  // Setup moves on elsewhere while this page still waits for its Replace answer.
  await page.reload();
  await page.getByRole("button", { name: "Replace runtime", exact: true }).click();
  const replaceCommitted = Promise.withResolvers<undefined>();
  const releaseAnswer = Promise.withResolvers<undefined>();
  const answerRoutes = routeTracker();
  const holdAnswer = answerRoutes.track(async (route) => {
    if (!procedures(route.request()).includes("bootstrap.replaceOnboardingRuntime")) {
      await route.fallback();
      return;
    }
    const response = await route.fetch();
    replaceCommitted.resolve(undefined);
    await releaseAnswer.promise;
    await route.fulfill({ response });
  });
  await page.route("**/api/trpc/**", holdAnswer);
  try {
    await replaceDialog.getByRole("button", { name: "Replace", exact: true }).click();
    await replaceCommitted.promise;
    const replaced = (await client.bootstrap.status.query()).progress;
    if (!replaced) throw new Error("Missing onboarding progress");
    expect(replaced.runtimeId).not.toBe(replacedId);
    await client.bootstrap.save.mutate({ revision: replaced.revision, step: "git" });
    await returnToTab();
    await expect(gitHeading).toBeVisible();
    const readAfterAnswer = page.waitForResponse(
      (response) => procedures(response.request()).includes("bootstrap.status") && response.ok(),
    );
    releaseAnswer.resolve(undefined);
    await readAfterAnswer;
    await expect(gitHeading).toBeVisible();
    await expect(page.getByRole("heading", { name: "Connect your runtime" })).toHaveCount(0);
  } finally {
    releaseAnswer.resolve(undefined);
    await answerRoutes.drain();
    await page.unroute("**/api/trpc/**", holdAnswer);
    await answerRoutes.drain();
  }
  await githubSource.click();
  await expectRuntimeDialog(true);
  await page.getByRole("alertdialog").getByRole("button", { name: "Go back" }).click();
  await expect(page.getByTestId("settings-runtime-api-key")).toBeVisible();
  const id = await page.getByTestId("settings-runtime-id").inputValue();
  const apiKey = await page.getByTestId("settings-runtime-api-key").inputValue();
  expect([oldId, replacedId]).not.toContain(id);
  expect((await client.bootstrap.status.query()).progress?.draft.repoUrl).toBe(
    "https://github.com/e2e-owner/resume-project",
  );
  const dedicated = await client.runtime.listDedicatedToMe.query();
  expect(dedicated.some((row) => row.id === oldId)).toBe(false);
  expect(dedicated.find((row) => row.id === id)).toMatchObject({
    kind: "dedicated",
    assigneeUserId: self.id,
  });
  const fakeGitlab = await startFakeGitLabProvider();
  const readsBeforeConnect = count("runtime.repositoryStatus");
  const runtime = await connectFakeRuntime(client, baseURL, {
    created: { id, apiKey },
    ackCommands: true,
    capabilities: FAKE_GITLAB_RUNTIME_CAPABILITIES,
    results: {
      ProviderOp: {
        ...fakeGitLabRuntimeResults(fakeGitlab),
        branch_rules: () => ({ ok: true, value: { requiresSignedCommits: null } }),
        registerWebhook: (command) => {
          if (command.provider !== "github" || command.repoUrl !== patRepo)
            throw new Error(`Unexpected registration target: ${command.repoUrl}`);
          return { ok: true, value: { id: "onboarding-github-pat-hook" } };
        },
        validateCredentials: (command) => ({
          ok: true,
          value: {
            login: "fixture-owner",
            email: "fixture-owner@unc.invalid",
            repoId: command.repoUrl === patRepo ? "3" : "1",
          },
        }),
        verifyGitPatRepository: ({ repoUrl, op }) => {
          if (repoUrl !== patRepo || (op.expectedRepositoryId && op.expectedRepositoryId !== "3"))
            throw new Error("Unexpected onboarding PAT repository");
          return {
            ok: true,
            value: {
              gitProvider: "github",
              repoUrl,
              repoId: "3",
              owner: { userId: "42", login: "fixture-owner", email: "fixture-owner@unc.invalid" },
              expiresAt: null,
              membershipExpiresAt: null,
            },
          };
        },
        probe: (command) => ({
          ok: true,
          value: {
            repoUrl: command.repoUrl,
            gitProvider: new URL(command.repoUrl).hostname === "github.com" ? "github" : "gitlab",
            defaultBranch: "main",
            repoId:
              command.repoUrl === otherRepo
                ? "4"
                : command.repoUrl === patRepo
                  ? "3"
                  : new URL(command.repoUrl).pathname.endsWith("/api")
                    ? "2"
                    : "1",
          },
        }),
      },
    },
  });
  try {
    await expect(page.getByRole("heading", { name: "Connect Git", exact: true })).toBeVisible();
    await expect(
      page.getByRole("navigation", { name: "Setup steps" }).getByRole("link"),
    ).toHaveCount(0);
    await expect(repoInput).toHaveValue(resumeRepo);
    await expect.poll(() => count("runtime.repositoryStatus")).toBeGreaterThan(readsBeforeConnect);
    await assertIdleWithoutPolling();
    await repoInput.fill(coveredRepo);
    await expect
      .poll(async () => (await client.bootstrap.status.query()).progress?.draft.repoUrl)
      .toBe(coveredRepo);
    await expect(githubSource).toBeEnabled();
    await expect(gitlabSource).toBeDisabled();
    const saveReached = Promise.withResolvers<undefined>();
    const saveReleased = Promise.withResolvers<undefined>();
    let saveHandled = Promise.resolve();
    const savePattern = "**/api/trpc/bootstrap.save?*";
    const holdSave = (route: Route) => {
      saveReached.resolve(undefined);
      saveHandled = saveReleased.promise.then(() => route.continue());
      return saveHandled;
    };
    await page.route(savePattern, holdSave);
    try {
      await githubSource.click();
      await saveReached.promise;
      await expect(githubSource).toBeDisabled();
      expect((await client.bootstrap.status.query()).progress?.sources.github).toBe(false);
      saveReleased.resolve(undefined);
      // The preview reload requires committed sources and a processed save response.
      await expect
        .poll(async () => (await client.bootstrap.status.query()).progress?.sources.github)
        .toBe(true);
      await expect(githubSource).toBeEnabled();
      await expect(githubSource).toBeChecked();
    } finally {
      saveReleased.resolve(undefined);
      await saveHandled;
      await unroute(page, savePattern, holdSave);
    }
    // With the App, no credential check ever runs for a URL that names no
    // repository, so the field itself says what is wrong.
    const ownerOnlyUrl = "https://github.com/acme";
    const storedRepoUrl = async () =>
      (await client.bootstrap.status.query()).progress?.draft.repoUrl;
    await repoInput.fill(ownerOnlyUrl);
    await expectFieldError(repoInput, "Enter an HTTPS repository URL.");
    await expect(gitContinue).toBeDisabled();
    // The browser keeps the invalid text in the field, not in the saved draft.
    await expect.poll(storedRepoUrl).toBe("");
    await repoInput.fill(coveredRepo);
    await expectFieldCleared(repoInput);
    await expect.poll(storedRepoUrl).toBe(coveredRepo);
    await expect(githubSource).toBeChecked();
    await expectConfiguredGithubFixture();
    await exerciseCreation("onboarding");
    await captureConfiguredOnboarding();
    await expectConfiguredGithubFixture();
    await expect(page.getByTestId("onboarding-github-created-visibility")).toHaveCount(0);
    await expectGithubLinkReady();
    await capture("onboarding-git-steps");
    await expect(gitContinue).toBeDisabled();
    let installRound = 0;
    await page.route("https://github.com/apps/*/installations/new?*", async (route) => {
      const state = new URL(route.request().url()).searchParams.get("state");
      const callback = new URL("/api/integrations/github-app/setup", baseURL);
      if (installRound < 2) callback.searchParams.set("state", state ?? "");
      callback.searchParams.set("setup_action", installRound++ === 0 ? "request" : "install");
      callback.searchParams.set("installation_id", "42");
      await route.fulfill({ status: 302, headers: { location: callback.href }, body: "" });
    });
    const identity = {
      id: 7801,
      login: "needs-reauth",
      email: E2E_INSTANCE_ADMIN_EMAIL,
      verified: true,
    };
    await scriptForgeIdentity(page, identity);
    await page.getByRole("button", { name: "Link GitHub account", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Install on GitHub", exact: true }),
    ).toBeEnabled();
    await page.reload();
    await page.getByRole("button", { name: "Install on GitHub", exact: true }).click();
    await expect(
      page.getByText("Waiting for the organization owners to approve the installation."),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByText("After the owners approve, open GitHub again to finish the install."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Continue on GitHub", exact: true }).click();
    await expect(page.getByRole("button", { name: "Reconnect GitHub", exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("button", { name: "Install on GitHub", exact: true })).toHaveCount(
      0,
    );
    const beforeUnsigned = (await client.bootstrap.status.query()).progress;
    for (const path of [
      "/api/integrations/github-app/setup?setup_action=request&state=invalid",
      "/api/admin/github-app/manifest/callback?code=untrusted&state=invalid",
      "/api/onboarding/github/link-error?error=denied",
    ]) {
      await page.goto(path);
      if (path.includes("/setup")) {
        await expect(
          page
            .getByRole("alert")
            .filter({ hasText: "This install request expired or was already used." }),
        ).toBeVisible();
        await page.reload();
        await expect(
          page
            .getByRole("alert")
            .filter({ hasText: "This install request expired or was already used." }),
        ).toBeVisible();
        await capture("onboarding-github-install-expired");
      }
      if (path.includes("/manifest/")) {
        await expect(
          page
            .getByRole("alert")
            .filter({ hasText: "This GitHub request expired. Create the App again." }),
        ).toHaveCount(0);
        await page.reload();
        await expect(
          page
            .getByRole("alert")
            .filter({ hasText: "This GitHub request expired. Create the App again." }),
        ).toHaveCount(0);
        await capture("onboarding-github-configured-no-create-expiry");
      }
      await expect(
        page.getByRole("button", { name: "Reconnect GitHub", exact: true }),
      ).toBeVisible();
      expect((await client.bootstrap.status.query()).progress?.lastGithubOutcome).toEqual(
        beforeUnsigned?.lastGithubOutcome,
      );
    }
    await scriptForgeIdentity(page, { ...identity, refuse: true });
    await page.getByRole("button", { name: "Reconnect GitHub", exact: true }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "GitHub could not be connected." }),
    ).toBeVisible();
    expect((await client.bootstrap.status.query()).progress?.lastGithubOutcome?.code).toBe(
      "link_reauth",
    );
    await capture("onboarding-git-link-error");
    await page.reload();
    await scriptForgeIdentity(page, {
      ...identity,
      login: "onboarding-owner",
      additionalInstallationIds: [43, 44],
    });
    await page.getByRole("button", { name: "Reconnect GitHub", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Install on GitHub", exact: true }),
    ).toBeEnabled();
    await page.reload();
    await page.getByRole("button", { name: "Install on GitHub", exact: true }).click();
    const connect = page.getByTestId("settings-github-app-connect");
    await expect(connect).toBeVisible();
    await expect(connect.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
    await expect(connect.locator('input[value="42"]')).toBeChecked();
    expect(
      (
        await client.directory.listAccountIntegrations.query({
          accountId: (await client.bootstrap.status.query()).progress?.accountId ?? "",
        })
      ).some((row) => row.provider === "github_app"),
    ).toBe(false);
    await page.reload();
    await page.getByTestId("settings-github-app-connect-submit").click();
    await expect(page.getByTestId("onboarding-github-installed")).toContainText(
      "Installed on e2e-owner",
    );
    await expect(page).toHaveURL(/\/onboarding$/);
    await page.reload();
    await expect(page.getByTestId("onboarding-github-installed")).toBeVisible();
    await expect(gitContinue).toBeEnabled();

    const installation = {
      installationId: 42,
      repositories: [{ id: 1, fullName: "e2e-owner/web-app" }],
    };
    const installed = async () =>
      (await client.directory.listAccountIntegrations.query({ accountId })).filter(
        (row) => row.provider === "github_app",
      );
    const [original] = await installed();
    if (!original) throw new Error("Missing GitHub installation");
    await registerGithubInstallation({
      ...installation,
      permissions: { contents: "write", metadata: "read" },
    });
    await client.accountGithubApp.refreshCoverage.mutate({ integrationId: original.id });
    const otherInstallation = {
      installationId: 43,
      repositories: [{ id: 4, fullName: "e2e-other/web-app" }],
      permissions: { contents: "write", metadata: "read" } as const,
    };
    await registerGithubInstallation(otherInstallation);
    const connections = count("accountGithubApp.connectInstallation");
    const deniedCoverage = page.waitForResponse(
      (response) =>
        procedures(response.request()).includes("projectRemotes.coverage") && response.ok(),
    );
    await page.goto("/onboarding?githubApp=connect&installationId=43");
    expect(await (await deniedCoverage).text()).toContain("Workflows write");
    await expect(connect.locator('input[value="43"]')).toBeChecked();
    await expect(gitContinue).toBeDisabled();
    expect(count("accountGithubApp.connectInstallation")).toBe(connections);
    expect(await installed()).toHaveLength(1);
    await page.getByTestId("settings-github-app-connect-submit").click();
    await expect(page).toHaveURL(/\/onboarding$/);
    expect(await installed()).toHaveLength(2);
    await expect(page.getByRole("alert").filter({ hasText: "Workflows write" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Install on GitHub", exact: true })).toHaveCount(
      0,
    );
    await expect(gitContinue).toBeDisabled();
    const corrected = {
      ...installation,
      permissions: { contents: "write", metadata: "read", workflows: "write" } as const,
    };
    const refreshInstallation = async (name: string, integrationId: string) => {
      const response = page.waitForResponse((reply) =>
        procedures(reply.request()).includes("accountGithubApp.refreshCoverage"),
      );
      await page.getByRole("button", { name, exact: true }).click();
      const reply = await response;
      expect(reply.request().postDataJSON()).toMatchObject({
        "0": { json: { integrationId } },
      });
      return reply;
    };
    await registerGithubInstallation({ ...corrected, failureStatus: 503 });
    expect((await refreshInstallation("Refresh installation", original.id)).status()).toBe(412);
    const failedRefresh = page
      .getByRole("alert")
      .filter({ hasText: "GitHub could not be reached" });
    await expect(failedRefresh).toBeVisible();
    await expect(gitContinue).toBeDisabled();
    await expect(page.getByRole("button", { name: "Install on GitHub", exact: true })).toHaveCount(
      0,
    );
    await registerGithubInstallation(corrected);
    expect((await refreshInstallation("Retry installation refresh", original.id)).ok()).toBe(true);
    await expect(failedRefresh).toHaveCount(0);
    expect(count("accountGithubApp.connectInstallation")).toBe(connections + 1);
    await expect(page.getByTestId("onboarding-github-installed")).toBeVisible();
    await expect(gitContinue).toBeEnabled();

    const other = (await installed()).find((row) => row.id !== original.id);
    if (!other) throw new Error("Missing second GitHub installation");
    await repoInput.fill(otherRepo);
    await expect(page.getByRole("alert").filter({ hasText: "Workflows write" })).toBeVisible();
    await registerGithubInstallation({ ...otherInstallation, failureStatus: 404 });
    const removed = await refreshInstallation("Refresh installation", other.id);
    expect(removed.status()).toBe(400);
    expect(await removed.text()).toContain("uninstalled");
    const unavailable = page
      .getByRole("alert")
      .filter({ hasText: "installation is no longer available" });
    await expect(unavailable).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry installation refresh" })).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Install on GitHub", exact: true }),
    ).toBeEnabled();
    const connectExisting = page.getByRole("button", {
      name: "Connect existing installation",
      exact: true,
    });
    await expect(connectExisting).toBeEnabled();
    await expect(gitContinue).toBeDisabled();

    const replacement = { ...otherInstallation, installationId: 44 };
    await registerGithubInstallation(replacement);
    await connectExisting.click();
    await connect.locator('input[value="44"]').check();
    await page.getByTestId("settings-github-app-connect-submit").click();
    await expect(connect).toHaveCount(0);
    await expect(repoInput).toHaveValue(otherRepo);
    await expect(unavailable).toHaveCount(0);
    await expect(page.getByRole("alert").filter({ hasText: "Workflows write" })).toBeVisible();
    await expect(gitContinue).toBeDisabled();
    const bound = (await installed()).find((row) => row.id !== original.id && row.id !== other.id);
    if (!bound) throw new Error("Missing replacement GitHub installation");
    await registerGithubInstallation({ ...replacement, permissions: corrected.permissions });
    expect((await refreshInstallation("Refresh installation", bound.id)).ok()).toBe(true);
    await expect(gitContinue).toBeEnabled();
    await gitContinue.click();
    await expect(projectHeading).toBeVisible();
    await projectBack.click();
    await expect(repoInput).toHaveValue(otherRepo);
    await repoInput.fill(resumeRepo);
    await expect(
      page.getByRole("button", { name: "Install on GitHub", exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId("onboarding-github-installed")).toHaveCount(0);
    await expect(gitContinue).toBeDisabled();
    await capture("onboarding-github-uncovered");
    await repoInput.fill(coveredRepo);
    await expect(page.getByTestId("onboarding-github-installed")).toBeVisible();
    await expect(gitContinue).toBeEnabled();
    const appProbeSent = page.waitForRequest((sent) =>
      procedures(sent).includes("projectRemotes.probeOnboarding"),
    );
    await gitContinue.click();
    const appProbe = z
      .record(
        z.string(),
        z.object({
          json: z.object({
            repoUrl: z.string(),
            step: z.literal("git"),
            revision: z.number().int(),
            gitToken: z.null().optional(),
          }),
        }),
      )
      .parse((await appProbeSent).postDataJSON())["0"]?.json;
    expect(appProbe?.repoUrl).toBe(coveredRepo);
    await expect(projectHeading).toBeVisible();
    await expect(createProject).toBeEnabled();
    await projectBack.click();
    await expect(gitHeading).toBeVisible();
    await expectSources("github");
    await repoInput.fill(fakeGitlab.repoUrl);
    await expect(githubSource).toBeDisabled();
    await expect(gitlabSource).toBeEnabled();
    await gitlabSource.click();
    await expectSources("gitlab");
    const steps = page.getByTestId("onboarding-gitlab-token-steps");
    await expect(steps).toContainText("Select the api and write_repository scopes");
    await expect(page.getByTestId("settings-gitlab-bot-requirements")).toContainText(
      "Scopes: api, write_repository.",
    );
    await page.getByTestId("settings-gitlab-bot-url").focus();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            resolve();
          });
        }),
    );
    await page.getByTestId("settings-gitlab-bot-url").fill("");
    await expect(page.getByTestId("settings-gitlab-bot-url")).toHaveValue("");
    await page.getByTestId("settings-gitlab-bot-token").fill("discarded-draft");
    await page.getByRole("switch", { name: "GitLab bot", exact: true }).click();
    await expect(page.getByTestId("settings-gitlab-bot-form")).toHaveCount(0);
    await page.getByRole("switch", { name: "GitLab bot", exact: true }).click();
    await expect(page.getByTestId("settings-gitlab-bot-token")).toHaveValue("");
    const hostInput = page.getByTestId("settings-gitlab-bot-url");
    await hostInput.focus();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => {
            resolve();
          }),
        ),
    );
    await hostInput.fill(new URL(fakeGitlab.repoUrl).origin);
    await page.getByTestId("settings-gitlab-bot-token").fill(FAKE_GITLAB_BOT_TOKEN);
    await page.getByTestId("settings-gitlab-bot-token").blur();
    await expect(page.getByTestId("settings-gitlab-bot-login")).toContainText(
      FAKE_GITLAB_BOT_LOGIN,
    );
    await expect(page.getByTestId("settings-gitlab-bot-add-access")).toHaveCount(0);
    await expect(page.getByTestId("settings-gitlab-bot-login")).toHaveCSS("font-size", "13px");
    await capture("onboarding-git-bot-add");
    await page.getByTestId("settings-gitlab-bot-submit").click();
    await expect(page.getByTestId("settings-gitlab-bot-form")).toHaveCount(0);
    await expect(
      page.getByRole("status").filter({ hasText: `Covered by @${FAKE_GITLAB_BOT_LOGIN}` }),
    ).toBeVisible();
    await expect(gitContinue).toBeEnabled();
    await repoInput.fill(`${new URL(fakeGitlab.repoUrl).origin}/outside/repository`);
    await expect(page.getByText("This URL is outside the selected bot's coverage.")).toBeVisible();
    await expect(gitContinue).toBeDisabled();
    await repoInput.fill(fakeGitlab.repoUrl);
    await expect(gitContinue).toBeEnabled();
    await patSwitch.click();
    await expectSources("pat");
    const patCard = page.locator("section").filter({ has: patSwitch }).last();
    const linkingNote = patCard.getByTestId("onboarding-forge-linking-note");
    await expect(linkingNote).toContainText("Set up GitLab sign-in");
    await repoInput.fill("https://github.com/acme");
    await expect(linkingNote).toHaveCount(0);
    const ownerOnlyRefusal = "Enter an HTTPS repository URL.";
    await expectFieldError(repoInput, ownerOnlyRefusal);
    await expect(gitContinue).toBeDisabled();
    // Send a valid draft, then substitute the owner-only URL on the wire to
    // exercise the server's structured field refusal independently of local validation.
    await repoInput.fill(resumeRepo);
    await expectFieldCleared(repoInput);
    const probeRefusal = "The repository probe refused this URL";
    let probeRefused = false;
    const probeRoute = async (route: Route) => {
      if (!procedures(route.request()).includes("projectRemotes.probeOnboarding"))
        return route.continue();
      const response = await fetchRoute(
        route,
        route.request().postData()?.replace(resumeRepo, ownerOnlyUrl),
      );
      const body = await response.text();
      probeRefused = body.includes(
        JSON.stringify({ inputErrors: { repoUrl: ownerOnlyRefusal } }).slice(1, -1),
      );
      await route.fulfill({ response, body: body.replaceAll(ownerOnlyRefusal, probeRefusal) });
    };
    await page.route("**/api/trpc/**", probeRoute);
    try {
      await tokenInput.fill(pat);
      await gitContinue.click();
      await expectFieldError(repoInput, probeRefusal);
      expect(probeRefused).toBe(true);
    } finally {
      await unroute(page, "**/api/trpc/**", probeRoute);
    }
    await expect(gitHeading).toBeVisible();
    await tokenInput.fill("");
    await repoInput.fill(patRepo);
    await expectFieldCleared(repoInput);
    await expect(linkingNote).toContainText(
      "link their GitHub account in Profile → Linked accounts",
    );
    await expect(patCard.getByTestId("onboarding-token")).toBeVisible();
    await expect(patCard).toContainText(
      "Fallback if the GitHub App or GitLab bot isn't an option.",
    );
    await expect(gitContinue).toBeDisabled();
    await tokenInput.fill(pat);
    await expect(gitContinue).toBeEnabled();
    await capture("onboarding-git-token");
    await expect(page.getByTestId("onboarding-step-4")).toBeInViewport();

    const probeInput = z.object({
      repoUrl: z.string(),
      step: z.enum(["git", "project"]),
      revision: z.number().int(),
      gitToken: sealedSecretInputSchema,
    });
    async function continuePat() {
      const probeSent = page.waitForRequest((sent) =>
        procedures(sent).includes("projectRemotes.probeOnboarding"),
      );
      await gitContinue.click();
      const probe = z
        .record(z.string(), z.object({ json: probeInput }))
        .parse((await probeSent).postDataJSON())["0"]?.json;
      expect(probe).toMatchObject({
        repoUrl: patRepo,
        step: "git",
        gitToken: { last4: pat.slice(-4) },
      });
      if (!probe) throw new Error("Missing repository probe input");
      expect(probe.gitToken.envelope.bind).toMatchObject({
        purpose: "git-token",
        target: "https://github.com",
      });
      await expect(projectHeading).toBeVisible();
      await expect(createProject).toBeEnabled();
      expect(sentTrpc.join("\n")).not.toContain(pat);
      const secret = probe.gitToken.envelope.ct;
      expect(
        sentTrpc
          .filter(
            (sent) =>
              !sent.includes("projectRemotes.probeOnboarding") &&
              !sent.includes("projectRemotes.createOnboarding"),
          )
          .join("\n"),
      ).not.toContain(secret);
      const browserStorage = await page.evaluate(() =>
        JSON.stringify({
          local: Object.entries(localStorage),
          session: Object.entries(sessionStorage),
        }),
      );
      expect(browserStorage).not.toContain(pat);
      expect(browserStorage).not.toContain(secret);
      const progress = (await client.bootstrap.status.query()).progress;
      expect(progress?.draft).toMatchObject({
        repoUrl: patRepo,
        connectRepository: true,
        slug: "web-app",
        source: "pat",
      });
      expect(JSON.stringify(progress?.draft)).not.toContain("envelope");
      expect(JSON.stringify(progress?.draft)).not.toContain(secret);
      return probe.gitToken;
    }
    async function expectProjectFields() {
      await expect(page.getByTestId("new-project-slug")).toHaveValue("web-app");
      await expect(page.getByTestId("new-project-description")).toBeVisible();
      await expect(page.getByTestId("new-project-memory")).toBeChecked();
      await expect(page.getByTestId("new-project-default-kinds")).toBeChecked();
      await expect(page.getByTestId("new-project-repo")).toHaveCount(0);
      await expect(page.getByTestId("new-project-token")).toHaveCount(0);
      await expect(page.getByTestId("new-project-connect-repository")).toHaveCount(0);
      await expect(page.getByTestId("onboarding-app-repositories")).toHaveCount(0);
    }

    await continuePat();
    await expectProjectFields();
    const projectSlug = page.getByTestId("new-project-slug");
    await projectSlug.fill("a".repeat(129));
    await expectFieldError(projectSlug, "Slug must be at most 128 characters");
    await projectSlug.fill("web-app");
    await expectFieldCleared(projectSlug);
    const description = "First-run project for testing repository-backed onboarding and workflows.";
    await page.getByTestId("new-project-description").fill(description);
    await expect(page.getByText(`${description.length}/333`, { exact: true })).toBeVisible();
    await expect
      .poll(async () => (await client.bootstrap.status.query()).progress?.draft.description)
      .toBe(description);

    // The staged PAT belongs to the page. A fresh mount needs a new token, and
    // a failed workflow read recovers independently of the project draft.
    const healthReached = Promise.withResolvers<undefined>();
    const healthReleased = Promise.withResolvers<undefined>();
    const routes = routeTracker();
    const holdHealth = routes.track(async (route) => {
      healthReached.resolve(undefined);
      await healthReleased.promise;
      await route.continue();
    });
    const failedPlaybook = Promise.withResolvers<undefined>();
    const releasePlaybook = Promise.withResolvers<undefined>();
    const abortPlaybook = routes.track(async (route) => {
      if (!procedures(route.request()).includes("playbook.list")) {
        await route.fallback();
        return;
      }
      failedPlaybook.resolve(undefined);
      await releasePlaybook.promise;
      await route.abort("failed");
    });
    await page.route("**/api/health", holdHealth);
    await page.route("**/api/trpc/**", abortPlaybook);
    try {
      await page.reload();
      await expect(projectHeading).toBeVisible();
      await expect(
        page.getByText("Enter the token again on the Git step. It isn't kept after a reload."),
      ).toBeVisible();
      await expect(createProject).toBeDisabled();
      await expect(projectBack).toBeEnabled();
      await expect(page.getByRole("button", { name: "Skip", exact: true })).toBeEnabled();
      await expect(page.getByTestId("new-project-description")).toHaveValue(description);
      await failedPlaybook.promise;
      releasePlaybook.resolve(undefined);
      const disconnected = page.locator('.connection-edge[data-state="disconnected"]');
      await expect(disconnected).toBeVisible();
      await healthReached.promise;
      await expect(page.getByText("Couldn't complete the request", { exact: false })).toHaveCount(
        0,
      );
      await expect(page.locator('div[role="alert"].text-destructive')).toHaveCount(0);
      const recoveredPlaybooks = page.waitForResponse(
        (response) => procedures(response.request()).includes("playbook.list") && response.ok(),
      );
      await unroute(page, "**/api/trpc/**", abortPlaybook);
      healthReleased.resolve(undefined);
      await recoveredPlaybooks;
      await expect(disconnected).toHaveCount(0);
      await expect(page.getByTestId("new-project-playbook-feature")).toBeVisible();
      await expect(createProject).toBeDisabled();
      await capture("onboarding-project-token-lost");
    } finally {
      releasePlaybook.resolve(undefined);
      healthReleased.resolve(undefined);
      await unroute(page, "**/api/trpc/**", abortPlaybook);
      await unroute(page, "**/api/health", holdHealth);
      await routes.drain();
    }
    const beforeBack = count("runtime.repositoryStatus");
    await projectBack.click();
    await expect(gitHeading).toBeVisible();
    await expect.poll(() => count("runtime.repositoryStatus")).toBeGreaterThan(beforeBack);
    await expectSources("pat");
    await expect(tokenInput).toHaveValue("");
    await expect(gitContinue).toBeDisabled();
    await tokenInput.fill(pat);
    await continuePat();
    await expectProjectFields();
    await assertIdleWithoutPolling();

    await page.getByTestId("new-project-playbook-feature").check();
    await expect
      .poll(async () => (await client.bootstrap.status.query()).progress?.draft.playbookIds.length)
      .toBeGreaterThan(0);
    await projectBack.click();
    await expect(gitHeading).toBeVisible();
    await expect(page.getByTestId("onboarding-token-replace")).toContainText(pat.slice(-4));
    await gitSkip.click();
    await expect(projectHeading).toBeVisible();
    await expectProjectFields();
    await expect(page.getByTestId("new-project-playbook-feature")).toHaveCount(0);
    await expect(page.getByTestId("new-project-playbook-collab")).toBeVisible();
    await expect(page.getByTestId("new-project-playbook-research")).toBeVisible();
    await expect(
      page.getByTestId("new-project-playbooks").getByRole("checkbox", { checked: true }),
    ).toHaveCount(0);
    expect((await client.bootstrap.status.query()).progress?.draft).toMatchObject({
      connectRepository: false,
      playbookIds: [],
    });
    expect(await client.project.listForAccount.query({ accountId })).toHaveLength(0);
    await expect(createProject).toBeEnabled();
    await capture("onboarding-project-repo-less");
    for (const action of [projectBack, page.getByRole("button", { name: "Skip", exact: true })]) {
      const saveGate = await gateCommandProcedure(page, "bootstrap.save");
      try {
        await action.click();
        await expect.poll(() => saveGate.calls.length).toBe(1);
        saveGate.release("refuse");
        const refusal = page.getByTestId("onboarding-project-step-error");
        await expect(refusal).toHaveText(REFUSAL_MESSAGE);
        await expect(page.getByText(REFUSAL_MESSAGE, { exact: true })).toHaveCount(1);
        await expect(projectHeading).toBeVisible();
        await expect(action).toBeEnabled();
      } finally {
        await saveGate.dispose();
      }
    }
    await projectBack.click();
    await expect(gitHeading).toBeVisible();
    await expectSources("pat");
    await expect(tokenInput).toHaveValue("");
    await tokenInput.fill(pat);
    const staged = await continuePat();
    await expectProjectFields();
    await expect(page.getByTestId("new-project-description")).toHaveValue(description);
    await expect(page.getByTestId("new-project-playbook-feature")).not.toBeChecked();
    await capture("onboarding-project");
    await expect(page.getByTestId("onboarding-step-5")).toBeInViewport();

    // A second tab saves the Project draft while this tab's Create is in flight:
    // the held create carries this tab's flushed revision and completes nothing.
    const tabTwoSlug = "tab-two-app";
    const heldCreate = Promise.withResolvers<Request>();
    const releaseCreate = Promise.withResolvers<undefined>();
    const raceRoutes = routeTracker();
    const holdCreate = raceRoutes.track(async (route) => {
      if (!procedures(route.request()).includes("projectRemotes.createOnboarding")) {
        await route.fallback();
        return;
      }
      heldCreate.resolve(route.request());
      await releaseCreate.promise;
      await route.continue();
    });
    await page.route("**/api/trpc/**", holdCreate);
    const otherTab = await page.context().newPage();
    try {
      await createProject.click();
      const held = await heldCreate.promise;
      const heldPayload = z
        .record(
          z.string(),
          z.object({
            json: z.object({ slug: z.string(), revision: z.number() }),
          }),
        )
        .parse(held.postDataJSON())["0"]?.json;
      const flushed = (await client.bootstrap.status.query()).progress?.revision;
      expect(heldPayload).toEqual({ slug: "web-app", revision: flushed });

      await otherTab.goto("/onboarding");
      const secondSlug = otherTab.getByTestId("new-project-slug");
      await expect(secondSlug).toBeEditable();
      const saved = otherTab.waitForResponse(
        (response) => procedures(response.request()).includes("bootstrap.save") && response.ok(),
      );
      await secondSlug.fill(tabTwoSlug);
      await saved;
      const tabTwo = (await client.bootstrap.status.query()).progress;
      expect(tabTwo?.revision).toBeGreaterThan(flushed ?? Number.POSITIVE_INFINITY);
      expect(tabTwo?.draft.slug).toBe(tabTwoSlug);

      const status = page.waitForResponse(
        (response) => procedures(response.request()).includes("bootstrap.status") && response.ok(),
      );
      await page.evaluate(() => {
        document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
      });
      await status;
      await expect(page.getByTestId("new-project-slug")).toHaveValue(tabTwoSlug);

      const answer = page.waitForResponse((response) => response.request() === held);
      releaseCreate.resolve(undefined);
      expect((await answer).status()).toBe(409);
      expect(await client.project.listForAccount.query({ accountId })).toEqual([]);
      expect((await client.bootstrap.status.query()).progress).toMatchObject({
        step: "project",
        revision: tabTwo?.revision,
        draft: { slug: tabTwoSlug },
      });
      await expect(secondSlug).toHaveValue(tabTwoSlug);
      await expect(page.getByTestId("new-project-slug")).toHaveValue(tabTwoSlug);
      await expect(createProject).toBeEnabled();
    } finally {
      releaseCreate.resolve(undefined);
      await otherTab.close();
      await unroute(page, "**/api/trpc/**", holdCreate);
      await raceRoutes.drain();
    }
    // This tab takes its slug back before the create below.
    await page.getByTestId("new-project-slug").fill("web-app");
    await expect
      .poll(async () => (await client.bootstrap.status.query()).progress?.draft.slug)
      .toBe("web-app");
    await routeOnce(page, /\/api\/trpc\/projectRemotes\.probeOnboarding(?:\?|$)/, async (route) => {
      const error = {
        error: {
          json: {
            message: "repository_runtime_required",
            code: -32012,
            data: {
              code: "PRECONDITION_FAILED",
              httpStatus: 412,
              path: "projectRemotes.probeOnboarding",
            },
          },
        },
      };
      await route.fulfill({
        json: new URL(route.request().url()).searchParams.has("batch") ? [error] : error,
      });
    });
    await createProject.click();
    const reconnect = page.getByTestId("repository-runtime-required");
    const connectRuntime = reconnect.getByRole("button", {
      name: "Connect a runtime",
      exact: true,
    });
    await expect(connectRuntime).toBeVisible();
    const connectGate = await gateCommandProcedure(page, "bootstrap.save");
    try {
      await connectRuntime.click();
      await expect.poll(() => connectGate.calls.length).toBe(1);
      connectGate.release("refuse");
      await expect(reconnect.getByTestId("onboarding-connect-runtime-error")).toHaveText(
        REFUSAL_MESSAGE,
      );
      await expect(page.getByTestId("onboarding-project-step-error")).toHaveCount(0);
      await expect(page.getByText(REFUSAL_MESSAGE, { exact: true })).toHaveCount(1);
    } finally {
      await connectGate.dispose();
    }
    const createSent = page.waitForRequest((sent) =>
      procedures(sent).includes("projectRemotes.createOnboarding"),
    );
    const reprobeSent = page.waitForRequest((sent) =>
      procedures(sent).includes("projectRemotes.probeOnboarding"),
    );
    await createProject.click();
    const reprobePayload = z
      .record(z.string(), z.object({ json: probeInput }))
      .parse((await reprobeSent).postDataJSON())["0"]?.json;
    expect(reprobePayload).toMatchObject({ repoUrl: patRepo, step: "project", gitToken: staged });
    const createPayload = z
      .record(
        z.string(),
        z.object({
          json: z.object({
            description: z.string(),
            slug: z.string(),
            preview: z.object({ repoUrl: z.string(), forgeRepoId: z.string() }),
            gitToken: sealedSecretInputSchema,
          }),
        }),
      )
      .parse((await createSent).postDataJSON())["0"]?.json;
    expect(createPayload).toMatchObject({
      preview: { repoUrl: patRepo, forgeRepoId: "3" },
      slug: "web-app",
      description,
      gitToken: staged,
    });
    expect(sentTrpc.join("\n")).not.toContain(pat);
    // The new project's manager chat, not /home.
    await expect(page).toHaveURL(/\/onboarding-org\/[a-z0-9-]+$/);
    expect((await client.bootstrap.status.query()).progress).toBeNull();
    const [project] = await client.project.listForAccount.query({ accountId });
    expect(project).toMatchObject({ slug: "web-app", repoUrl: patRepo });
    if (!project) throw new Error("Missing created onboarding project");
    expect(await client.project.get.query({ id: project.id })).toMatchObject({ description });
    expect(
      await client.projectRemotes.get.query({ accountId, projectId: project.id }),
    ).toMatchObject({
      remotes: [{ name: "origin", repoUrl: patRepo, forgeRepoId: "3" }],
    });
    const [credential] = await client.accountGitPat.list.query({ accountId });
    if (!credential) throw new Error("Missing first-run PAT");
    expect(
      await client.accountGitPat.get.query({ accountId, integrationId: credential.id }),
    ).toMatchObject({
      accessMode: "selected_projects",
      grantedProjectIds: [project.id],
      secretLast4: pat.slice(-4),
      coverage: [{ repoUrl: patRepo, forgeRepoId: "3" }],
    });
    await page.goto("/home");
    await page.setViewportSize({ width: 1280, height: 900 });
    await openAccountSettings(page, "instance-github-app");
    await expect(page.getByTestId("instance-github-app-settings")).toBeVisible();
    await expect(page.getByTestId("github-app-id")).toHaveCSS("font-size", "13px");
    await capture("instance-github-app-settings");
    await expect(page.getByTestId("github-app-visibility")).toHaveCount(0);
    await exerciseCreation("settings");
    await page.goto("/onboarding");
    await expect(page).toHaveURL(/\/home$/);
    const second = await seedAuthUserAndOrg(request, {
      email: "second-onboarding@example.com",
      password: "password12345",
      handle: "second-onboarding",
      organizationHandle: "second-onboarding",
    });
    expect(second.organizationId).toBeTruthy();
    await loginViaApi(page, second);
    // The browser already held the first user's session; the login must replace it.
    const secondCookies = await page.context().cookies();
    const secondClient = createTrpcClient(
      baseURL,
      secondCookies.map((c) => `${c.name}=${c.value}`).join("; "),
    );
    expect((await secondClient.user.getSelf.query())?.email).toBe(second.email);
    await page.goto("/onboarding");
    await expect(page).toHaveURL(/\/home$/);
  } finally {
    await runtime.close();
    await fakeGitlab.close();
  }
});
