import { credentialAccountTokenRef } from "@/server/app-secrets/credential-accounts";
import { userCredentialFence } from "@/server/git/user-credential-fence";
import type { TimerArgs } from "../helpers/timer-args";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { Response as UndiciResponse, fetch as undiciFetch } from "undici";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  decryptAppSecret,
  encryptAppSecret,
  encryptGitlabInstanceSecret,
} from "@/server/app-secrets";
import { getAuth, resetAuthForTests } from "@/server/auth/auth";
import { FORGE_OAUTH_DEADLINE_MS } from "@/server/auth/forge-oauth-endpoints";
import { ForgeLinkNeedsReauthError, getForgeUserAccessToken } from "@/server/auth/forge-user-token";
import { setTestDb } from "@/server/db/client";
import { appRelations, credentialAccounts } from "@/server/db/schema";
import { InAppForgeTokenMinter } from "@/server/git/forge-token-minter";
import { createTRPCContext } from "@/server/trpc/context";
import type { TRPCContext } from "@/server/trpc/init";
import { accountGitlabInstanceRouter } from "@/server/trpc/routers/account-gitlab-instance";
import { linkedAccountsRouter } from "@/server/trpc/routers/linked-accounts";
import { must } from "../helpers/assert";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  postgresTestUrl,
  settleState,
  withDatabase,
  type PostgresSession,
  type PostgresTestEnv,
  scratchDatabasePrefix,
} from "../helpers/postgres";
import { installTriggerGate } from "../helpers/postgres-lock-probes";

vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  fetch: vi.fn(),
}));

const INSTANCE_ID = "00000000-0000-4000-8000-000000000001";
const PROVIDER_ID = `gitlab:${INSTANCE_ID}`;
const NOW = Date.UTC(2026, 9, 18, 12);
const LINK_IDENTITY = { userId: "forge-user", providerId: PROVIDER_ID, accountId: "42" };
const ACCESS_REF = credentialAccountTokenRef("access_token_ciphertext", LINK_IDENTITY);
const REFRESH_REF = credentialAccountTokenRef("refresh_token_ciphertext", LINK_IDENTITY);

async function seedInstance(keeper: PostgresSession) {
  await keeper.query(`
    INSERT INTO users (id,name,email,email_verified) VALUES ('forge-user','Forge User','forge@example.test',true);
    INSERT INTO accounts (id,slug,created_at) VALUES ('forge-account','forge-account',now());
    INSERT INTO members (id,user_id,organization_id,role,created_at)
      VALUES ('forge-member','forge-user','forge-account','owner',now());
    INSERT INTO instance_settings (key,value) VALUES ('auth_config','{"revision":0}');
  `);
  await keeper.query(
    `INSERT INTO account_integrations (id,account_id,provider,display_name,external_id,config)
     VALUES ($1,'forge-account','gitlab_instance','GitLab','8.8.8.8',$2::jsonb)`,
    [
      INSTANCE_ID,
      JSON.stringify({
        applicationId: "synthetic-gitlab-client",
        clientSecretCiphertext: encryptGitlabInstanceSecret(INSTANCE_ID, "synthetic-secret"),
      }),
    ],
  );
}

