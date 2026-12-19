import dns from "node:dns";
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Locator,
  type Page,
  type Response,
} from "@playwright/test";
import {
  ACCOUNT_SUBDOMAINS_HOST,
  ACCOUNT_SUBDOMAINS_SLUGS,
  accountSubdomainsOrigin,
  accountSubdomainsRollback,
} from "./harness/account-subdomains";
import { scriptForgeIdentity } from "./helpers/fake-forge-oauth";
import {
  forgeClient,
  forgeIdentity,
  linkForge,
  registerGitlabInstance,
  signOutViaUi,
} from "./helpers/forge-oauth";
import { gotoResolved } from "./helpers/nav";
import { E2E_INSTANCE_ADMIN_EMAIL, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { openAccountSettings, openProjectSettings } from "./helpers/sidebar";

const [acme, beta] = ACCOUNT_SUBDOMAINS_SLUGS;
const SESSION_COOKIE = "better-auth.session_token";
const user = {
  organizationHandle: acme,
  email: "tenant-owner@e2e.example.com",
  password: "tenant-owner-password",
  handle: "tenant-owner",
};

// Chromium has its own DNS mapping. Node-based seed/request helpers need only
// the apex, preserving the HTTP Host and the actual cookie domain.
const systemLookup = dns.lookup;
const systemAsyncLookup = dns.promises.lookup;
test.beforeAll(() => {
  dns.lookup = new Proxy(systemLookup, {
    apply(target, thisArg, args: Parameters<typeof systemLookup>) {
      args[0] = loopbackHostname(args[0]);
      Reflect.apply(target, thisArg, args);
    },
  });
  dns.promises.lookup = new Proxy(systemAsyncLookup, {
    apply(target, thisArg, args: Parameters<typeof systemAsyncLookup>) {
      args[0] = loopbackHostname(args[0]);
      return Reflect.apply(target, thisArg, args) as Promise<
        dns.LookupAddress | dns.LookupAddress[]
      >;
    },
  });
});
test.afterAll(() => {
  dns.lookup = systemLookup;
  dns.promises.lookup = systemAsyncLookup;
});

function loopbackHostname(host: string): string {
  return host === ACCOUNT_SUBDOMAINS_HOST ? "127.0.0.1" : host;
}

function requireBaseURL(baseURL: string | undefined): string {
  if (!baseURL) throw new Error("Missing Playwright baseURL");
  return baseURL;
}

async function waitForHydration(control: Locator): Promise<void> {
  await expect
    .poll(() =>
      control.evaluate((el) => Object.keys(el).some((key) => key.startsWith("__reactProps$"))),
    )
    .toBe(true);
}

async function submitPassword(page: Page): Promise<void> {
  const submit = page.getByTestId("login-submit");
  await waitForHydration(submit);
  await page.getByTestId("login-email").fill(user.email);
  await page.getByTestId("login-password").fill(user.password);
  await submit.click();
  await expect(page).toHaveURL("/home");
  await expect(page.getByTestId("sidebar-account-menu-trigger")).toBeVisible();
}

async function sessionCookies(context: BrowserContext, url: string) {
  return (await context.cookies(url)).filter(({ name }) => name === SESSION_COOKIE);
}

async function navigateForHttpStatus(page: Page, url: string): Promise<Response> {
  const [response] = await Promise.all([
    page.waitForResponse(
      (response) => response.url() === url && response.request().isNavigationRequest(),
    ),
    page.goto(url).catch((error) => {
      // Chromium refuses to commit an empty 404 as a document. The actual
      // network response still arrives and the caller asserts its status.
      if (
        !(error instanceof Error) ||
        !error.message.includes("net::ERR_HTTP_RESPONSE_CODE_FAILURE")
      )
        throw error;
    }),
  ]);
  return response;
}

async function seedTenantOwner(request: APIRequestContext, apex: string) {
  // An isolated server is pristine. Reserve the first-run onboarding flow
  // for a separate, unverified user so it doesn't intercept this journey.
  const firstUser = await request.post("/api/account/sign-up", {
    headers: { Origin: apex },
    data: { email: E2E_INSTANCE_ADMIN_EMAIL, password: user.password, handle: "tenant-first-run" },
  });
  expect(firstUser.ok(), await firstUser.text()).toBe(true);
  expect(await firstUser.json()).toMatchObject({ verificationRequired: true });
  return seedAuthUserAndOrg(request, user);
}

if (!accountSubdomainsRollback()) {
  test.use({ ignoreHTTPSErrors: true });
  test("shares the apex session, navigates and renames on the tenant, and returns there from OAuth", async ({
    browser,
    page,
    request,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const apex = requireBaseURL(baseURL);
    const acmeOrigin = accountSubdomainsOrigin(acme, apex);
    const betaOrigin = accountSubdomainsOrigin(beta, apex);
    const seed = await seedTenantOwner(request, apex);

    await page.goto("/login");
    await submitPassword(page);
    const [sharedSession] = await sessionCookies(page.context(), acmeOrigin);
    expect(sharedSession?.domain).toBe(`.${ACCOUNT_SUBDOMAINS_HOST}`);

    const client = await forgeClient(page);
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: "workspace",
    });
    const otherAccount = await client.account.create.mutate({ slug: beta });
    const otherProject = await client.projectRemotes.createForAccount.mutate({
      accountId: otherAccount.id,
      slug: "other-workspace",
    });
    if (!project || !otherProject) throw new Error("Missing project fixture");

    // Signed out, the tenant's short project path keeps its sign-in redirect,
    // while a path that names no page under it is a 404.
    const signedOut = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      const visitor = await signedOut.newPage();
      await visitor.goto(`${acmeOrigin}/${project.slug}`);
      await expect(visitor).toHaveURL(
        `${acmeOrigin}/login?next=${encodeURIComponent(`/${project.slug}`)}`,
      );
      const missing = await visitor.goto(`${acmeOrigin}/${project.slug}/x.json`);
      expect(missing?.status()).toBe(404);
      await expect(visitor.getByRole("heading", { name: "Page not found" })).toBeVisible();
    } finally {
      await signedOut.close();
    }
    const role = await client.role.create.mutate({
      projectId: project.id,
      name: "Coordinator",
      description: "Tenant task coordinator",
      systemPrompt: "Coordinate the task",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Missing coordinator role");
    const workflow = await client.workflow.create.mutate({
      projectId: project.id,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Missing coordinator workflow");
    const task = await client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      slug: "tenant-navigation",
      title: "Tenant navigation",
      content: "Check tenant navigation.",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    const instance = await registerGitlabInstance(page, seed.organizationId);
    await openAccountSettings(page, "profile");
    const identity = forgeIdentity(null, "tenant-tanuki");
    await linkForge(page, instance.providerId, identity);

    const hydrationErrors: string[] = [];
    page.on("pageerror", (error) => hydrationErrors.push(error.message));
    page.on("console", (message) => {
      if (
        message.type() === "error" &&
        /hydration|hydrat(?:e|ing)|Minified React error #418/.test(message.text())
      ) {
        hydrationErrors.push(message.text());
      }
    });
    const main = page.getByRole("main");
    await gotoResolved(page, `${acmeOrigin}/api/go/task/${task.id}`);
    await expect(page).toHaveURL(`${acmeOrigin}/${project.slug}/${String(task.number)}`);
    await expect(
      page.getByTestId(`sidebar-task-link-${task.id}`).locator("visible=true"),
    ).toHaveClass(/task-sel/);

    const projectLink = page
      .getByTestId(`sidebar-project-link-${project.id}`)
      .locator("visible=true");
    await expect(projectLink).toHaveAttribute("href", `/${project.slug}`);
    await expect(
      page.getByTestId(`sidebar-project-link-${otherProject.id}`).locator("visible=true"),
    ).toHaveAttribute("href", `${betaOrigin}/${otherProject.slug}`);
    // A native Next sidebar Link moves from the task page to the project page.
    // The marker would disappear in a new document even after an identical UI render.
    await page.evaluate(() => {
      document.documentElement.dataset.tenantNavigation = "initial";
    });
    await projectLink.click();
    await expect(page).toHaveURL(`${acmeOrigin}/${project.slug}`);
    await expect(main.getByRole("heading", { name: project.slug, exact: true })).toBeVisible();
    await expect(main.getByTestId("project-manager-composer")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-tenant-navigation", "initial");

    await openProjectSettings(page, project.id);
    const slug = page
      .getByRole("dialog")
      .getByRole("textbox", { name: "Project slug", exact: true });
    await expect(slug).toHaveValue(project.slug);
    await slug.fill("renamed-workspace");
    await slug.press("Enter");
    await page.getByTestId("project-slug-rename-confirm").click();
    await expect(page).toHaveURL(`${acmeOrigin}/renamed-workspace`);
    await expect(page.getByRole("dialog", { name: "renamed-workspace" })).toBeVisible();
    await expect(slug).toHaveValue("renamed-workspace");
    await expect(page.locator("html")).toHaveAttribute("data-tenant-navigation", "initial");
    expect(hydrationErrors).toEqual([]);

    await signOutViaUi(page);
    const returnPath = "/renamed-workspace";
    await page.goto(`${acmeOrigin}/login?next=${encodeURIComponent(returnPath)}`);
    await expect(page.getByText("Sign in to acme", { exact: true })).toBeVisible();
    await expect(page.getByTestId("login-self-hosted-toggle")).toHaveCount(0);
    const provider = page.getByRole("button", {
      name: `Sign in with ${new URL(instance.origin).host}`,
      exact: true,
    });
    await expect(provider).toBeVisible();
    await scriptForgeIdentity(page, identity);
    await waitForHydration(provider);
    const oauthStart = page.waitForRequest(
      (req) => req.method() === "POST" && req.url() === `${acmeOrigin}/api/auth/sign-in/social`,
    );
    const apexCallback = page.waitForRequest((req) => {
      const url = new URL(req.url());
      return (
        req.isNavigationRequest() &&
        url.origin === apex &&
        url.pathname === `/api/auth/callback/${instance.providerId}` &&
        url.searchParams.has("code")
      );
    });
    const tenantComplete = page.waitForRequest((req) => {
      const url = new URL(req.url());
      return (
        req.isNavigationRequest() &&
        url.origin === acmeOrigin &&
        url.pathname === "/login/complete" &&
        url.searchParams.get("next") === returnPath
      );
    });
    await Promise.all([oauthStart, apexCallback, tenantComplete, provider.click()]);
    await expect(page).toHaveURL(`${acmeOrigin}${returnPath}`);
    await expect(
      main.getByRole("heading", { name: "renamed-workspace", exact: true }),
    ).toBeVisible();
  });
} else {
  test("flag-off sign-in replaces a shared cookie and tenant routes reject even a live session", async ({
    page,
    request,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    const apex = requireBaseURL(baseURL);
    const acmeOrigin = accountSubdomainsOrigin(acme, apex);
    await seedTenantOwner(request, apex);

    await page.goto("/login");
    await submitPassword(page);
    const [original] = await sessionCookies(page.context(), apex);
    if (!original) throw new Error("Expected an apex session to revoke");
    expect(original.domain).toBe(ACCOUNT_SUBDOMAINS_HOST);

    await signOutViaUi(page);
    await expect.poll(() => sessionCookies(page.context(), apex)).toHaveLength(0);
    const revoked = await page.request.get("/api/auth/get-session", {
      headers: { Cookie: `${SESSION_COOKIE}=${original.value}` },
    });
    expect(revoked.ok()).toBe(true);
    expect(await revoked.json()).toBeNull();
    // Simulate the shared cookie retained by a browser after the flag is turned
    // off. Its token comes from the real session just revoked by sign-out.
    await page.context().addCookies([{ ...original, domain: `.${ACCOUNT_SUBDOMAINS_HOST}` }]);
    expect(await sessionCookies(page.context(), acmeOrigin)).toEqual([
      expect.objectContaining({ name: SESSION_COOKIE, value: original.value }),
    ]);
    const signIn = page.waitForRequest(
      (req) => req.method() === "POST" && req.url() === `${apex}/api/auth/sign-in/email`,
    );
    const [signInRequest] = await Promise.all([signIn, submitPassword(page)]);
    expect(await signInRequest.headerValue("cookie")).toContain(
      `${SESSION_COOKIE}=${original.value}`,
    );
    const fresh = await sessionCookies(page.context(), apex);
    expect(fresh).toEqual([expect.objectContaining({ domain: ACCOUNT_SUBDOMAINS_HOST })]);
    expect(fresh[0]?.value).not.toBe(original.value);
    // Playwright's cookie listing matches host-only cookies by suffix too, so
    // inspect an actual Chromium request to prove the new cookie isn't sent.
    const tenantSessionURL = `${acmeOrigin}/api/auth/get-session`;
    const anonymousTenantResponse = await navigateForHttpStatus(page, tenantSessionURL);
    expect((await anonymousTenantResponse.request().headerValue("cookie")) ?? "").not.toContain(
      SESSION_COOKIE,
    );
    // A browser may still hold a valid shared cookie immediately after a
    // rollback, before it signs in or out again. Send one to the disabled host.
    const freshSession = fresh[0];
    if (!freshSession) throw new Error("Missing fresh session cookie");
    await page.context().addCookies([{ ...freshSession, domain: `.${ACCOUNT_SUBDOMAINS_HOST}` }]);
    const authenticatedTenantURL = `${tenantSessionURL}?probe=live`;
    const authenticatedTenantResponse = await navigateForHttpStatus(page, authenticatedTenantURL);
    expect(await authenticatedTenantResponse.request().headerValue("cookie")).toContain(
      `${SESSION_COOKIE}=${freshSession.value}`,
    );
    expect(authenticatedTenantResponse.status()).toBe(404);
    expect(anonymousTenantResponse.status()).toBe(404);

    const tenantRootResponse = await navigateForHttpStatus(page, `${acmeOrigin}/`);
    expect(tenantRootResponse.status()).toBe(404);
  });
}
