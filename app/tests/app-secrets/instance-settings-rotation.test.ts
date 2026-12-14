import {
  encryptUncCloudSettingSecret,
  decryptUncCloudSettingSecret,
  readUncCloudSettings,
} from "@/server/unc-cloud/settings";
import { githubAppSettingSchema } from "@/server/db/json-types";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rotateAppSecrets } from "@/server/app-secrets/rotate";
import { decryptGithubAppSecret } from "@/server/app-secrets";
import { instanceSettings } from "@/server/db/schema";
import { storeGithubAppConversion } from "@/server/git/github-app/manifest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { must } from "../helpers/assert";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let f: Awaited<ReturnType<typeof scaffoldTask>>;
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  f = await scaffoldTask(db, { withWorker: false });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
});
it("rotates the instance GitHub App secrets with the keyring and keeps their plaintext", async () => {
  const stored = await storeGithubAppConversion(
    db,
    {
      id: 1,
      slug: "unc-rotate",
      name: "unc-rotate",
      client_id: "Iv1.rotate",
      client_secret: "client-secret",
      webhook_secret: null,
      pem: "-----BEGIN RSA PRIVATE KEY-----\nsynthetic\n-----END RSA PRIVATE KEY-----\n",
      html_url: "https://github.com/apps/unc-rotate",
      owner: { login: "acme", type: "Organization" },
      permissions: {},
      events: [],
    },
    f.userId,
  );
  expect(stored).toBe(true);
  vi.stubEnv("APP_SECRETS_KEYRING", `new:${"78".repeat(32)},test:${"34".repeat(32)}`);
  const checked = await rotateAppSecrets(db, { check: true });
  expect(checked.counts.find((count) => count.table === "instance_settings")?.remaining).toBe(1);
  const result = await rotateAppSecrets(db);
  expect(result.converged).toBe(true);
  expect(result.counts.find((count) => count.table === "instance_settings")).toMatchObject({
    column: "value.github_app",
    rotated: 1,
    remaining: 0,
  });
  const row = must(
    (await db.select().from(instanceSettings).where(eq(instanceSettings.key, "github_app")))[0],
    "GitHub App row",
  );
  const value = githubAppSettingSchema.parse(row.value);
  expect(value.clientSecretCiphertext).toMatch(/^as1\.new\./);
  expect(value.privateKeyCiphertext).toMatch(/^as1\.new\./);
  expect(value.webhookSecretCiphertext).toBeNull();
  expect(decryptGithubAppSecret("clientSecret", value.clientSecretCiphertext)).toBe(
    "client-secret",
  );
  expect((await rotateAppSecrets(db)).counts.every((count) => count.rotated === 0)).toBe(true);
});

it("checks and rotates GitLab instance JSON secrets with a whole-config CAS", async () => {
  const { encryptGitlabInstanceSecret, decryptGitlabInstanceSecret } =
    await import("@/server/app-secrets");
  const { accountIntegrations } = await import("@/server/db/schema");
  const { gitlabInstanceConfigSchema } = await import("@/server/db/json-types");
  const id = "rotate-gitlab";
  await db.insert(accountIntegrations).values({
    id,
    accountId: f.accountId,
    provider: "gitlab_instance",
    displayName: "gitlab.corp",
    externalId: "gitlab.corp",
    config: {
      applicationId: "app-original",
      clientSecretCiphertext: encryptGitlabInstanceSecret(id, "gitlab-client-secret"),
    },
  });
  vi.stubEnv("APP_SECRETS_KEYRING", `new:${"78".repeat(32)},test:${"34".repeat(32)}`);
  const checked = await rotateAppSecrets(db, { check: true });
  expect(checked.counts.find((count) => count.table === "account_integrations")).toMatchObject({
    column: "config.clientSecretCiphertext",
    remaining: 1,
    rotated: 0,
  });
  let conflicted = false;
  const result = await rotateAppSecrets(db, {
    beforeCompareAndSet: async (location) => {
      if (location.table !== "account_integrations" || conflicted) return;
      conflicted = true;
      const [row] = await db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, id));
      const config = gitlabInstanceConfigSchema.parse(row?.config);
      await db
        .update(accountIntegrations)
        .set({ config: { ...config, applicationId: "app-concurrent" } })
        .where(eq(accountIntegrations.id, id));
    },
  });
  expect(result.counts.find((count) => count.table === "account_integrations")).toMatchObject({
    remaining: 0,
    rotated: 1,
    conflicts: 1,
  });
  const [row] = await db.select().from(accountIntegrations).where(eq(accountIntegrations.id, id));
  const config = gitlabInstanceConfigSchema.parse(row?.config);
  expect(config.applicationId).toBe("app-concurrent");
  expect(config.clientSecretCiphertext).toMatch(/^as1\.new\./);
  expect(decryptGitlabInstanceSecret(id, config.clientSecretCiphertext)).toBe(
    "gitlab-client-secret",
  );
  expect((await rotateAppSecrets(db)).counts.every((count) => count.rotated === 0)).toBe(true);
});

it("rotates both unc cloud settings secrets and preserves a concurrent metadata update", async () => {
  await db.insert(instanceSettings).values({
    key: "unc_cloud",
    value: {
      client_secret_enc: encryptUncCloudSettingSecret("client_secret_enc", "cloud-secret"),
      registration_access_token_enc: encryptUncCloudSettingSecret(
        "registration_access_token_enc",
        "cloud-rat",
      ),
      client_id: "original",
    },
  });
  vi.stubEnv("APP_SECRETS_KEYRING", `new:${"78".repeat(32)},test:${"34".repeat(32)}`);
  const check = await rotateAppSecrets(db, { check: true });
  expect(check.counts.find((row) => row.column === "value.unc_cloud")).toMatchObject({
    remaining: 1,
  });
  let raced = false;
  const result = await rotateAppSecrets(db, {
    beforeCompareAndSet: async ({ column }) => {
      if (column !== "value.unc_cloud" || raced) return;
      raced = true;
      const value = must(await readUncCloudSettings(db), "unc cloud settings");
      await db
        .update(instanceSettings)
        .set({ value: { ...value, client_id: "concurrent" } })
        .where(eq(instanceSettings.key, "unc_cloud"));
    },
  });
  expect(result.counts.find((row) => row.column === "value.unc_cloud")).toMatchObject({
    rotated: 1,
    conflicts: 1,
    remaining: 0,
  });
  const value = must(await readUncCloudSettings(db), "unc cloud settings");
  const secret = must(value.client_secret_enc, "client secret");
  const rat = must(value.registration_access_token_enc, "registration access token");
  expect(secret).toMatch(/^as1\.new\./);
  expect(rat).toMatch(/^as1\.new\./);
  expect(value.client_id).toBe("concurrent");
  expect(decryptUncCloudSettingSecret("client_secret_enc", secret)).toBe("cloud-secret");
  expect(decryptUncCloudSettingSecret("registration_access_token_enc", rat)).toBe("cloud-rat");
});
