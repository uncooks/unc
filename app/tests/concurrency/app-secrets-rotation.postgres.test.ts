import {
  CREDENTIAL_ACCOUNT_TOKEN_COLUMNS,
  credentialAccountTokenRef,
} from "@/server/app-secrets/credential-accounts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { spawn } from "node:child_process";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appSecretFingerprint } from "@/server/app-secrets/aead";
import {
  decryptAppSecret,
  decryptGithubAppSecret,
  encryptAppSecret,
  encryptGithubAppSecret,
  encryptPushAuth,
  encryptSlackInstallationSecrets,
} from "@/server/app-secrets";
import { authenticateWebhook } from "@/server/integrations/webhook/auth";
import { decryptWebhookSecret } from "@/server/integrations/webhook/secrets";
import { webhookSubscriptionAuthority } from "@/server/integrations/routing/authority/webhook-subscription";
import { rotateAppSecrets } from "@/server/app-secrets/rotate";
import { githubAppSettingSchema } from "@/server/db/json-types";
import { instanceSettings, projectLoops, projectSubscriptions } from "@/server/db/schema";
import { runAppSecretsRotation } from "../../scripts/app-secrets-rotate";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedProjectFixture, type ProjectFixture } from "../helpers/postgres-task-state";
import { attachFixtureRepository } from "../helpers/fixtures";
import { must } from "../helpers/assert";

const OLD = `old:${"56".repeat(32)}`;
const NEW = `new:${"78".repeat(32)},${OLD}`;
const SECRET = "synthetic-rotation-secret";
const ENDPOINT = "https://push.example.test/rotation";
function cli(url: string, args: string[]) {
  const child = spawn(
    process.execPath,
    ["node_modules/tsx/dist/cli.mjs", "scripts/app-secrets-rotate.ts", ...args],
    {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "test",
        DATABASE_URL: url,
        APP_SECRETS_KEYRING: NEW,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ code, output });
    });
  });
}

