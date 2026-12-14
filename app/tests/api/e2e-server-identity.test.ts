import { POST as removeFixturePassword } from "@/app/api/e2e/forge-oauth/route";
import { getAuth } from "@/server/auth/auth";
import { credentialAccounts } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { realpathSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/e2e/server-identity/route";
import {
  captureServerBuildId,
  captureServerCaFingerprint,
  readCertificateFingerprint,
  shouldCaptureBuildId,
  oauthConfigFingerprint,
} from "@/server/e2e/server-identity";
import { createFakeGitLabCertificateAuthority } from "../../e2e/helpers/fake-gitlab";

afterEach(() => {
  captureServerCaFingerprint({});
  vi.unstubAllEnvs();
});

describe("GET /api/e2e/server-identity", () => {
  it.each(["", undefined])("404s when E2E_DB is %j, leaking no path or pid", async (value) => {
    vi.stubEnv("E2E_DB", value);

    const response = GET();

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found" });
  });

  it("reports the worktree, build, mode and scenario this process is serving", async () => {
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("E2E_SLACK_ORIGIN_SCENARIO", "unhealthy");
    captureServerBuildId(process.cwd());

    const body = (await GET().json()) as Record<string, string | number | null>;

    expect(body.worktree).toBe(realpathSync(process.cwd()));
    expect(body.e2eDb).toBe("pglite");
    expect(body.oauthConfigFingerprint).toBe(oauthConfigFingerprint());
    expect(body.slackOriginScenario).toBe("unhealthy");
    expect(body.pid).toBe(process.pid);
    expect(typeof body.startedAt).toBe("string");
    expect(Number.isFinite(Date.parse(String(body.startedAt)))).toBe(true);
    // `buildId` is whatever this checkout's `.next/BUILD_ID` says — a string
    // after a production build, null without one. Both are valid; the guard
    // only compares two non-null ids.
    expect(body.buildId === null || typeof body.buildId === "string").toBe(true);
  });

  it("captures a build id only for a production e2e server", () => {
    // The Playwright web server: `next build` then NODE_ENV=production tsx server.ts.
    expect(shouldCaptureBuildId({ E2E_DB: "pglite", NODE_ENV: "production" })).toBe(true);
    // An e2e server started in dev: `.next/BUILD_ID` on disk describes a
    // previous production build, not what this process serves. Claiming it would
    // make the next `next build` reject a live dev server.
    expect(shouldCaptureBuildId({ E2E_DB: "postgres", NODE_ENV: "development" })).toBe(false);
    // Not an e2e server at all.
    expect(shouldCaptureBuildId({ NODE_ENV: "production" })).toBe(false);
  });

  it("defaults the scenario to healthy, matching playwright.config.ts", async () => {
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("E2E_SLACK_ORIGIN_SCENARIO", undefined);

    const body = (await GET().json()) as Record<string, string | number | null>;

    expect(body.slackOriginScenario).toBe("healthy");
  });

  it("reports the CA fingerprint captured from NODE_EXTRA_CA_CERTS at startup", async () => {
    const ca = createFakeGitLabCertificateAuthority();
    try {
      vi.stubEnv("E2E_DB", "pglite");
      const expectedFingerprint = readCertificateFingerprint(ca.certificatePath);
      captureServerCaFingerprint({ NODE_EXTRA_CA_CERTS: ca.certificatePath });
      rmSync(ca.certificatePath);

      const body = (await GET().json()) as Record<string, string | number | null>;

      expect(body.caFingerprint).toBe(expectedFingerprint);
    } finally {
      rmSync(ca.directory, { recursive: true, force: true });
    }
  });
});

describe("POST /api/e2e/forge-oauth", () => {
  const request = (headers?: Headers) =>
    new Request("http://localhost/api/e2e/forge-oauth", {
      method: "POST",
      headers,
    });
  it.each(["", undefined])("404s outside E2E_DB=%j before auth or DB access", async (mode) => {
    vi.stubEnv("E2E_DB", mode);
    const response = await removeFixturePassword(request());
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found" });
  });

  it("requires a session and forge link, then removes only that user's password", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const owner = await signUpAndCreateOrganization({
        auth,
        email: "oauth-fixture@example.com",
        password: "password12345",
        handle: "oauth-fixture",
        organizationHandle: "fixture-org",
      });
      const other = await signUpAndCreateOrganization({
        auth,
        email: "other-fixture@example.com",
        password: "password12345",
        handle: "other-fixture",
        organizationHandle: "other-org",
      });
      // Postgres mode skips the separate in-memory bootstrap and uses this test database.
      vi.stubEnv("E2E_DB", "postgres");
      expect((await removeFixturePassword(request())).status).toBe(401);
      expect((await removeFixturePassword(request(owner.headers))).status).toBe(409);
      await db.insert(credentialAccounts).values({
        id: "fixture-github-link",
        providerId: "github",
        accountId: "101",
        userId: owner.userId,
        forgeLogin: "fixture-login",
      });
      expect((await removeFixturePassword(request(owner.headers))).status).toBe(200);
      const remaining = await db
        .select({ userId: credentialAccounts.userId, providerId: credentialAccounts.providerId })
        .from(credentialAccounts);
      expect(remaining).toEqual(
        expect.arrayContaining([
          { userId: owner.userId, providerId: "github" },
          { userId: other.userId, providerId: "credential" },
        ]),
      );
      expect(remaining).not.toContainEqual({ userId: owner.userId, providerId: "credential" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