function context(actor: PostgresSession): TRPCContext {
  const now = new Date();
  return {
    db: actor.db,
    session: {
      session: {
        id: "forge-session",
        userId: "forge-user",
        token: "synthetic-forge-session",
        expiresAt: new Date(now.getTime() + 60_000),
        createdAt: now,
        updatedAt: now,
      },
      user: {
        id: "forge-user",
        name: "Forge User",
        email: "forge@example.test",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

describePostgres("forge OAuth link insertion and instance removal", () => {
  let env: PostgresTestEnv;
  let callback: PostgresSession;
  let remover: PostgresSession;
  let keeper: PostgresSession;

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "forge_links", schema: { kind: "app" } });
    callback = await env.session("OAuth callback account insert");
    remover = await env.session("GitLab instance remover");
    keeper = await env.session("instance removal commit gate");
    await seedInstance(keeper);
  }, 180_000);

  afterEach(async () => {
    await env.destroy();
  });

  async function expectRemoved() {
    expect(await env.readCommitted("SELECT id FROM account_integrations")).toEqual([]);
    expect(await env.readCommitted("SELECT id FROM credential_accounts")).toEqual([]);
    expect(
      await env.readCommitted("SELECT value FROM instance_settings WHERE key='auth_config'"),
    ).toEqual([{ value: { revision: 1 } }]);
  }

  it("cascades a callback link that commits before the waiting remove mutation", async () => {
    const inserted = barrier();
    const mayCommit = barrier();
    const write = callback.db.transaction(async (tx) => {
      await tx.insert(credentialAccounts).values({
        id: "forge-link",
        providerId: PROVIDER_ID,
        accountId: "42",
        userId: "forge-user",
      });
      inserted.release();
      await mayCommit.wait;
    });
    await inserted.wait;
    const removal = accountGitlabInstanceRouter
      .createCaller(context(remover))
      .remove({ integrationId: INSTANCE_ID });
    try {
      expect(await env.waitUntilBlocked(remover)).toContain(callback.pid);
      expect(await settleState(removal)).toBe("pending");
      expect(await env.readCommitted("SELECT id FROM credential_accounts")).toEqual([]);
      expect(await env.readCommitted("SELECT id FROM account_integrations")).toHaveLength(1);
    } finally {
      mayCommit.release();
      await write;
      expect(await removal).toEqual({ removed: true });
    }
    await expectRemoved();
  });

  it("refuses a callback link whose foreign-key check waits for removal to commit", async () => {
    const gate = await installTriggerGate(
      keeper,
      "instance_settings",
      "UPDATE",
      "NEW.key = 'auth_config'",
      "AFTER",
    );
    await gate.close();
    const removal = accountGitlabInstanceRouter
      .createCaller(context(remover))
      .remove({ integrationId: INSTANCE_ID });
    let write: Promise<{ status: "fulfilled" } | { status: "rejected"; reason: Error }> | undefined;
    try {
      expect(await env.waitUntilBlocked(remover)).toContain(keeper.pid);
      // The callback can still read its instance from the last committed snapshot.
      expect(
        await callback.query("SELECT id FROM account_integrations WHERE id=$1", [INSTANCE_ID]),
      ).toEqual([{ id: INSTANCE_ID }]);
      write = callback.db
        .insert(credentialAccounts)
        .values({
          id: "forge-link",
          providerId: PROVIDER_ID,
          accountId: "42",
          userId: "forge-user",
        })
        .then(
          () => ({ status: "fulfilled" as const }),
          (reason: Error) => ({ status: "rejected" as const, reason }),
        );
      expect(await env.waitUntilBlocked(callback)).toContain(remover.pid);
      expect(await settleState(write)).toBe("pending");
    } finally {
      await gate.open();
      expect(await removal).toEqual({ removed: true });
      if (write) {
        const result = await write;
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") expect(pgErrorInfo(result.reason).code).toBe("23503");
      }
      await gate.drop();
    }
    await expectRemoved();
  });
});