describePostgres("online app-secret rotation", () => {
  let env: PostgresTestEnv;
  let actor: PostgresSession;
  let writer: PostgresSession;
  let f: ProjectFixture;
  let webhookSubscriptionId: string;
  let hookRemoteId: string;
  let webhookSecret: string;
  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "app_secret_rotation", schema: { kind: "app" } });
    actor = await env.session("rotation");
    writer = await env.session("online app writer");
    f = await seedProjectFixture(writer);
    vi.stubEnv("APP_SECRETS_KEYRING", OLD);
    const loopId = randomUUID();
    webhookSubscriptionId = randomUUID();
    const config = { authMode: "static_header", authHeaderName: "x-webhook-secret" };
    await writer.db.insert(projectLoops).values({
      id: loopId,
      accountId: f.accountId,
      projectId: f.projectId,
      name: "Rotation webhook",
      action: "create",
      createdBy: f.userId,
    });
    await writer.db.insert(projectSubscriptions).values({
      id: webhookSubscriptionId,
      loopId,
      accountId: f.accountId,
      projectId: f.projectId,
      provider: "webhook",
      authorityKind: "webhook_subscription",
      authorityConfig: config,
      connectionKey: `subscription:${webhookSubscriptionId}`,
      eventTypes: ["request"],
      payloadSchemas: { request: { type: "object" } },
    });
    const credentials = await writer.db.transaction((tx) =>
      must(
        webhookSubscriptionAuthority.onSubscriptionCreated?.bind(webhookSubscriptionAuthority),
        "Webhook creation hook",
      )(tx, {
        subscriptionId: webhookSubscriptionId,
        config,
      }),
    );
    webhookSecret = z.object({ secret: z.string() }).parse(credentials.revealOnce).secret;

    for (const id of ["slack-fingerprint-old", "slack-ciphertext-old"]) {
      await writer.query(
        "INSERT INTO account_integrations (id,account_id,provider,display_name) VALUES ($1,$2,'slack',$1)",
        [id, f.accountId],
      );
      const encrypted = encryptSlackInstallationSecrets(id, SECRET, "synthetic-signing");
      await writer.query(
        `INSERT INTO slack_installation_secrets (account_integration_id,account_id,external_workspace_id,bot_token_ciphertext,signing_secret_ciphertext,bot_token_fingerprint,bot_user_id,self_serve_claim_enabled) VALUES ($1,$2,$1,$3,$4,$5,'U_BOT',false)`,
        [
          id,
          f.accountId,
          encrypted.botToken,
          encrypted.signingSecret,
          encrypted.botTokenFingerprint,
        ],
      );
    }
    const remote = await attachFixtureRepository(writer.db, f, {
      repoUrl: "https://github.com/acme/rotation",
      forgeRepoId: "7",
    });
    hookRemoteId = remote.id;
    await writer.query("UPDATE project_git_remotes SET webhook_secret_ciphertext=$1 WHERE id=$2", [
      encryptAppSecret(
        { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: hookRemoteId },
        SECRET,
      ),
      hookRemoteId,
    ]);
    await writer.query(
      "INSERT INTO credential_accounts (id,user_id,provider_id,account_id,access_token_ciphertext,refresh_token_ciphertext,id_token_ciphertext) VALUES ('credential',$1,'synthetic','external',$2,$3,$4)",
      [
        f.userId,
        ...Object.values(CREDENTIAL_ACCOUNT_TOKEN_COLUMNS).map((column) =>
          encryptAppSecret(
            credentialAccountTokenRef(column, {
              userId: f.userId,
              providerId: "synthetic",
              accountId: "external",
            }),
            SECRET,
          ),
        ),
      ],
    );
    await writer.query(
      "INSERT INTO user_push_subscriptions (id,user_id,endpoint,p256dh,auth_ciphertext) VALUES ('push',$1,$2,'synthetic-public',$3)",
      [f.userId, ENDPOINT, encryptPushAuth(ENDPOINT, SECRET)],
    );
    await writer.query(
      "INSERT INTO account_integrations (id,account_id,provider,display_name,alias,url,auth_type,mcp_transport) VALUES ('mcp',$1,'mcp','MCP','mcp','https://mcp.example.test','oauth','http')",
      [f.accountId],
    );
    const sessionId = randomUUID();
    await writer.query(
      "INSERT INTO sessions (id,token,user_id,expires_at) VALUES ($1,$1,$2,now()+interval '1 hour')",
      [sessionId, f.userId],
    );
    await writer.query(
      `INSERT INTO mcp_oauth_pending (state,account_id,account_integration_id,code_verifier_ciphertext,token_endpoint,redirect_uri,lifecycle_revision,resource,authorization_server_url,expires_at,initiator_user_id,initiator_session_id) VALUES ('state',$1,'mcp',$2,'https://mcp.example.test/token','https://unc.example.test/callback',0,'https://mcp.example.test','https://mcp.example.test',now()+interval '1 hour',$3,$4)`,
      [
        f.accountId,
        encryptAppSecret(
          { table: "mcp_oauth_pending", column: "code_verifier_ciphertext", rowId: "state" },
          SECRET,
        ),
        f.userId,
        sessionId,
      ],
    );
    await writer.db.insert(instanceSettings).values({
      key: "github_app",
      value: {
        appId: 4242,
        slug: "unc-rotation",
        name: "unc-rotation",
        clientId: "Iv1.rotation",
        ownerLogin: "rotation-org",
        ownerType: "Organization",
        htmlUrl: "https://github.com/apps/unc-rotation",
        permissions: { contents: "write" },
        events: ["push"],
        createdByUserId: f.userId,
        createdAt: new Date(0).toISOString(),
        clientSecretCiphertext: encryptGithubAppSecret("clientSecret", SECRET),
        privateKeyCiphertext: encryptGithubAppSecret("privateKey", SECRET),
        webhookSecretCiphertext: encryptGithubAppSecret("webhookSecret", SECRET),
      },
    });
    vi.stubEnv("APP_SECRETS_KEYRING", NEW);
    await writer.query(
      "UPDATE slack_installation_secrets SET bot_token_ciphertext=$1 WHERE account_integration_id='slack-fingerprint-old'",
      [
        encryptSlackInstallationSecrets("slack-fingerprint-old", SECRET, "synthetic-signing")
          .botToken,
      ],
    );
    await writer.query(
      "UPDATE slack_installation_secrets SET bot_token_fingerprint=$1 WHERE account_integration_id='slack-ciphertext-old'",
      [appSecretFingerprint(SECRET)],
    );
  }, 180_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    await env.destroy();
  });
  async function snapshot() {
    return env.readCommitted(`SELECT jsonb_build_object(
      'slack',(SELECT jsonb_agg(to_jsonb(x) ORDER BY account_integration_id) FROM slack_installation_secrets x),
      'subscriptions',(SELECT jsonb_agg(to_jsonb(x)) FROM project_subscriptions x),
      'remote',(SELECT jsonb_agg(to_jsonb(x)) FROM project_git_remotes x),
      'credential',(SELECT jsonb_agg(to_jsonb(x)) FROM credential_accounts x),
      'push',(SELECT jsonb_agg(to_jsonb(x)) FROM user_push_subscriptions x),
      'pending',(SELECT jsonb_agg(to_jsonb(x)) FROM mcp_oauth_pending x),
      'effects',(SELECT jsonb_agg(to_jsonb(x)) FROM task_effects x),
      'instance',(SELECT jsonb_agg(to_jsonb(x)) FROM instance_settings x)) AS value`);
  }

  it("rotates every secret column in bounded batches, repairs mixed Slack kids and stays idempotent", async () => {
    const checked = await rotateAppSecrets(actor.db, { check: true });
    expect(checked.converged).toBe(false);
    expect(checked.counts.every((count) => count.rotated === 0)).toBe(true);
    const result = await rotateAppSecrets(actor.db, { batchSize: 1 });
    expect(result.converged).toBe(true);
    expect(result.counts.every((count) => count.remaining === 0)).toBe(true);
    expect(result.counts.find((count) => count.column === "bot_token_ciphertext")?.rotated).toBe(2);
    for (const row of await env.readCommitted<{
      account_integration_id: string;
      bot_token_ciphertext: string;
      signing_secret_ciphertext: string;
      bot_token_fingerprint: string;
    }>("SELECT * FROM slack_installation_secrets")) {
      expect(row.bot_token_ciphertext).toMatch(/^as1\.new\./);
      expect(row.signing_secret_ciphertext).toMatch(/^as1\.new\./);
      expect(row.bot_token_fingerprint).toBe(appSecretFingerprint(SECRET));
      expect(
        decryptAppSecret(
          {
            table: "slack_installation_secrets",
            column: "bot_token_ciphertext",
            rowId: row.account_integration_id,
          },
          row.bot_token_ciphertext,
        ),
      ).toBe(SECRET);
    }
    const credentialIdentity = JSON.stringify([f.userId, "synthetic", "external"]);
    const fields = [
      { table: "project_git_remotes", column: "webhook_secret_ciphertext", id: hookRemoteId },
      ...Object.values(CREDENTIAL_ACCOUNT_TOKEN_COLUMNS).map((column) => ({
        table: "credential_accounts",
        column,
        id: credentialIdentity,
      })),
      { table: "user_push_subscriptions", column: "auth_ciphertext", id: ENDPOINT },
      { table: "mcp_oauth_pending", column: "code_verifier_ciphertext", id: "state" },
    ];
    for (const field of fields) {
      const row = must(
        (
          await env.readCommitted<{ value: string }>(
            `SELECT "${field.column}" AS value FROM "${field.table}"`,
          )
        )[0],
        "Rotated row",
      );
      expect(row.value).toMatch(/^as1\.new\./);
      expect(
        decryptAppSecret({ table: field.table, column: field.column, rowId: field.id }, row.value),
      ).toBe(SECRET);
    }
    expect(result.counts.find((count) => count.table === "instance_settings")?.rotated).toBe(1);
    const [setting] = await writer.db.select().from(instanceSettings);
    const app = githubAppSettingSchema.parse(must(setting, "GitHub App setting").value);
    for (const [field, envelope] of [
      ["clientSecret", app.clientSecretCiphertext],
      ["privateKey", app.privateKeyCiphertext],
      ["webhookSecret", must(app.webhookSecretCiphertext, "Webhook secret")],
    ] as const) {
      expect(envelope).toMatch(/^as1\.new\./);
      expect(decryptGithubAppSecret(field, envelope)).toBe(SECRET);
    }
    const before = await snapshot();
    const again = await rotateAppSecrets(actor.db);
    expect(
      again.counts.every(
        (count) => count.rotated === 0 && count.conflicts === 0 && count.remaining === 0,
      ),
    ).toBe(true);
    expect(await snapshot()).toEqual(before);
    vi.stubEnv("APP_SECRETS_KEYRING", `new:${"78".repeat(32)}`);
    expect((await rotateAppSecrets(actor.db, { check: true })).converged).toBe(true);
    const subscription = must(
      (
        await writer.db
          .select()
          .from(projectSubscriptions)
          .where(eq(projectSubscriptions.id, webhookSubscriptionId))
      )[0],
      "Rotated webhook subscription",
    );
    const ciphertext = must(subscription.secretCiphertext, "Rotated webhook ciphertext");
    expect(ciphertext).toMatch(/^as1\.new\./);
    expect(result.counts.find((count) => count.table === "project_subscriptions")).toMatchObject({
      column: "secret_ciphertext",
      rotated: 1,
      remaining: 0,
    });
    expect(
      authenticateWebhook(
        new Request("https://unc.example.test/api/hooks/w/rotation", {
          headers: { "x-webhook-secret": webhookSecret },
        }),
        "{}",
        { authMode: "static_header", authHeaderName: "x-webhook-secret" },
        decryptWebhookSecret(webhookSubscriptionId, ciphertext),
      ),
    ).toBe(true);
  });

  it("preserves an app update committed between read and ciphertext CAS", async () => {
    const read = barrier();
    const resume = barrier();
    let parked = false;
    const rotating = rotateAppSecrets(actor.db, {
      beforeCompareAndSet: async (location) => {
        if (location.table === "user_push_subscriptions" && !parked) {
          parked = true;
          read.release();
          await resume.wait;
        }
      },
    });
    await read.wait;
    try {
      await writer.query(
        "UPDATE user_push_subscriptions SET auth_ciphertext=$1,p256dh='replacement-public' WHERE id='push'",
        [encryptPushAuth(ENDPOINT, "replacement-auth")],
      );
    } finally {
      resume.release();
    }
    const result = await rotating;
    expect(result.counts.find((count) => count.table === "user_push_subscriptions")).toMatchObject({
      conflicts: 1,
      rotated: 0,
      remaining: 0,
    });
    const row = must(
      (
        await env.readCommitted<{ auth_ciphertext: string; p256dh: string }>(
          "SELECT auth_ciphertext,p256dh FROM user_push_subscriptions",
        )
      )[0],
      "Push row",
    );
    expect(row.p256dh).toBe("replacement-public");
    expect(
      decryptAppSecret(
        { table: "user_push_subscriptions", column: "auth_ciphertext", rowId: ENDPOINT },
        row.auth_ciphertext,
      ),
    ).toBe("replacement-auth");
  });

  it("--check reports exit codes without writes and CLI errors exclude source material", async () => {
    const before = await snapshot();
    const log = vi.fn<(message: string) => void>();
    expect(await runAppSecretsRotation({ databaseUrl: env.url, check: true, log })).toBe(1);
    const checked = await cli(env.url, ["--check"]);
    expect(checked.code).toBe(1);
    expect(checked.output).toContain("remaining=1");
    expect(await snapshot()).toEqual(before);
    expect(
      log.mock.calls.every(([message]) => !message.includes(SECRET) && !message.includes("as1.")),
    ).toBe(true);
    expect((await cli(env.url, [])).code).toBe(0);
    const converged = await snapshot();
    expect((await cli(env.url, ["--check"])).code).toBe(0);
    expect(await snapshot()).toEqual(converged);
    await writer.query("UPDATE project_git_remotes SET webhook_secret_ciphertext='as1.old.AAAA'");
    const failed = await cli(env.url, []);
    expect(failed.code).toBe(1);
    expect(failed.output).toContain(
      `project_git_remotes row ${hookRemoteId} column webhook_secret_ciphertext`,
    );
    expect(failed.output).not.toContain(SECRET);
    expect(failed.output).not.toContain("as1.old.AAAA");
    expect((await cli(env.url, ["--invalid"])).code).toBe(1);
  }, 60_000);
});
