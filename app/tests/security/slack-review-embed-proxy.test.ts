import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APP_PAGE_FRAME_HEADERS,
  APP_PAGE_HEADER_SOURCE,
  EMBED_NONCE_HEADER,
  isEmbedPath,
  slackReviewEmbedCsp,
} from "@/lib/embed-security";
import { config, proxy } from "@/proxy";
import { loginPath, SIGN_IN_RETURN_HEADER } from "@/lib/safe-next-path";
import { getNextHostname } from "@/server/routing/next-hostname";

const TOKEN = "A".repeat(43);

function forwardedHeader(response: Response, name: string): string | null {
  const overridden = (response.headers.get("x-middleware-override-headers") ?? "").split(",");
  if (!overridden.includes(name)) return null;
  return response.headers.get(`x-middleware-request-${name}`);
}

describe("tenant path rewrites", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses Next's internal origin on loopback binds and keeps Host, query and sanitized headers", async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
    for (const bound of ["127.0.0.1", "127.1.2.3", "::1", "0.0.0.0"]) {
      const internalOrigin = `http://${getNextHostname(bound)}:3000`;
      const request = new NextRequest(`${internalOrigin}/web/7?planId=a%2Bb`, {
        headers: { host: "acme.unc.test", [EMBED_NONCE_HEADER]: "forged" },
      });
      const response = await proxy(request);
      // Next's router compares the rewrite origin to its internal startup origin;
      // any mismatch makes it proxy to an external server instead.
      expect(response.headers.get("x-middleware-rewrite"), bound).toBe(
        `${internalOrigin}/acme/web/7?planId=a%2Bb`,
      );
      expect(forwardedHeader(response, "host")).toBe("acme.unc.test");
      expect(forwardedHeader(response, EMBED_NONCE_HEADER)).toBeNull();
      // Sign-in returns to the address the browser used, not the rewrite.
      expect(forwardedHeader(response, SIGN_IN_RETURN_HEADER)).toBe("/web/7?planId=a%2Bb");
    }
  });

  it("stamps the requested page for a sign-in return and replaces a forged one", async () => {
    const response = await proxy(
      new NextRequest(
        "http://localhost:3000/acme/web/7?ref=unc%3A%2F%2Fweb%2Fresult%2F4-1%2F2&_rsc=x",
        {
          headers: { [SIGN_IN_RETURN_HEADER]: "/forged" },
        },
      ),
    );
    expect(forwardedHeader(response, SIGN_IN_RETURN_HEADER)).toBe(
      "/acme/web/7?ref=unc%3A%2F%2Fweb%2Fresult%2F4-1%2F2",
    );
    expect(loginPath(forwardedHeader(response, SIGN_IN_RETURN_HEADER))).toBe(
      "/login?next=%2Facme%2Fweb%2F7%3Fref%3Dunc%253A%252F%252Fweb%252Fresult%252F4-1%252F2",
    );
    const embed = await proxy(
      new NextRequest(`http://localhost/embed/slack/result/${TOKEN}`, {
        headers: { [SIGN_IN_RETURN_HEADER]: "/forged" },
      }),
    );
    expect(forwardedHeader(embed, SIGN_IN_RETURN_HEADER)).toBeNull();
  });

  it("passes global routes through and does not rewrite under the disabled policy", async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "true");
    for (const path of [
      "/",
      "/api/auth/get-session",
      "/login",
      "/_next/static/x",
      "/favicon.ico",
      "/ws",
    ]) {
      const request = new NextRequest(`http://localhost:3000${path}`, {
        headers: { host: "acme.unc.test" },
      });
      expect((await proxy(request)).headers.get("x-middleware-rewrite"), path).toBeNull();
    }
    vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", "false");
    const request = new NextRequest("http://localhost:3000/web/7", {
      headers: { host: "acme.unc.test" },
    });
    expect((await proxy(request)).headers.get("x-middleware-rewrite")).toBeNull();
  });
});

