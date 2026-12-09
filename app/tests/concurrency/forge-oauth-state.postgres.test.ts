import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetServerEnvCache } from "@/env/server";
import { createAuthGetter, type AppAuth } from "@/server/auth/auth";
import { runWithForgeOAuthContext } from "@/server/auth/forge-oauth-context";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

const fetchProfile = vi.hoisted(() =>
  vi.fn<typeof import("@/server/network/public-fetch").publicFetch>(),
);
vi.mock(import("@/server/network/public-fetch"), async (original) => ({
  ...(await original()),
  publicFetch: fetchProfile,
}));
const origin = "http://localhost:3000";

function handle(auth: AppAuth, request: Request) {
  return runWithForgeOAuthContext(() => auth.handler(request));
}

describePostgres("single-use OAuth state across independent backends", () => {
  let env: PostgresTestEnv;
  let keeper: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "oauth_state", schema: { kind: "app" } });
    keeper = await env.session("keeper");
    first = await env.session("first_callback", { eager: true });
    second = await env.session("second_callback", { eager: true });
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_ID", "gitlab-client");
    vi.stubEnv("GITLAB_COM_OAUTH_CLIENT_SECRET", "gitlab-secret");
    resetServerEnvCache();
    await keeper.query(`INSERT INTO users (id,name,email,email_verified)
      VALUES ('oauth-user','OAuth User','local@example.com',true)`);
    await keeper.query(`INSERT INTO credential_accounts (id,account_id,provider_id,user_id)
      VALUES ('gitlab-link','202','gitlab','oauth-user')`);
    vi.spyOn(getForgeTokenMinter(), "exchangeOAuthCode").mockResolvedValue({
      clientId: "gitlab-client",
      accessToken: "fresh-token",
      refreshToken: "refresh-token",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000),
      refreshTokenExpiresAt: new Date(Date.now() + 86400_000),
      scope: "openid email read_user write_repository",
    });
    fetchProfile.mockImplementation(() =>
      Promise.resolve(
        Response.json({
          id: 202,
          username: "forge-user",
          email: "local@example.com",
          confirmed_at: "2026-01-01T00:00:00Z",
        }),
      ),
    );
  }, 180_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fetchProfile.mockReset();
    resetServerEnvCache();
    await env.destroy();
  });

  it("allows exactly one code exchange and session when two callbacks contend on one state", async () => {
    const firstAuth = await createAuthGetter(first.db)();
    const secondAuth = await createAuthGetter(second.db)();
    expect(first.pid).not.toBe(second.pid);
    const initiated = await handle(
      firstAuth,
      new Request(`${origin}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ provider: "gitlab", callbackURL: `${origin}/done` }),
      }),
    );
    expect(initiated.status).toBe(200);
    const payload = (await initiated.json()) as { url: string };
    const state = new URL(payload.url).searchParams.get("state");
    if (!state) throw new Error("Missing OAuth state");
    const cookie = initiated.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const request = (code: string) =>
      new Request(`${origin}/api/auth/callback/gitlab?${new URLSearchParams({ state, code })}`, {
        headers: { Cookie: cookie },
      });
    const exchange = vi.spyOn(getForgeTokenMinter(), "exchangeOAuthCode");
    await keeper.query("BEGIN");
    await keeper.query("SELECT id FROM verifications WHERE identifier=$1 FOR UPDATE", [
      `auth-state:${state}`,
    ]);
    const firstResponse = handle(firstAuth, request("first-code"));
    const secondResponse = handle(secondAuth, request("second-code"));
    try {
      await env.waitUntilBlockedBy([first, second], keeper);
      expect(exchange).not.toHaveBeenCalled();
    } finally {
      await keeper.query("COMMIT");
    }
    const responses = await Promise.all([firstResponse, secondResponse]);
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(
      responses.filter((response) => response.headers.get("location") === `${origin}/done`),
    ).toHaveLength(1);
    const loser = responses.find(
      (response) => response.headers.get("location") !== `${origin}/done`,
    );
    expect(new URL(loser?.headers.get("location") ?? origin).searchParams.get("error")).toBe(
      "state_mismatch",
    );
    expect(
      responses.filter((response) =>
        response.headers
          .getSetCookie()
          .some((value) => value.startsWith("better-auth.session_token=")),
      ),
    ).toHaveLength(1);
    expect(await env.readCommitted("SELECT user_id FROM sessions")).toEqual([
      { user_id: "oauth-user" },
    ]);
    expect(
      await env.readCommitted("SELECT user_id, provider_id, account_id FROM credential_accounts"),
    ).toEqual([{ user_id: "oauth-user", provider_id: "gitlab", account_id: "202" }]);
    expect(
      await env.readCommitted("SELECT id FROM verifications WHERE identifier=$1", [
        `auth-state:${state}`,
      ]),
    ).toEqual([]);
  });
});