describePostgres("forge user-token refresh under real contention", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;

  beforeEach(async () => {
    vi.stubEnv("UNC_E2E_FORGE_OAUTH_ORIGIN", undefined);
    vi.mocked(undiciFetch).mockReset();
    env = await createPostgresTestEnv({ label: "forge_refresh", schema: { kind: "app" } });
    first = await env.session("first forge refresh");
    second = await env.session("contending forge refresh");
    await seedInstance(first);
    await first.db.insert(credentialAccounts).values({
      id: "forge-link",
      userId: "forge-user",
      providerId: PROVIDER_ID,
      accountId: "42",
      accessToken: encryptAppSecret(ACCESS_REF, "old-access"),
      refreshToken: encryptAppSecret(REFRESH_REF, "single-use-refresh"),
      accessTokenExpiresAt: new Date(NOW - 1000),
      refreshTokenExpiresAt: new Date(NOW + 86_400_000),
      scope: "email,read_user,write_repository",
    });
  }, 180_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.mocked(undiciFetch).mockReset();
    await env.destroy();
  });

  it.each([false, true])(
    "refreshes once under contention with rejected-version freshness=%s",
    async (fresh) => {
      if (fresh)
        await first.db
          .update(credentialAccounts)
          .set({ accessTokenExpiresAt: new Date(NOW + 3600_000) })
          .where(eq(credentialAccounts.id, "forge-link"));
      const [link] = await first.db
        .select()
        .from(credentialAccounts)
        .where(eq(credentialAccounts.id, "forge-link"));
      const replaces = userCredentialFence(must(link, "Rejected link"));
      const requested = barrier();
      const mayReply = barrier();
      let spent = false;
      const fetch = vi.fn(async (input: string, init: RequestInit): Promise<Response> => {
        expect(input).toBe("https://8.8.8.8/oauth/token");
        if (!(init.body instanceof URLSearchParams)) throw new Error("Expected OAuth form body");
        expect(init.body.get("grant_type")).toBe("refresh_token");
        expect(init.body.get("refresh_token")).toBe("single-use-refresh");
        expect(init.body.get("client_id")).toBe("synthetic-gitlab-client");
        expect(init.body.get("client_secret")).toBe("synthetic-secret");
        expect(init.body.get("redirect_uri")).toBe(
          `http://localhost:3000/api/auth/callback/${PROVIDER_ID}`,
        );
        if (spent) return new Response('{"error":"invalid_grant"}', { status: 400 });
        spent = true;
        requested.release();
        await mayReply.wait;
        return new Response(
          JSON.stringify({
            access_token: "new-access",
            refresh_token: "rotated-refresh",
            expires_in: 3600,
            refresh_token_expires_in: 86_400,
            scope: "read_user write_repository",
          }),
        );
      });
      const refresh = (session: PostgresSession) =>
        getForgeUserAccessToken(session.db, "forge-user", PROVIDER_ID, {
          minRemaining: 60_000,
          fresh,
          replaces: fresh ? replaces : undefined,
          minter: new InAppForgeTokenMinter({ db: session.db, fetch, now: () => NOW }),
          now: () => NOW,
        }).then(
          (token) => ({ token }),
          (error: Error) => ({ error }),
        );
      const a = refresh(first);
      await requested.wait;
      const b = refresh(second);
      try {
        expect(await env.waitUntilBlocked(second)).toContain(first.pid);
        expect(await settleState(b)).toBe("pending");
        expect(fetch).toHaveBeenCalledTimes(1);
        const [stored] = await env.readCommitted<{ access_token_ciphertext: string }>(
          "SELECT access_token_ciphertext FROM credential_accounts WHERE id='forge-link'",
        );
        expect(
          decryptAppSecret(ACCESS_REF, must(stored, "Committed link").access_token_ciphertext),
        ).toBe("old-access");
      } finally {
        mayReply.release();
        expect(await Promise.all([a, b])).toEqual([
          { token: "new-access" },
          { token: "new-access" },
        ]);
      }
      expect(fetch).toHaveBeenCalledTimes(1);
      const [row] = await env.readCommitted<{
        access_token_ciphertext: string;
        refresh_token_ciphertext: string;
        access_token_expires_at: Date;
        refresh_token_expires_at: Date;
        scope: string;
      }>("SELECT * FROM credential_accounts WHERE id='forge-link'");
      const stored = must(row, "Renewed link");
      expect(decryptAppSecret(ACCESS_REF, stored.access_token_ciphertext)).toBe("new-access");
      expect(decryptAppSecret(REFRESH_REF, stored.refresh_token_ciphertext)).toBe(
        "rotated-refresh",
      );
      expect(stored.access_token_expires_at).toEqual(new Date(NOW + 3_600_000));
      expect(stored.refresh_token_expires_at).toEqual(new Date(NOW + 86_400_000));
      expect(stored.scope).toBe("read_user,write_repository");
      expect(JSON.stringify(row)).not.toContain("new-access");
      expect(JSON.stringify(row)).not.toContain("rotated-refresh");
    },
  );

  it("refreshes within a single-connection outer transaction using transaction-bound configuration", async () => {
    const fetch = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            access_token: "outer-access",
            refresh_token: "outer-refresh",
            expires_in: 3600,
          }),
        ),
      ),
    );
    // This minter's root handle shares the checked-out single-connection pool.
    const minter = new InAppForgeTokenMinter({ db: first.db, fetch, now: () => NOW });
    const token = await first.db.transaction((tx) =>
      getForgeUserAccessToken(tx, "forge-user", PROVIDER_ID, { minter, now: () => NOW }),
    );
    expect(token).toBe("outer-access");
    expect(fetch).toHaveBeenCalledTimes(1);
    const [row] = await env.readCommitted<{ access_token_ciphertext: string }>(
      "SELECT access_token_ciphertext FROM credential_accounts WHERE id='forge-link'",
    );
    expect(decryptAppSecret(ACCESS_REF, must(row, "Committed token").access_token_ciphertext)).toBe(
      "outer-access",
    );
  }, 15_000);

  it("rolls back a rejected refresh and releases the link lock to another backend", async () => {
    const before = await env.readCommitted("SELECT * FROM credential_accounts");
    const requested = barrier();
    const mayReply = barrier();
    const fetch = vi.fn(async (): Promise<Response> => {
      requested.release();
      await mayReply.wait;
      return new Response('{"error":"invalid_grant","error_description":"private-provider-body"}', {
        status: 400,
      });
    });
    const refresh = getForgeUserAccessToken(first.db, "forge-user", PROVIDER_ID, {
      minter: new InAppForgeTokenMinter({ db: first.db, fetch, now: () => NOW }),
      now: () => NOW,
    }).then(
      () => null,
      (error: Error) => error,
    );
    await requested.wait;
    const waiter = second.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM credential_accounts WHERE id='forge-link' FOR UPDATE`);
    });
    try {
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      expect(await settleState(waiter)).toBe("pending");
    } finally {
      mayReply.release();
      const error = await refresh;
      expect(error).toBeInstanceOf(ForgeLinkNeedsReauthError);
      expect(error?.message).not.toContain("private-provider-body");
      await waiter;
    }
    expect(await env.readCommitted("SELECT * FROM credential_accounts")).toEqual(before);
    await env.assertNotBlocked(second);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("aborts a response body stalled after headers at the total deadline, rolls back and releases the lock", async () => {
    const before = await env.readCommitted("SELECT * FROM credential_accounts");
    const headersSent = barrier();
    expect(FORGE_OAUTH_DEADLINE_MS).toBe(10_000);
    const cancelled = vi.fn();
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        bodyController = controller;
        controller.enqueue(new TextEncoder().encode('{"access_token":"unfinished'));
      },
      cancel() {
        cancelled();
      },
    });
    vi.mocked(undiciFetch).mockImplementationOnce(() => {
      headersSent.release();
      return Promise.resolve(
        new UndiciResponse(stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    const nativeSetTimeout = globalThis.setTimeout;
    const nativeClearTimeout = globalThis.clearTimeout;
    let fireDeadline: (() => void) | undefined;
    let deadlineHandle: ReturnType<typeof setTimeout> | undefined;
    const timers = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation((callback, delay, ...args: TimerArgs) => {
        if (delay !== 10_000) return nativeSetTimeout(callback, delay, ...args);
        expect(fireDeadline).toBeUndefined();
        fireDeadline = () => {
          callback(...args);
        };
        deadlineHandle = nativeSetTimeout(() => {
          fireDeadline?.();
          bodyController?.error(new Error("deadline test hang guard"));
        }, 30_000);
        return deadlineHandle;
      });
    const clears = vi.spyOn(globalThis, "clearTimeout");
    let refresh: Promise<Error | null> | undefined;
    let waiter: Promise<void> | undefined;
    try {
      refresh = getForgeUserAccessToken(first.db, "forge-user", PROVIDER_ID, {
        minter: new InAppForgeTokenMinter({ db: first.db, now: () => NOW }),
        now: () => NOW,
      }).then(
        () => null,
        (error: Error) => error,
      );
      await Promise.race([
        headersSent.wait,
        refresh.then((error) => {
          throw error ?? new Error("refresh returned before response headers");
        }),
      ]);
      waiter = second.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM credential_accounts WHERE id='forge-link' FOR UPDATE`);
      });
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      expect(await settleState(waiter)).toBe("pending");
      expect(await settleState(refresh)).toBe("pending");
      expect(fireDeadline).toBeTypeOf("function");
      fireDeadline?.();
      const error = await refresh;
      expect(error).toMatchObject({ name: "ForgeOAuthTokenError", reason: "request_failed" });
      expect(error?.message).not.toContain("unfinished");
      await waiter;
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(undiciFetch).toHaveBeenCalledTimes(1);
      expect(clears).toHaveBeenCalledWith(deadlineHandle);
      expect(await env.readCommitted("SELECT * FROM credential_accounts")).toEqual(before);
      await env.assertNotBlocked(second);
    } finally {
      fireDeadline?.();
      bodyController?.error(new Error("deadline test cleanup"));
      await Promise.allSettled([...(refresh ? [refresh] : []), ...(waiter ? [waiter] : [])]);
      nativeClearTimeout(deadlineHandle);
      clears.mockRestore();
      timers.mockRestore();
    }
  }, 60_000);
});

