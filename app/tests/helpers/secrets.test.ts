import {
  releaseTestAccountKeys,
  openSealedSecret,
  provisionTestAccountKeys,
  provisionTestAccountKeysForPostgres,
  seedAccount,
  seedMcpSecrets,
  seedProjectGitToken,
  seedTestGitPat,
  seedRuntimeEnv,
  sealTestSecret,
} from "./secrets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { PGlite } from "@electric-sql/pglite";
import { accounts, accountKeys, projectGitRemotes, secrets, tasks } from "@/server/db/schema";
import { requireRemoteSelection } from "@/server/git/remote-connection";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import { projectGitEnvelope as envelopeForProject } from "./secrets";
import { getEnvelope, listProjection, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "./db";
import { attachFixtureRepository, scaffoldTask } from "./fixtures";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "./runtime-fixtures";

let db: TestDb;
let pglite: PGlite;
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
});

async function opened(
  accountId: string,
  scope: "account" | "project" | "runtime",
  scopeId: string,
  name: string,
) {
  const envelope = await getEnvelope(db, { scope, scopeId, name });
  if (!envelope) throw new Error("Missing seeded envelope");
  const keys = await releaseTestAccountKeys(db, accountId);
  try {
    const key = keys.find((candidate) => candidate.kid === envelope.kid);
    if (!key) throw new Error("Missing seeded account key");
    return await openSealedSecret(key.privateKey, envelope);
  } finally {
    for (const key of keys) key.privateKey.fill(0);
  }
}

