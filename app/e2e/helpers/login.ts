import { expect, request, type Page } from "@playwright/test";
import { resolveBaseURL } from "../harness/server-identity";

// Better Auth trusts exactly one origin (`trustedOrigins: [UNC_PUBLIC_URL]`,
// which the harness sets to this run's base URL), so this header must be the
// run's actual URL — never a hardcoded default that only matched when everyone
// remembered to export PLAYWRIGHT_BASE_URL.
const ORIGIN = resolveBaseURL();

/**
 * Authenticates a browser context via the Better Auth email/password endpoint,
 * then marks the user's organization active, and copies the resulting session
 * cookies into the page's BrowserContext so any later `page.goto(...)` or
 * `page.request` call in the same test is authenticated. This is the canonical
 * way to authenticate non-setup tests, since Playwright gives each test a fresh
 * (unauthenticated) context.
 *
 * Both writes go through a dedicated request context. The page's own request
 * context shares one keep-alive pool with `page.request` and `route.fetch`
 * replays; a socket they left idle is reused even by a `Connection: close`
 * request, and fails with "socket hang up" when the server's keep-alive timeout
 * closes it at that moment. A fresh context has no idle sockets to reuse.
 */
export async function loginViaApi(
  page: Page,
  opts: { email: string; password: string },
  origin = ORIGIN,
): Promise<void> {
  const headers = { "content-type": "application/json", Origin: origin };
  const auth = await request.newContext({ baseURL: origin });
  try {
    const signIn = await auth.post("/api/auth/sign-in/email", {
      headers,
      data: JSON.stringify({ email: opts.email, password: opts.password }),
    });
    expect(
      signIn.ok(),
      `sign-in failed: ${String(signIn.status())} ${await signIn.text()}`,
    ).toBeTruthy();

    const ensure = await auth.post("/api/account/ensure-active", { headers });
    expect(
      ensure.ok(),
      `ensure-active failed: ${String(ensure.status())} ${await ensure.text()}`,
    ).toBeTruthy();

    await page.context().addCookies((await auth.storageState()).cookies);
  } finally {
    await auth.dispose();
  }
}

/**
 * A click before hydration is a native GET back to this `/login?next=` URL
 * (the hidden `next` field), which drops the typed credentials. Wait until
 * React has hydrated the submit button, then sign in once. The caller waits
 * for the destination.
 */
export async function signInThroughForm(page: Page, user: { email: string; password: string }) {
  await page.waitForFunction(
    () => {
      const submit = document.querySelector('[data-testid="login-submit"]');
      return submit !== null && Object.keys(submit).some((key) => key.startsWith("__reactProps$"));
    },
    undefined,
    { timeout: 20_000 },
  );
  await page.getByTestId("login-email").fill(user.email);
  await page.getByTestId("login-password").fill(user.password);
  await page.getByTestId("login-submit").click();
}

/** Leave first-run onboarding without creating a runtime or project. */
export async function skipEmptyWelcome(page: Page) {
  const skip = page.getByRole("button", { name: "Skip", exact: true });
  await expect(page.getByRole("heading", { name: "Create a runtime", exact: true })).toBeVisible();
  await skip.click();
  await page.getByTestId("onboarding-git-skip").click();
  await expect(
    page.getByRole("heading", { name: "Create your first project", exact: true }),
  ).toBeVisible();
  await skip.click();
  await page.waitForURL((url) => url.pathname !== "/onboarding");
}