describePostgres("forge OAuth migration from the C1 schema", () => {
  it("migrates existing password, Slack and MCP rows transactionally and enforces link constraints", async () => {
    const base = must(postgresTestUrl(), "PostgreSQL URL required");
    const database = `${scratchDatabasePrefix()}forge_migration_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
    const directory = await mkdtemp(join(tmpdir(), "unc-forge-pg-migration-"));
    const migrations = resolve("drizzle/migrations");
    const boundary = "20261018223655_c3_forge_oauth";
    const admin = new Client({ connectionString: base });
    const client = new Client({ connectionString: withDatabase(base, database) });
    admin.on("error", () => {
      // Database cleanup can terminate an idle backend.
    });
    client.on("error", () => {
      // Database cleanup can terminate an idle backend.
    });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE "${database}"`);
      await client.connect();
      const db = drizzle({ client });
      for (const entry of await readdir(migrations, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name < boundary) {
          await cp(join(migrations, entry.name), join(directory, entry.name), { recursive: true });
        }
      }
      await migrate(db, { migrationsFolder: directory });
      await client.query(`
        INSERT INTO users (id,name,email,email_verified) VALUES ('forge-user','Forge User','forge@example.test',true);
        INSERT INTO accounts (id,slug,created_at) VALUES ('forge-account','forge-account',now());
        INSERT INTO credential_accounts (id,account_id,provider_id,user_id,password)
          VALUES ('password','forge-user','credential','forge-user','password-hash');
        INSERT INTO account_integrations (id,account_id,provider,display_name)
          VALUES ('slack','forge-account','slack','Slack');
        INSERT INTO account_integrations (id,account_id,provider,display_name,alias,url,auth_type)
          VALUES ('mcp','forge-account','mcp','MCP','mcp','https://mcp.example.test','none');
      `);
      const before = await client.query<{ name: string }>(
        "SELECT name FROM drizzle.__drizzle_migrations ORDER BY name",
      );
      await cp(join(migrations, boundary), join(directory, boundary), { recursive: true });
      await migrate(db, { migrationsFolder: directory });
      expect(
        (await client.query("SELECT name FROM drizzle.__drizzle_migrations ORDER BY name")).rows,
      ).toEqual([...before.rows, { name: boundary }]);
      expect(
        (
          await client.query(
            "SELECT password,gitlab_instance_id FROM credential_accounts WHERE id='password'",
          )
        ).rows,
      ).toEqual([{ password: "password-hash", gitlab_instance_id: null }]);
      expect(
        (
          await client.query(
            "SELECT provider,config,external_id FROM account_integrations ORDER BY id",
          )
        ).rows,
      ).toEqual([
        { provider: "mcp", config: null, external_id: null },
        { provider: "slack", config: null, external_id: null },
      ]);
      await client.query(
        `INSERT INTO account_integrations (id,account_id,provider,display_name,external_id,config)
         VALUES ($1,'forge-account','gitlab_instance','GitLab','gitlab.example.test',$2::jsonb)`,
        [
          INSTANCE_ID,
          JSON.stringify({
            applicationId: "client",
            clientSecretCiphertext: encryptGitlabInstanceSecret(INSTANCE_ID, "synthetic-secret"),
          }),
        ],
      );
      await client.query(
        "INSERT INTO credential_accounts (id,account_id,provider_id,user_id) VALUES ('link','42',$1,'forge-user')",
        [PROVIDER_ID],
      );
      expect(
        (await client.query("SELECT gitlab_instance_id FROM credential_accounts WHERE id='link'"))
          .rows,
      ).toEqual([{ gitlab_instance_id: INSTANCE_ID }]);
      for (const [id, accountId, providerId, code] of [
        ["missing", "42", "gitlab:missing", "23503"],
        ["duplicate-user-provider", "43", PROVIDER_ID, "23505"],
      ]) {
        await expect(
          client.query(
            "INSERT INTO credential_accounts (id,account_id,provider_id,user_id) VALUES ($1,$2,$3,'forge-user')",
            [id, accountId, providerId],
          ),
        ).rejects.toMatchObject({ code });
      }
      await client.query("DELETE FROM account_integrations WHERE id=$1", [INSTANCE_ID]);
      expect((await client.query("SELECT id FROM credential_accounts ORDER BY id")).rows).toEqual([
        { id: "password" },
      ]);
      await expect(
        client.query(
          `INSERT INTO account_integrations (id,account_id,provider,display_name,external_id,config)
         VALUES ('plaintext','forge-account','gitlab_instance','GitLab','bad.example.test','{"applicationId":"client","clientSecretCiphertext":"plaintext"}')`,
        ),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await client.end();
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await admin.end();
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);
});

describePostgres("OAuth-only last-method unlink under real contention", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;
  let keeper: PostgresSession;
  let signed: Awaited<ReturnType<typeof signUpAndCreateOrganization>>;
  let signedContext: TRPCContext;

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "forge_unlink", schema: { kind: "app" } });
    first = await env.session("first OAuth unlink");
    second = await env.session("contending last-method unlink");
    keeper = await env.session("Better Auth unlink commit gate");
    const pooled = drizzle({ client: env.pool(4), relations: appRelations });
    setTestDb(pooled);
    resetAuthForTests();
    signed = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "unlink@example.test",
      password: "password12345",
      handle: "forge-unlink",
      organizationHandle: "forge-unlink",
    });
    signedContext = await createTRPCContext(signed.headers);
    expect(signedContext.session?.user.id).toBe(signed.userId);
    await pooled.delete(credentialAccounts).where(eq(credentialAccounts.userId, signed.userId));
    await pooled.insert(credentialAccounts).values([
      { id: "github-link", userId: signed.userId, providerId: "github", accountId: "42" },
      { id: "gitlab-link", userId: signed.userId, providerId: "gitlab", accountId: "43" },
    ]);
    await keeper.query(`
      CREATE FUNCTION park_github_unlink() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF OLD.provider_id = 'github' THEN
          PERFORM pg_advisory_xact_lock(hashtext('forge-unlink-commit-gate'));
        END IF;
        RETURN OLD;
      END $$;
      CREATE TRIGGER park_github_unlink AFTER DELETE ON credential_accounts
        FOR EACH ROW EXECUTE FUNCTION park_github_unlink();
    `);
  }, 180_000);

  afterEach(async () => {
    setTestDb(null);
    resetAuthForTests();
    await env.destroy();
  });

  it("lets one unlink commit and refuses the competing unlink of the sole remaining sign-in method", async () => {
    const a = linkedAccountsRouter.createCaller({ ...signedContext, db: first.db });
    const b = linkedAccountsRouter.createCaller({ ...signedContext, db: second.db });
    await keeper.query("SELECT pg_advisory_lock(hashtext('forge-unlink-commit-gate'))");
    const firstUnlink = a.unlink({ providerId: "github" });
    let lastUnlink: Promise<Error | null> | undefined;
    try {
      expect(await env.waitUntilBlocked(first)).toContain(keeper.pid);
      lastUnlink = b.unlink({ providerId: "gitlab" }).then(
        () => null,
        (error: Error) => error,
      );
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      expect(await settleState(lastUnlink)).toBe("pending");
      expect(
        await env.readCommitted("SELECT provider_id FROM credential_accounts ORDER BY provider_id"),
      ).toEqual([{ provider_id: "github" }, { provider_id: "gitlab" }]);
    } finally {
      await keeper.query("SELECT pg_advisory_unlock(hashtext('forge-unlink-commit-gate'))");
      expect(await firstUnlink).toEqual({ ok: true });
      if (lastUnlink)
        expect(await lastUnlink).toMatchObject({
          code: "PRECONDITION_FAILED",
          message: "last_sign_in_method",
        });
    }
    expect(await env.readCommitted("SELECT id,provider_id FROM credential_accounts")).toEqual([
      { id: "gitlab-link", provider_id: "gitlab" },
    ]);
    expect(await b.list()).toMatchObject({
      hasPassword: false,
      rows: [{ providerId: "gitlab", canUnlink: false }],
    });
    await expect(b.unlink({ providerId: "gitlab" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "last_sign_in_method",
    });
    expect((await (await getAuth()).api.getSession({ headers: signed.headers }))?.user.id).toBe(
      signed.userId,
    );
  });
});
