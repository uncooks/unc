import { openAccountSettings } from "./helpers/sidebar";
import {
  forgeClient,
  forgeIdentity,
  linkForge,
  registerGitlabInstance,
  seedForgeUser,
  signOutViaUi,
} from "./helpers/forge-oauth";
import { scriptForgeIdentity } from "./helpers/fake-forge-oauth";
import { loginViaApi } from "./helpers/login";
import { test, expect } from "@playwright/test";
import { isTRPCClientError } from "@trpc/client";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) {
    throw new Error("Playwright baseURL is not set");
  }
  return base;
}

test.describe("auth (Playwright)", () => {
  test("unregistered auth extension mounts return JSON 404s", async ({ request }) => {
    for (const path of ["/api/cloud/v1/x", "/.well-known/openid-configuration"]) {
      const response = await request.get(path, { maxRedirects: 0 });
      expect(response.status(), path).toBe(404);
      expect(response.headers()["content-type"], path).toContain("application/json");
      expect(await response.json(), path).toEqual({ error: "not_found" });
    }
  });

  test("unmatched and retired API paths return a JSON 404 instead of the page redirect", async ({
    request,
  }) => {
    for (const [method, path] of [
      ["GET", "/api/v1/tasks"],
      ["POST", "/api/v1/tasks"],
      ["GET", "/api/v1/tasks/1"],
      ["POST", "/api/v1/tasks/1/cancel"],
      ["POST", "/api/v1/tasks/1/messages"],
    ] as const) {
      const response = await request.fetch(path, { method, maxRedirects: 0 });
      expect(response.status(), `${method} ${path}`).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
  });

  test("unc cloud is link-only and never offered on the login form", async ({ page }) => {
    await page.goto("/login");
    await expect(page.getByTestId("login-submit")).toBeVisible();
    await expect(page.getByRole("button", { name: /unc cloud/i })).toHaveCount(0);
    const origin = projectBaseURL();
    const response = await page.request.post("/api/auth/sign-in/social", {
      headers: { Origin: origin },
      data: { provider: "unc_cloud", callbackURL: `${origin}/home` },
      maxRedirects: 0,
    });
    expect(response.status()).toBe(403);
    expect(await response.json()).toMatchObject({ code: "cloud_link_failed" });
    expect(await (await page.request.get("/api/auth/get-session")).json()).toBeNull();
  });

  test("login completion refuses a missing session", async ({ page }) => {
    await page.goto("/login/complete");
    await expect(
      page.getByRole("alert").filter({ hasText: "Sign-in could not be completed:" }),
    ).toHaveText("Sign-in could not be completed: the sign-in did not create a session");
    await expect(page.getByRole("link", { name: "Sign in again" })).toHaveAttribute(
      "href",
      "/login",
    );
    await page.goto("/login/complete?next=%2Fhome%3Fretry%3D1");
    await expect(page.getByRole("link", { name: "Sign in again" })).toHaveAttribute(
      "href",
      "/login?next=%2Fhome%3Fretry%3D1",
    );
    await page.goto("/login/complete?next=%2F.%2F%2Fevil.example%2Fx");
    await expect(page.getByRole("link", { name: "Sign in again" })).toHaveAttribute(
      "href",
      "/login",
    );
  });

  test("tRPC account.get without session returns UNAUTHORIZED", async () => {
    const client = createTrpcClient(projectBaseURL());
    let caught = false;
    try {
      await client.account.get.query();
    } catch (e) {
      caught = true;
      if (!isTRPCClientError(e)) {
        throw new Error(`Expected TRPCClientError, got ${String(e)}`);
      }
      expect(e.data?.code).toBe("UNAUTHORIZED");
    }
    expect(caught).toBe(true);
  });

  test.describe("signed-out paths that name no page", () => {
    // The 404 page must be in the server HTML, not only in the client payload.
    test.use({ javaScriptEnabled: false });

    function withoutScripts(html: string): string {
      return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
    }

    test("answer a server-rendered 404 instead of the sign-in redirect", async ({
      page,
      request,
    }) => {
      // Requested through Node's URL parser, which keeps `%63` encoded.
      for (const path of [
        "/.env.old",
        "/ads.txt",
        "/assets/wordmark.svg",
        "/acme/web/x.json",
        "/email/x.json",
        "/%63laim/x.json",
      ]) {
        const response = await request.get(path, { maxRedirects: 0 });
        expect(response.status(), path).toBe(404);
        expect(response.headers().location, path).toBeUndefined();
        const html = withoutScripts(await response.text());
        expect(html, path).toContain("Page not found</h1>");
        expect(html, path).toMatch(/<a [^>]*href="\/login"[^>]*>Sign in<\/a>/);
      }
      for (const path of ["/.env.old", "/assets/wordmark.svg"]) {
        const response = await page.goto(path);
        expect(response?.status(), path).toBe(404);
        await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
        await expect(page.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login");
      }
    });

    test("keep the sign-in redirect for page-shaped paths and serve public files", async ({
      request,
    }) => {
      for (const [path, next] of [
        ["/concepts/goals", "%2Fconcepts%2Fgoals"],
        ["/home", "%2Fhome"],
      ] as const) {
        const response = await request.get(path, { maxRedirects: 0 });
        expect(response.status(), path).toBe(307);
        const location = new URL(response.headers().location ?? "", projectBaseURL());
        expect(location.pathname + location.search, path).toBe(`/login?next=${next}`);
      }
      for (const path of ["/email/wordmark-dark.png", "/email/wordmark-dark%2Epng"]) {
        const response = await request.get(path, { maxRedirects: 0 });
        expect(response.status(), path).toBe(200);
        expect(response.headers()["content-type"], path).toBe("image/png");
      }
    });
  });

  test.describe("login UI", () => {
    // Same seeded user; parallel tests can race Better Auth / session state.
    test.describe.configure({ mode: "serial" });

    let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;

    test.beforeAll(async ({ request }, testInfo) => {
      const w = testInfo.workerIndex;
      const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
      seed = await seedAuthUserAndOrg(request, {
        email: `pw-e2e-${unique}@example.com`,
        password: "password12345",
        handle: `pwe2e-${unique}`,
        organizationHandle: `e2e-org-${unique}`,
      });
    });

    test("shows error for wrong password", async ({ page }) => {
      await page.goto("/login");
      await page.getByTestId("login-email").fill(seed.email);
      await page.getByTestId("login-password").fill("not-the-password");
      const signInRes = page.waitForResponse(
        (r) => r.url().includes("/api/auth/sign-in/email") && r.request().method() === "POST",
      );
      await page.getByTestId("login-submit").click();
      await signInRes;
      await expect(page.getByTestId("login-alert-title")).toHaveText("Could not sign in");
    });

    test("signs in, reaches projects shell, then tRPC account.get returns active organization slug", async ({
      page,
    }) => {
      const origin = projectBaseURL();
      await page.goto("/login");
      await page.getByTestId("login-email").fill(seed.email);
      await page.getByTestId("login-password").fill(seed.password);
      await page.getByTestId("login-submit").click();
      await page.waitForURL("/home");
      // `/home` is the signed-in landing: the app shell with a placeholder
      // until a project is selected from the sidebar. The origin root belongs
      // to the promo site, which this app does not serve.
      await expect(page.getByText("Select a project from the sidebar")).toBeVisible();

      await page.request.post("/api/account/ensure-active", {
        headers: { "Content-Type": "application/json", Origin: origin },
      });

      const cookies = await page.context().cookies();
      const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      const client = createTrpcClient(projectBaseURL(), cookieHeader);
      const account = await client.account.get.query();
      expect(account.slug).toBe(seed.organizationHandle);
    });
  });
});

test("forgot password emails a reset link that sets a new password", async ({ page, request }) => {
  const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-reset-${unique}@example.com`,
    password: "password12345",
    handle: `pwreset-${unique}`,
    organizationHandle: `e2e-reset-${unique}`,
  });
  await page.goto("/login");
  await expect(page.getByTestId("login-forgot-password")).toHaveAttribute(
    "href",
    "/forgot-password",
  );
  await page.goto("/forgot-password");
  await page.getByTestId("forgot-password-email").fill(seed.email);
  await page.getByTestId("forgot-password-submit").click();
  await expect(page.getByTestId("forgot-password-sent")).toBeVisible();

  const sent = await createTrpcClient(projectBaseURL()).e2e.sentEmails.query({
    to: seed.email,
    tag: "password-reset",
  });
  const link = /^Reset password: (\S+)$/m.exec(sent.at(-1)?.text ?? "")?.[1];
  if (!link) throw new Error("no password reset email");
  await page.goto(link);
  await page.getByTestId("reset-password-new").fill("new-password-12345");
  await page.getByTestId("reset-password-confirm").fill("new-password-12345");
  await page.getByTestId("reset-password-submit").click();
  await page.waitForURL("/login?reset=1");
  await expect(page.getByTestId("login-password-updated")).toBeVisible();

  await page.getByTestId("login-email").fill(seed.email);
  await page.getByTestId("login-password").fill(seed.password);
  await page.getByTestId("login-submit").click();
  await expect(page.getByTestId("login-alert-title")).toHaveText("Could not sign in");
  await page.getByTestId("login-password").fill("new-password-12345");
  await page.getByTestId("login-submit").click();
  await page.waitForURL("/home");

  await page.goto(link);
  await page.getByTestId("reset-password-new").fill("another-password-123");
  await page.getByTestId("reset-password-confirm").fill("another-password-123");
  await page.getByTestId("reset-password-submit").click();
  await expect(page.getByTestId("reset-password-invalid")).toBeVisible();
});

test.describe("forge OAuth sign-in", () => {
  test.use({ ignoreHTTPSErrors: true });
  test.describe.configure({ timeout: 90_000 });

  for (const provider of ["github", "gitlab"] as const) {
    test(`linked ${provider} identity signs in through the top provider button`, async ({
      page,
      request,
    }) => {
      const seed = await seedForgeUser(request, `oauth-${provider}`);
      const identity = forgeIdentity(seed.email, `login-${provider}`);
      await loginViaApi(page, seed);
      await page.goto("/home");
      await openAccountSettings(page, "profile");
      await linkForge(page, provider, identity);
      await signOutViaUi(page);
      await scriptForgeIdentity(page, identity);
      await page.goto("/login?next=%2Fhome");
      await page
        .getByRole("button", {
          name: `Continue with ${provider === "github" ? "GitHub" : "GitLab"}`,
          exact: true,
        })
        .click();
      await page.waitForURL("/home");
      await expect(page.getByText("Select a project from the sidebar")).toBeVisible();
      const client = await forgeClient(page);
      expect((await client.account.get.query()).slug).toBe(seed.organizationHandle);
      const linked = await client.linkedAccounts.list.query();
      expect(linked.rows.find((row) => row.providerId === provider)?.link?.forgeLogin).toBe(
        identity.login,
      );
    });
  }

  for (const scenario of ["no-user", "unverified", "verified-unlinked"] as const) {
    test(`refuses ${scenario} forge identity without creating a signed-in session`, async ({
      page,
      request,
    }) => {
      const seed = await seedForgeUser(request, "oauth-refuse");
      const identity = forgeIdentity(
        scenario === "no-user" ? `missing-${seed.email}` : seed.email,
        "refused-login",
      );
      identity.verified = scenario !== "unverified";
      await scriptForgeIdentity(page, identity);
      await page.goto("/login");
      await page.getByRole("button", { name: "Continue with GitHub", exact: true }).click();
      await expect(page.getByTestId("login-alert-title")).toHaveText("Could not sign in");
      await expect(
        page.getByRole("alert").filter({ has: page.getByTestId("login-alert-title") }),
      ).toContainText(
        "No unc user is linked to this GitHub account. Sign in to unc and link it in Profile settings. If you don’t have an account, ask an admin for an invitation.",
      );
      const session = await page.request.get("/api/auth/get-session");
      expect(await session.json()).toBeNull();
      await page.getByTestId("login-email").fill(seed.email);
      await page.getByTestId("login-password").fill(seed.password);
      await page.getByTestId("login-submit").click();
      await page.waitForURL("/home");
      expect(
        (await (await forgeClient(page)).linkedAccounts.list.query()).rows.find(
          (row) => row.providerId === "github",
        )?.link,
      ).toBeNull();
    });
  }

  test("provider retry keeps a validated next", async ({ page, request }) => {
    const seed = await seedForgeUser(request, "oauth-retry-next");
    const github = page.getByRole("button", { name: "Continue with GitHub", exact: true });
    const refusal = page.getByTestId("login-alert-title");
    // The OAuth error callback, not a local start failure, which shares the alert title.
    const providerErrorReturn = (url: URL) =>
      url.pathname === "/login" &&
      url.searchParams.get("provider") === "github" &&
      url.searchParams.has("error");
    const linked = forgeIdentity(seed.email, "accepted-retry");
    await loginViaApi(page, seed);
    await page.goto("/home");
    await openAccountSettings(page, "profile");
    await linkForge(page, "github", linked);
    await signOutViaUi(page);
    await scriptForgeIdentity(page, forgeIdentity(`missing-${seed.email}`, "refused-retry"));

    await page.goto("/login?next=%2F.%2F%2Fevil.example%2Fx");
    await github.click();
    await page.waitForURL(providerErrorReturn);
    await expect(refusal).toHaveText("Could not sign in");
    expect(new URL(page.url()).searchParams.has("next")).toBe(false);

    await page.goto("/login?next=%2Fhome%3Fretry%3D1");
    await github.click();
    await page.waitForURL(providerErrorReturn);
    await expect(refusal).toHaveText("Could not sign in");
    expect(new URL(page.url()).searchParams.get("next")).toBe("/home?retry=1");

    await scriptForgeIdentity(page, linked);
    await github.click();
    await page.waitForURL(
      (url) => url.pathname === "/home" && url.searchParams.get("retry") === "1",
    );
  });

  test("self-hosted accordion remembers organization and host after refusal", async ({
    page,
    request,
  }) => {
    const seed = await seedForgeUser(request, "oauth-self");
    await loginViaApi(page, seed);
    await page.goto("/home");
    const instance = await registerGitlabInstance(page, seed.organizationId);
    await signOutViaUi(page);
    await scriptForgeIdentity(page, forgeIdentity(seed.email, "unlinked-self-hosted"));
    await page.getByRole("button", { name: "Self-hosted?", exact: true }).click();
    const form = page.getByTestId("login-self-hosted-form");
    await form.getByLabel("Organization", { exact: true }).fill(seed.organizationHandle);
    await form.getByLabel("GitLab URL", { exact: true }).fill(instance.origin);
    await form
      .getByRole("button", { name: "Continue with self-hosted GitLab", exact: true })
      .click();
    await expect(page.getByTestId("login-alert-title")).toHaveText("Could not sign in");
    await expect(
      page.getByRole("alert").filter({ has: page.getByTestId("login-alert-title") }),
    ).toContainText(
      "No unc user is linked to this GitLab account. Sign in to unc and link it in Profile settings. If you don’t have an account, ask an admin for an invitation.",
    );
    await expect(page.getByRole("button", { name: "Self-hosted?", exact: true })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await expect(form.getByLabel("Organization", { exact: true })).toHaveValue(
      seed.organizationHandle,
    );
    await expect(form.getByLabel("GitLab URL", { exact: true })).toHaveValue(instance.origin);
    await expect(form).toContainText("Prefilled from your last self-hosted sign-in.");
    await page.reload();
    await expect(page.getByRole("button", { name: "Self-hosted?", exact: true })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await expect(form.getByLabel("Organization", { exact: true })).toHaveValue(
      seed.organizationHandle,
    );
    await expect(form.getByLabel("GitLab URL", { exact: true })).toHaveValue(instance.origin);
  });
});