describe("secret fixtures", () => {
  it("pins a task and grants the stored PAT only to the fixture's remote and project", async () => {
    const repository = { repoUrl: "https://github.com/acme/primary", forgeRepoId: "42" };
    const fixture = await scaffoldTask(db, { repository });
    const [remote] = await db.select().from(projectGitRemotes);
    if (!remote) throw new Error("Missing fixture remote");
    const { accountId, projectId, userId, taskId } = fixture;
    expect(
      await db
        .select({ remoteId: tasks.remoteId, baseBranch: tasks.baseBranch })
        .from(tasks)
        .where(eq(tasks.id, taskId)),
    ).toEqual([{ remoteId: remote.id, baseBranch: "main" }]);
    const integrationId = await seedTestGitPat(db, {
      accountId,
      gitProvider: remote.gitProvider,
      origin: remote.origin,
      projectIds: [projectId],
      repositories: [remote],
    });
    expect(
      (await requireRemoteSelection(db, { accountId, projectId, remoteId: remote.id })).anchor
        .integrationId,
    ).toBe(integrationId);
    const other = await scaffoldTask(db, { accountId, userId, repository });
    const [shared] = await db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.projectId, other.projectId));
    if (!shared) throw new Error("Missing second attachment of the same repository");
    const sibling = await attachFixtureRepository(db, fixture, {
      repoUrl: "https://github.com/acme/sibling",
      forgeRepoId: "43",
      name: "sibling",
    });
    for (const denied of [shared, sibling]) {
      await expect(
        requireRemoteSelection(db, {
          accountId,
          projectId: denied.projectId,
          remoteId: denied.id,
        }),
      ).rejects.toThrow();
    }
  });

  it("creates the account and key together and reuses explicitly provisioned keys", async () => {
    const account = await seedAccount(db, { slug: "fixture" });
    const [key] = await db.select().from(accountKeys);
    expect(key?.accountId).toBe(account.id);
    const first = await provisionTestAccountKeys(db, account.id);
    expect(first.kid).toBe(key?.id);
    await db.transaction(async (tx) => {
      expect(await provisionTestAccountKeys(tx, account.id)).toEqual(first);
    });
    expect(await db.select().from(accountKeys)).toHaveLength(1);
  });

  it("rolls account creation back when key provisioning fails", async () => {
    vi.stubEnv("LOCAL_KBS_MASTER_KEY", undefined);
    await expect(seedAccount(db, { id: "missing-root", slug: "missing-root" })).rejects.toThrow(
      "LOCAL_KBS_MASTER_KEY",
    );
    expect(await db.select().from(accounts)).toEqual([]);
    expect(await db.select().from(accountKeys)).toEqual([]);
  });

  it("provisions through the raw-SQL seeder's session adapter", async () => {
    await db
      .insert(accounts)
      .values({ id: "session-owner", slug: "session-owner", createdAt: new Date() });
    const first = await provisionTestAccountKeysForPostgres({ db }, "session-owner");
    expect(await provisionTestAccountKeysForPostgres({ db }, "session-owner")).toEqual(first);
    expect(await db.select().from(accountKeys)).toHaveLength(1);
  });

  it("keeps a raw SQL transaction open until its caller rolls it back", async () => {
    await pglite.exec("BEGIN");
    try {
      await pglite.query("INSERT INTO accounts (id, slug, created_at) VALUES ($1, $1, now())", [
        "raw-owner",
      ]);
      await provisionTestAccountKeysForPostgres({ db }, "raw-owner");
      expect(await db.select().from(accountKeys)).toHaveLength(1);
    } finally {
      await pglite.exec("ROLLBACK");
    }
    expect(await db.select().from(accountKeys)).toEqual([]);
    expect(await db.select().from(accounts)).toEqual([]);
  });

  it("requires explicit key provisioning and does not create an account or key on reads", async () => {
    await db.insert(accounts).values({ id: "bare", slug: "bare", createdAt: new Date() });
    await expect(sealTestSecret(db, "bare", "secret")).rejects.toThrow("not provisioned");
    await expect(
      seedRuntimeEnv(db, { accountId: "bare", runtimeId: "rt", env: { TOKEN: "secret" } }),
    ).rejects.toThrow("not provisioned");
    await expect(provisionTestAccountKeys(db, "absent")).rejects.toThrow("Account not found");
    expect(await db.select().from(accountKeys)).toEqual([]);
    expect(await db.select().from(secrets)).toEqual([]);
  });

  it("seals router input without persisting and replaces only the verified fixture PAT", async () => {
    const account = await seedAccount(db, { slug: "fixture" });
    const sealed = await sealTestSecret(db, account.id, "synthetic-router-secret");
    expect(sealed.last4).toBe("cret");
    expect(await db.select().from(secrets)).toEqual([]);
    expect(await envelopeForProject(db, "absent")).toBeNull();
    await expect(
      seedProjectGitToken(db, { accountId: account.id, projectId: "absent" }),
    ).rejects.toThrow("Missing verified fixture attachment");

    const fixture = await scaffoldTask(db, {
      repository: { repoUrl: "https://github.com/acme/primary", forgeRepoId: "42" },
      withWorker: false,
    });
    const token = await seedProjectGitToken(db, fixture);
    expect(await envelopeForProject(db, fixture.projectId)).toEqual(token.envelope);
    const replacement = await seedProjectGitToken(db, { ...fixture, plaintext: "replacement-pat" });
    expect(replacement.envelope).not.toEqual(token.envelope);
    expect(await envelopeForProject(db, fixture.projectId)).toEqual(replacement.envelope);
    const rows = await db.select().from(secrets);
    expect(rows).toEqual([
      expect.objectContaining({ scope: "account", name: SECRET_NAMES.gitPatToken }),
    ]);
    const [row] = rows;
    if (!row) throw new Error("Missing PAT secret");
    expect(await opened(fixture.accountId, "account", row.scopeId, SECRET_NAMES.gitPatToken)).toBe(
      "replacement-pat",
    );
  });

  it("seeds bearer, individual headers and OAuth tokens with absent refresh remaining absent", async () => {
    const account = await seedAccount(db, { slug: "fixture" });
    await seedMcpSecrets(db, {
      accountId: account.id,
      integrationId: "mcp",
      bearerToken: "synthetic-bearer-token",
      staticHeaders: { "X-Empty": "", "X-Short": "abc" },
      accessToken: "synthetic-access-token",
      refreshToken: null,
    });
    expect(await opened(account.id, "account", "mcp", SECRET_NAMES.mcpBearerToken)).toBe(
      "synthetic-bearer-token",
    );
    expect(await opened(account.id, "account", "mcp", "mcp_header:X-Empty")).toBe("");
    expect(await opened(account.id, "account", "mcp", "mcp_header:X-Short")).toBe("abc");
    expect(await opened(account.id, "account", "mcp", SECRET_NAMES.mcpOauthAccessToken)).toBe(
      "synthetic-access-token",
    );
    expect(
      await getEnvelope(db, {
        scope: "account",
        scopeId: "mcp",
        name: SECRET_NAMES.mcpOauthRefreshToken,
      }),
    ).toBeNull();
    expect(
      (await listProjection(db, "account", "mcp"))
        .filter((row) => row.name.startsWith(SECRET_NAMES.mcpHeaderPrefix))
        .every((row) => row.last4 === null),
    ).toBe(true);
    await seedMcpSecrets(db, {
      accountId: account.id,
      integrationId: "mcp",
      refreshToken: "synthetic-refresh-token",
    });
    expect(await opened(account.id, "account", "mcp", SECRET_NAMES.mcpOauthRefreshToken)).toBe(
      "synthetic-refresh-token",
    );
  });

  it("seeds runtime env without modifying another runtime or the process environment", async () => {
    const account = await seedAccount(db, { slug: "fixture" });
    const before = process.env.SYNTHETIC_KBS_ENV;
    const seeded = await seedRuntimeEnv(db, {
      accountId: account.id,
      runtimeId: "runtime",
      env: { SYNTHETIC_KBS_ENV: "synthetic-runtime-secret", EMPTY: "" },
    });
    expect(Object.keys(seeded).sort()).toEqual(["EMPTY", "SYNTHETIC_KBS_ENV"]);
    expect(await opened(account.id, "runtime", "runtime", "SYNTHETIC_KBS_ENV")).toBe(
      "synthetic-runtime-secret",
    );
    expect(await opened(account.id, "runtime", "runtime", "EMPTY")).toBe("");
    expect(await listProjection(db, "runtime", "other")).toEqual([]);
    expect(process.env.SYNTHETIC_KBS_ENV).toBe(before);
    expect(
      JSON.stringify(await db.select().from(secrets).where(eq(secrets.scope, "runtime"))),
    ).not.toContain("synthetic-runtime-secret");
  });
  it("gives the shared task scaffold an account key and sealed git token", async () => {
    const fixture = await scaffoldTask(db, { withWorker: false });
    expect(await new LocalKbsBroker(db).publicKey(fixture.accountId)).toMatchObject({
      accountId: fixture.accountId,
      status: "active",
    });
    const [row] = await db.select().from(secrets);
    if (!row) throw new Error("Missing fixture PAT");
    expect(row).toMatchObject({ scope: "account", name: SECRET_NAMES.gitPatToken });
    expect(await envelopeForProject(db, fixture.projectId)).not.toBeNull();
    expect(await opened(fixture.accountId, "account", row.scopeId, SECRET_NAMES.gitPatToken)).toBe(
      "t",
    );
  });

  it("gives the two-agent workflow fixture an account key and sealed git token", async () => {
    const runtimeAccount = await seedAccount(db, { slug: "fixture-runtime-account" });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: runtimeAccount.id,
      assigneeUserId: "fixture-runtime-owner",
    });
    const fixture = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    expect(await new LocalKbsBroker(db).publicKey(fixture.accountId)).toMatchObject({
      accountId: fixture.accountId,
      status: "active",
    });
    const [row] = await db.select().from(secrets);
    if (!row) throw new Error("Missing fixture PAT");
    expect(row).toMatchObject({ scope: "account", name: SECRET_NAMES.gitPatToken });
    expect(await envelopeForProject(db, fixture.projectId)).not.toBeNull();
    expect(await opened(fixture.accountId, "account", row.scopeId, SECRET_NAMES.gitPatToken)).toBe(
      "tok",
    );
  });
});