describe("Slack review embed proxy", () => {
  it("matches the whole /embed subtree and nothing else", () => {
    for (const path of [
      `/embed/slack/result/${TOKEN}`,
      `/embed/slack/result/${TOKEN}/`,
      `/embed/slack/result/${TOKEN}/more`,
      "/embed/slack/result/",
      "/embed/slack/result",
      "/embed/other",
      "/embed/",
      "/embed",
    ]) {
      expect(isEmbedPath(path), path).toBe(true);
    }
    for (const path of [
      "/api/embed/slack/result/decision",
      `/x/embed/slack/result/${TOKEN}`,
      "/embedded",
      "/home",
    ]) {
      expect(isEmbedPath(path), path).toBe(false);
    }
  });

  it.each(["/embed/slack/result/", `/embed/slack/result/${TOKEN}/extra`, "/embed/other"])(
    "hardens %s like the review page",
    async (path) => {
      const response = await proxy(new NextRequest(`http://localhost${path}`));
      const nonce = forwardedHeader(response, EMBED_NONCE_HEADER);
      expect(nonce).toBeTruthy();
      expect(response.headers.get("content-security-policy")).toBe(
        slackReviewEmbedCsp(nonce ?? "", { development: false }),
      );
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    },
  );

  it("gives every other page the same-origin frame policy from next.config", () => {
    const pattern = new RegExp(`^${APP_PAGE_HEADER_SOURCE}$`);
    for (const path of ["/home", "/login", "/acme/proj/12", "/internal/wireframe-capture/x", "/"]) {
      expect(pattern.test(path), path).toBe(true);
    }
    for (const path of ["/embed", "/embed/other", `/embed/slack/result/${TOKEN}`, "/api/x"]) {
      expect(pattern.test(path), path).toBe(false);
    }
    expect(APP_PAGE_FRAME_HEADERS).toEqual([
      { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
      { key: "X-Frame-Options", value: "SAMEORIGIN" },
    ]);
  });

  it("sets a fresh nonce, the CSP and the hardening headers on the embed path", async () => {
    const first = await proxy(new NextRequest(`http://localhost/embed/slack/result/${TOKEN}`));
    const second = await proxy(new NextRequest(`http://localhost/embed/slack/result/${TOKEN}`));
    const nonce = forwardedHeader(first, EMBED_NONCE_HEADER);
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(forwardedHeader(second, EMBED_NONCE_HEADER)).not.toBe(nonce);

    const csp = first.headers.get("content-security-policy") ?? "";
    expect(csp).toBe(slackReviewEmbedCsp(nonce ?? "", { development: false }));
    expect(forwardedHeader(first, "content-security-policy")).toBe(csp);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`script-src 'nonce-${nonce ?? ""}' 'strict-dynamic';`);
    expect(csp).not.toMatch(/script-src[^;]*'self'/);
    expect(csp).toContain(`style-src 'self' 'nonce-${nonce ?? ""}';`);
    expect(csp).toContain("style-src-attr 'unsafe-inline'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain(
      "frame-ancestors https://*.slack.com https://*.slack-gov.com https://*.slack-mcps.com https://slack-mcps-host.com",
    );
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).not.toContain("unsafe-eval");
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("referrer-policy")).toBe("no-referrer");
    expect(first.headers.get("x-content-type-options")).toBe("nosniff");
    expect(first.headers.get("x-robots-tag")).toBe("noindex");
  });

  it("replaces a forged nonce header on the embed path", async () => {
    const response = await proxy(
      new NextRequest(`http://localhost/embed/slack/result/${TOKEN}`, {
        headers: { [EMBED_NONCE_HEADER]: "forged" },
      }),
    );
    expect(forwardedHeader(response, EMBED_NONCE_HEADER)).not.toBe("forged");
  });

  it("strips a forged nonce header from every other page and adds no CSP", async () => {
    const response = await proxy(
      new NextRequest("http://localhost/home", { headers: { [EMBED_NONCE_HEADER]: "forged" } }),
    );
    const overridden = (response.headers.get("x-middleware-override-headers") ?? "").split(",");
    expect(overridden).not.toContain(EMBED_NONCE_HEADER);
    expect(response.headers.get(`x-middleware-request-${EMBED_NONCE_HEADER}`)).toBeNull();
    expect(response.headers.get("content-security-policy")).toBeNull();
  });

  it("allows eval in development only", () => {
    expect(slackReviewEmbedCsp("n", { development: true })).toContain(
      "script-src 'nonce-n' 'strict-dynamic' 'unsafe-eval'",
    );
  });

  it("runs on every page route and skips API routes and build assets", () => {
    const [source] = config.matcher;
    const pattern = new RegExp(`^${(source ?? "").replace(/^\//, "\\/")}$`);
    expect(pattern.test(`/embed/slack/result/${TOKEN}`)).toBe(true);
    expect(pattern.test("/home")).toBe(true);
    expect(pattern.test("/login")).toBe(true);
    expect(pattern.test("/api/embed/slack/result")).toBe(false);
    expect(pattern.test("/_next/static/chunks/main.js")).toBe(false);
  });
});
