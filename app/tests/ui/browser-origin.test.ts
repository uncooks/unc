import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { CookieJar } from "tough-cookie";
import { POST as authPost } from "@/app/api/auth/[...all]/route";
import { resetServerEnvCache, serverEnv } from "@/env/server";
import { _resetPreviewBaseHostCache } from "@/server/preview/host";
import { isBrowserOriginAllowed } from "@/server/ui/browser-origin";
import { getAuth } from "@/server/auth/auth";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { startUiWsTestServer } from "../helpers/ui-ws-server";
import { startUserWsTestServer } from "../helpers/user-ws-server";

function config(origin = "https://app.example") {
  vi.stubEnv("UNC_PUBLIC_URL", origin);
  vi.stubEnv("DEV_SEED", "");
}
afterEach(() => {
  vi.unstubAllEnvs();
  resetServerEnvCache();
  _resetPreviewBaseHostCache();
});

describe("browser origin admission", () => {
  it.each([
    undefined,
    "null",
    "https://attacker.example",
    "https://42.app.example",
    "https://app.example/path",
    "https://app.example.evil",
  ])("rejects %s", (origin) => {
    config();
    expect(isBrowserOriginAllowed(origin)).toBe(false);
  });
  it("accepts production deployment and explicitly configured production localhost", () => {
    config();
    vi.stubEnv("NODE_ENV", "production");
    expect(isBrowserOriginAllowed("https://app.example")).toBe(true);
    config("http://localhost:3000");
    expect(isBrowserOriginAllowed("http://localhost:3000")).toBe(true);
    expect(isBrowserOriginAllowed("http://localhost:3001")).toBe(false);
  });
  it("admits only matching tenant origins with subdomains enabled", () => {
    config("https://app.example:8443");
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
    expect(isBrowserOriginAllowed("https://acme.app.example:8443")).toBe(true);
    for (const origin of [
      "https://acme.app.example",
      "http://acme.app.example:8443",
      "https://42.app.example:8443",
      "https://42-playwright.app.example:8443",
      "https://acme.app.example.evil:8443",
    ]) {
      expect(isBrowserOriginAllowed(origin), origin).toBe(false);
    }
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "false");
    expect(isBrowserOriginAllowed("https://acme.app.example:8443")).toBe(false);
  });

  it("fails closed for missing or malformed production settings", () => {
    config("");
    vi.stubEnv("NODE_ENV", "production");
    expect(isBrowserOriginAllowed("http://localhost:3000")).toBe(false);
    config("invalid");
    expect(isBrowserOriginAllowed("http://localhost:3000")).toBe(false);
  });
  it("canonicalizes explicit runtime configuration", () => {
    config("https://APP.example:443/");
    expect(isBrowserOriginAllowed("https://app.example")).toBe(true);
  });
  it("limits dynamic localhost ports to seeded development", () => {
    config();
    vi.stubEnv("DEV_SEED", "1");
    vi.stubEnv("NODE_ENV", "development");
    expect(isBrowserOriginAllowed("http://localhost:45123")).toBe(true);
    expect(isBrowserOriginAllowed("http://127.0.0.1:45123")).toBe(true);
    expect(isBrowserOriginAllowed("http://42.localhost:45123")).toBe(false);
    expect(isBrowserOriginAllowed("https://localhost:45123")).toBe(false);
    vi.stubEnv("NODE_ENV", "production");
    expect(isBrowserOriginAllowed("http://localhost:45123")).toBe(false);
    vi.stubEnv("NODE_ENV", "test");
    expect(isBrowserOriginAllowed("http://localhost:45123")).toBe(false);
  });
  it.each(["ui", "user"] as const)(
    "rejects foreign and absent Origin on /ws/%s even with a valid cookie and spoofed host",
    async (kind) => {
      config("http://localhost:3000");
      const { pglite } = await createTestDatabase();
      const server = await (kind === "ui" ? startUiWsTestServer() : startUserWsTestServer());
      try {
        const caller = await signUpAndCreateOrganization({
          auth: await getAuth(),
          email: "origin@example.com",
          password: "password12345",
          handle: "origin",
          organizationHandle: "origin",
        });
        expect(await (await getAuth()).api.getSession({ headers: caller.headers })).not.toBeNull();
        for (const origin of [
          undefined,
          "null",
          "http://42.localhost:3000",
          "https://attacker.example",
        ]) {
          const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/${kind}`, {
            headers: {
              Cookie: caller.headers.get("cookie") ?? "",
              Host: "attacker.example",
              "X-Forwarded-Host": "attacker.example",
              "X-Forwarded-Proto": "https",
              ...(origin === undefined ? {} : { Origin: origin }),
            },
          });
          await new Promise<void>((resolve, reject) => {
            ws.on("unexpected-response", (_req, res) => {
              expect(res.statusCode).toBe(403);
              res.resume();
              ws.terminate();
              resolve();
            });
            ws.on("open", () => {
              ws.terminate();
              reject(new Error("foreign socket upgraded"));
            });
            ws.on("error", () => undefined);
          });
        }
      } finally {
        await server.close();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("Better Auth account subdomains", () => {
  const apex = "https://app.example.test";
  const tenant = "https://acme.app.example.test";
  const preview = "https://42.app.example.test";
  const email = "subdomains@example.test";
  const password = "password12345";
  const session = "__Secure-better-auth.session_token";
  const formatError =
    "BETTER_AUTH_TRUSTED_ORIGINS must contain only exact non-preview HTTP(S) origins";

  function post(origin: string, pathname: string, body: object, cookie?: string) {
    return authPost(
      new Request(`${origin}/api/auth/${pathname}`, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
  }

  it.each([
    "https://*.app.example.test",
    "https://42.app.example.test",
    "https://42.app.example.test.",
    "https://42-playwright.app.example.test:8443",
    "https://public.example.test/path",
    "https://public.example.test/",
  ])("rejects unsafe BETTER_AUTH_TRUSTED_ORIGINS entry %s at startup", (entry) => {
    config(apex);
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
    vi.stubEnv("PREVIEW_BASE_HOST", undefined);
    vi.stubEnv("BETTER_AUTH_TRUSTED_ORIGINS", entry);
    resetServerEnvCache();
    expect(() => serverEnv()).toThrow(formatError);
  });

  it("allows the canonical apex with the default preview base and an exact non-preview origin", () => {
    config(apex);
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
    vi.stubEnv("PREVIEW_BASE_HOST", undefined);
    vi.stubEnv("BETTER_AUTH_TRUSTED_ORIGINS", `${apex},https://public.example.test`);
    resetServerEnvCache();
    expect(serverEnv().UNC_ACCOUNT_SUBDOMAINS).toBe(true);
  });

  it.each(["https://previews.example.test", "https://42-playwright.previews.example.test"])(
    "rejects the independently configured preview base or host %s",
    (entry) => {
      config(apex);
      vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
      vi.stubEnv("PREVIEW_BASE_HOST", "previews.example.test");
      vi.stubEnv("BETTER_AUTH_TRUSTED_ORIGINS", entry);
      resetServerEnvCache();
      expect(() => serverEnv()).toThrow(formatError);
    },
  );

  it("accepts a tenant callback, shares the cookie, and rejects preview origins and callbacks", async () => {
    config(apex);
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
    vi.stubEnv("BETTER_AUTH_TRUSTED_ORIGINS", apex);
    vi.stubEnv("PREVIEW_BASE_HOST", undefined);
    const { pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      // Better Auth disables origin validation by default under Vitest.
      (await auth.$context).skipOriginCheck = false;
      const fixture = await signUpAndCreateOrganization({
        auth,
        email,
        password,
        handle: "tenant-user",
        organizationHandle: "acme",
      });
      const signedIn = await post(tenant, "sign-in/email", {
        email,
        password,
        callbackURL: `${tenant}/login/complete`,
      });
      expect(signedIn.ok, await signedIn.clone().text()).toBe(true);
      const cookie = signedIn.headers.getSetCookie().find((line) => line.startsWith(`${session}=`));
      expect(cookie).toContain("Domain=app.example.test");
      expect(cookie).toContain("Secure");
      const jar = new CookieJar();
      if (!cookie) throw new Error("Missing session cookie");
      await jar.setCookie(cookie, tenant);
      expect(await jar.getCookieString(apex)).toContain(session);
      expect(
        (
          await post(tenant, "sign-in/email", {
            email,
            password,
            callbackURL: `${preview}/login/complete`,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await post(
            preview,
            "sign-in/email",
            { email, password, callbackURL: `${apex}/login/complete` },
            fixture.headers.get("cookie") ?? undefined,
          )
        ).status,
      ).toBe(403);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["http:", "https:"])(
    "expires stale %s Domain cookies at sign-in and sign-out",
    async (scheme) => {
      const origin = `${scheme}//app.example.test`;
      const secure = scheme === "https:";
      const key = secure ? session : "better-auth.session_token";
      const attributes = `Domain=app.example.test; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
      const expiry = `${key}=; ${attributes}; Max-Age=0`;
      config(origin);
      vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "false");
      const { pglite } = await createTestDatabase();
      try {
        const fixture = await signUpAndCreateOrganization({
          auth: await getAuth(),
          email,
          password,
          handle: "rollback-user",
          organizationHandle: "acme",
        });
        const stale = fixture.headers.get("cookie");
        if (!stale?.startsWith(`${key}=`)) throw new Error("Missing session cookie");
        const jar = new CookieJar();
        const staleCookie = await jar.setCookie(`${stale}; ${attributes}`, origin);
        const received = await post(
          origin,
          "sign-in/email",
          { email, password },
          await jar.getCookieString(origin),
        );
        expect(received.ok, await received.clone().text()).toBe(true);
        const headers = received.headers.getSetCookie();
        expect(headers).toContain(expiry);
        for (const setCookie of headers) await jar.setCookie(setCookie, origin);
        const [active] = (await jar.getCookies(origin)).filter((cookie) => cookie.key === key);
        expect(active?.hostOnly).toBe(true);
        expect(active?.value).not.toBe(staleCookie?.value);
        expect(await jar.getCookieString(`${scheme}//acme.app.example.test`)).not.toContain(key);
        const signOut = await post(origin, "sign-out", {}, await jar.getCookieString(origin));
        expect(signOut.ok).toBe(true);
        expect(signOut.headers.getSetCookie()).toContain(expiry);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not add Domain attributes for a loopback deployment", async () => {
    const origin = "http://127.0.0.1:3000";
    config(origin);
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "false");
    const { pglite } = await createTestDatabase();
    try {
      await signUpAndCreateOrganization({
        auth: await getAuth(),
        email,
        password,
        handle: "loopback-user",
        organizationHandle: "acme",
      });
      const response = await post(origin, "sign-in/email", { email, password });
      expect(response.ok).toBe(true);
      expect(
        response.headers
          .getSetCookie()
          .find((line) => line.startsWith("better-auth.session_token=")),
      ).toBeDefined();
      expect(response.headers.getSetCookie().every((line) => !/;\s*Domain=/i.test(line))).toBe(
        true,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
