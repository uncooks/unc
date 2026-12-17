import { checkpoint } from "@/server/git/upgrade-checkpoint";
import * as capacity from "@/server/git/upgrade-checkpoint";
import { Agent, MockAgent, type MockPool } from "undici";
import * as observers from "@/server/git/upgrade-observe";
import * as installations from "@/server/git/github-app/installations";
import { createFakeGithubApp, stubFakeGithubAppEnv } from "../helpers/fake-github-app";
import { startUpgradeVerification } from "@/server/git/upgrade-verify";
import { clearanceCurrent, verifyUpgradeClearance } from "@/server/git/upgrade-clearance";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { insertProjectRemote } from "@/server/git/project-remotes";
import type { AppDb } from "@/server/db/client";
import * as clock from "@/server/git/observer-inventory";
import { sealTestSecret, unverifiedPat } from "../helpers/secrets";
import * as patVerification from "@/server/git/pat-verification";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { gitTokenBinding, gitTransportTokenBinding } from "@/lib/sealed-secret";
import { getEnvelopeWithIdentity, putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { seedGitlabBot } from "../helpers/fake-gitlab-bot";
import * as minters from "@/server/git/forge-token-minter";
import { GitProviderRateLimitedError } from "@/server/git/errors";
import { projectRepoSelection } from "@/server/engine/repo";
import { taskRepositoryMode } from "@/server/git/task-repository";
import { observerClock } from "@/server/git/observer-inventory";
import { checkUpgrade } from "@/server/git/upgrade-state";
import { verifyUpgradeConnections } from "@/server/git/upgrade-verify";
import * as connection from "@/server/runtime/connection";
import * as maintenance from "@/server/runtime/maintenance";
import { POST as postProjectWebhook } from "@/app/api/webhooks/[projectId]/route";
import { setTestDb } from "@/server/db/client";
import { RuntimeGitProvider } from "@/server/git/provider";
import { offlineSignedPolicy } from "@/server/git/offline-signed-policy";
import { WEBHOOK_EVENTS_VERSION } from "@/server/git/webhook-setup";
import { createProjectInAccount, projectRouter } from "@/server/trpc/routers/project";
import { taskActionsContext } from "../helpers/action-envelope";
import { githubWebhookPayload, signGithubWebhook } from "../helpers/fake-forge-webhooks";
import {
  transferStoppedMachine,
  releaseMachine,
} from "@/server/integrations/forge/machine-transfer";
import { runMigrations } from "../../scripts/db-migrate";
import {
  appRelations,
  projects,
  projectBranchRules,
  remoteBranchRules,
  accountIntegrations,
  users,
  members,
  integrationInbox,
} from "@/server/db/schema";
import { provisionTestAccountKeys, seedAccount, seedProjectGitToken } from "../helpers/secrets";
import { encryptAppSecret } from "@/server/app-secrets/aead";
import { resolveGitCredential } from "@/server/git/credentials";
import { LOOP_SEED_INVALIDATION_SQL } from "@/server/db/loop-seed-invalidation";
import { TEST_APP_SECRETS_KEYRING } from "../fixtures/app-secrets";
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { access, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, Pool } from "pg";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  describePostgres,
  createPostgresTestEnv,
  trackPostgresPoolClosure,
  runPostgresCleanup,
  postgresTestUrl,
  withDatabase,
  scratchDatabasePrefix,
} from "../helpers/postgres";

const MASTER = "12".repeat(32);
const appDns = vi.hoisted(() => vi.fn<() => Promise<{ address: string; family: number }[]>>());
vi.mock("node:dns/promises", async (original) => ({
  ...(await original<typeof import("node:dns/promises")>()),
  lookup: appDns,
}));
const MIGRATIONS = resolve("drizzle/migrations");

type SubprocessEnv = Record<string, string | undefined>;

function subprocess(command: string, args: string[], env: SubprocessEnv) {
  // Subprocesses can omit NODE_ENV despite Next augmenting ProcessEnv with a required field.
  const child = spawn(command, args, {
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    stderr += chunk.toString();
  });
  const done = new Promise<{ code: number | null; output: string; stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        resolve({ code, output, stdout, stderr });
      });
    },
  );
  return { child, done };
}

async function until(check: () => Promise<boolean>, timeout = 25_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(25);
  }
  throw new Error("Migration barrier did not reach the expected state");
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describePostgres("migration runner", () => {
  let admin: Client;
  let appPool: Pool;
  let cleanupDatabase: (() => Promise<void>) | undefined;
  let baseUrl: string;
  let client: Client;
  let database: string;
  let databaseUrl: string;
  let directory: string;
  let migrations: string[];

  const journal = async () =>
    (
      await client.query<{ hash: string; created_at: string; name: string }>(
        "SELECT hash, created_at, name FROM drizzle.__drizzle_migrations ORDER BY id",
      )
    ).rows;
  const journalTable = async () =>
    (
      await client.query<{ journal: string | null }>(
        "SELECT to_regclass('drizzle.__drizzle_migrations')::text AS journal",
      )
    ).rows[0]?.journal ?? null;
  const cli = (key: string | null = MASTER, extra: SubprocessEnv = {}, minimal = false) => {
    // PATH lets pnpm execute its tsx shim; no unrelated app configuration is inherited.
    const env: SubprocessEnv = minimal ? { PATH: process.env.PATH } : { ...process.env };
    delete env.LOCAL_KBS_MASTER_KEY;
    return subprocess("pnpm", ["db:migrate"], {
      ...env,
      DATABASE_URL: databaseUrl,
      APP_SECRETS_KEYRING: TEST_APP_SECRETS_KEYRING,
      ...(key === null ? {} : { LOCAL_KBS_MASTER_KEY: key }),
      ...extra,
    });
  };

  beforeAll(async () => {
    const base = postgresTestUrl();
    if (!base) throw new Error("PostgreSQL URL required");
    baseUrl = base;
    directory = await mkdtemp(join(tmpdir(), "unc-migrate-runner-test-"));
    migrations = (await readdir(MIGRATIONS, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    admin = new Client({ connectionString: base });
    await admin.connect();
  });

  beforeEach(async () => {
    database = `${scratchDatabasePrefix()}migrate_${String(process.pid)}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    databaseUrl = withDatabase(baseUrl, database);
    await admin.query(`CREATE DATABASE "${database}"`);
    client = new Client({ connectionString: databaseUrl, application_name: "unc-migrate" });
    await client.connect();
    appPool = new Pool({ connectionString: databaseUrl, application_name: "unc-migrate" });
    const close = trackPostgresPoolClosure(appPool);
    const observer = client;
    const name = database;
    cleanupDatabase = () =>
      runPostgresCleanup([
        close,
        () => observer.end(),
        async () => {
          await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        },
      ]);
  }, 60_000);

  async function teardown() {
    const cleanup = cleanupDatabase;
    cleanupDatabase = undefined;
    await cleanup?.();
  }

  afterEach(async () => {
    await teardown();
  }, 60_000);
  afterAll(async () => {
    await admin.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  }, 60_000);

  it("surfaces a terminated pool backend while closing the observer and dropping its database", async () => {
    const pooled = await appPool.connect();
    const poolPid = (await pooled.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]
      ?.pid;
    const observerPid = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
      .rows[0]?.pid;
    const terminated = new Promise<void>((resolve) =>
      pooled.once("error", () => {
        resolve();
      }),
    );
    expect(poolPid).toEqual(expect.any(Number));
    expect(observerPid).toEqual(expect.any(Number));
    pooled.release();
    await admin.query("SELECT pg_terminate_backend($1)", [poolPid]);
    await terminated;
    let observerEnded = false;
    client.once("end", () => {
      observerEnded = true;
    });
    const failure = await teardown().catch((error: Error) => error);
    const reported = z
      .object({ errors: z.array(z.object({ errors: z.array(z.object({ code: z.string() })) })) })
      .parse(failure);
    expect(reported.errors).toHaveLength(1);
    expect(reported.errors[0]?.errors.map((error) => error.code)).toContain("57P01");
    expect(observerEnded).toBe(true);
    expect(
      (await admin.query("SELECT datname FROM pg_database WHERE datname=$1", [database])).rows,
    ).toEqual([]);
    expect(
      (await admin.query("SELECT pid FROM pg_stat_activity WHERE pid=$1", [observerPid])).rows,
    ).toEqual([]);
  });

  it.each([null, "", " ", "x".repeat(64), "ab".repeat(31)])(
    "refuses key %j before creating the migration journal",
    async (key) => {
      const result = await cli(key).done;
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("LOCAL_KBS_MASTER_KEY");
      expect(await journalTable()).toBeNull();
    },
    120_000,
  );

  it.each(["fresh", "empty install", "converted"] as const)(
    "rehearses machine receipts twice: %s",
    async (prior) => {
      const db = drizzle({ client: appPool, relations: appRelations });
      if (prior === "empty install") await runMigrations({ databaseUrl });
      if (prior === "converted") {
        await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
        await client.query(
          "insert into webhook_deliveries(id,scope,installation_id,delivery_id,body_sha256,event,status,completed_at) values ('history','installation','52','done',repeat('a',64),'pull_request','done',now())",
        );
      }
      const migrate = () => runMigrations({ databaseUrl, afterGit: transferStoppedMachine });
      await migrate();
      const original = await checkUpgrade(db);
      const snapshot = async () =>
        (await client.query<{ key: string }>("select * from instance_settings order by key")).rows;
      const saved = await snapshot();
      expect(saved.some((r) => r.key === "git_upgrade_clearance")).toBe(prior === "converted");
      expect(saved).toEqual(
        expect.arrayContaining([expect.objectContaining({ key: "git_machine" })]),
      );
      await migrate();
      expect(await snapshot()).toEqual(saved);
      await expect(
        client.query("insert into instance_settings(key,value) values ('unknown','{}')"),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(db.transaction((tx) => releaseMachine(tx))).rejects.toThrow(
        "Independent release holds",
      );
      await db.transaction((tx) =>
        releaseMachine(tx, (_, input) => Promise.resolve(hashTaskStatePayload(input))),
      );
      await migrate();
      expect(await checkUpgrade(db)).toEqual(original);
      await client.query(
        "update instance_settings set value=jsonb_set(value,'{run}',to_jsonb(gen_random_uuid())) where key='git_machine'",
      );
      await expect(checkUpgrade(db)).rejects.toThrow("Inconsistent Git release");
      await client.query("delete from instance_settings where key='git_machine'");
      await expect(checkUpgrade(db)).rejects.toThrow();
    },
    120000,
  );

  it("uses deployment provenance for pre-project Git setup, onboarding and ordinary restart", async () => {
    expect(await cli().done).toMatchObject({ code: 0 });
    const db = drizzle({ client: appPool, relations: appRelations });
    const first = await checkUpgrade(db);
    expect(first.converted).toBe(false);
    const { id: accountId } = await seedAccount(db, { slug: "fresh" });
    await db.insert(accountIntegrations).values({
      id: "installation",
      accountId,
      provider: "github_app",
      displayName: "App",
      externalId: "52",
      config: {
        targetLogin: "team",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: "2025-01-01T00:00:00Z",
      },
      coverage: [],
    });
    expect(await checkUpgrade(db)).toEqual(first);
    expect(await cli().done).toMatchObject({ code: 0 });
    const joinedProject = () =>
      db
        .select({ project: projectRepoSelection() })
        .from(accountIntegrations)
        .leftJoin(projects, eq(projects.accountId, accountIntegrations.accountId))
        .where(eq(accountIntegrations.id, "installation"));
    expect(await joinedProject()).toEqual([{ project: null }]);
    const repoUrl = "https://github.com/team/repo";
    const gitToken = await sealTestSecret(
      db,
      accountId,
      "synthetic",
      gitTransportTokenBinding(repoUrl),
    );
    const validate = vi
      .spyOn(RuntimeGitProvider.prototype, "validateCredentials")
      .mockResolvedValue({
        repoId: "42",
        login: "owner",
        email: null,
      });
    await db.insert(users).values({ id: "owner", name: "Owner", email: "owner@example.test" });
    setTestDb(db);
    try {
      vi.stubEnv("UNC_E2E_REAL_GIT", "1");
      const project = await createProjectInAccount(db, accountId, {
        slug: "repo",
        gitProvider: "github",
        repoUrl,
        defaultBranch: "main",
        gitToken,
        createdBy: "owner",
        onboardingManagerTasks: false,
      });
      expect(project?.id).toBeTruthy();
      expect(await joinedProject()).toMatchObject([
        { project: { id: project?.id, gitUpgrade: null } },
      ]);
      expect(validate).toHaveBeenCalledWith("main");
      expect(
        (await client.query("select scope,scope_id from secrets where name='git_token'")).rows,
      ).toEqual([{ scope: "project", scope_id: project?.id }]);
    } finally {
      vi.unstubAllEnvs();
      validate.mockRestore();
      setTestDb(null);
    }
    expect(await checkUpgrade(db)).toEqual(first);
    expect(await cli().done).toMatchObject({ code: 0 });
    expect(await checkUpgrade(db)).toEqual(first);
  }, 120_000);

  it("distinguishes a legacy installation without any project from fresh setup", async () => {
    await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: accountId } = await seedAccount(db, { slug: "fresh" });
    await db.insert(accountIntegrations).values({
      id: "installation",
      accountId,
      provider: "github_app",
      displayName: "App",
      externalId: "52",
      config: {
        targetLogin: "team",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: "2025-01-01T00:00:00Z",
      },
      coverage: [],
    });
    await client.query(
      "insert into github_app_installation_reconciles(installation_id,generation) values ('52',1)",
    );
    await expect(checkUpgrade(db)).rejects.toThrow("Stop all writers");
    expect(await cli().done).toMatchObject({ code: 0 });
    const receipt = await checkUpgrade(db);
    expect(receipt).toMatchObject({
      converted: true,
      projects: [],
      observers: [{ id: "installation" }],
    });
    expect(receipt.work).toContainEqual({ kind: "installation reconcile", id: "52" });
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(maintenance, "upgradeRun").mockReturnValue(receipt.run);
    try {
      await verifyUpgradeConnections(db);
      await verifyUpgradeConnections(db);
      expect(info.mock.calls).toEqual([
        [
          "[git-upgrade]",
          `Release holds: unassigned work=${receipt.work.length}, observer duties (total)=1. Keep dependent operations disabled.`,
        ],
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  }, 120_000);

  it("atomically converts stopped PATs and renews only exact evidence after authenticated readiness", async () => {
    const prefix = join(directory, "legacy-pat");
    for (const name of migrations.slice(
      0,
      migrations.indexOf("20261217135057_project_git_remotes"),
    ))
      await cp(join(MIGRATIONS, name), join(prefix, name), { recursive: true });
    await runMigrations({ databaseUrl, migrationsFolder: prefix });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: accountId } = await seedAccount(db, { slug: "upgrade" });
    const projectId = "old";
    const repoUrl = "https://github.com/team/repo";
    const hook = encryptAppSecret(
      { table: "projects", column: "webhook_secret_ciphertext", rowId: projectId },
      "signed",
    );
    await client.query(
      `insert into projects(id,account_id,slug,git_provider,repo_url,default_branch,forge_repo_id,webhook_id,webhook_secret_ciphertext)
    values ($1,$2,'repo','github',$3,'main','42','123',$4)`,
      [projectId, accountId, repoUrl, hook],
    );
    await client.query(
      "insert into project_branch_rules(project_id,repo_url,git_provider,branch,requires_signed_commits,checked_at) values ($1,$2,'github','topic',true,'2025-01-01 00:00:00.123456Z')",
      [projectId, repoUrl],
    );
    await seedProjectGitToken(db, { accountId, projectId });
    const sealed = async () =>
      (
        await client.query<Record<string, string>>(
          "select id,updated_at::text,kid,ciphertext,bind_target from secrets",
        )
      ).rows;
    const before = await sealed();
    const wrong = await cli(MASTER, { APP_SECRETS_KEYRING: "wrong:" + "aa".repeat(32) }).done;
    expect(wrong.code).not.toBe(0);
    expect(wrong.output).not.toContain(hook);
    await expect(checkUpgrade(db)).rejects.toThrow("Stop all writers");
    expect((await client.query("select id from project_git_remotes")).rows).toEqual([]);
    expect(await cli().done).toMatchObject({ code: 0 });
    const receipt = await checkUpgrade(db);
    expect(receipt.converted).toBe(true);
    await runMigrations({ databaseUrl, afterGit: transferStoppedMachine });
    await runMigrations({ databaseUrl, afterGit: transferStoppedMachine });
    expect(await cli().done).toMatchObject({ code: 0 });
    expect(await checkUpgrade(db)).toEqual(receipt);
    const state = async () => (await db.select({ s: projects.gitUpgrade }).from(projects))[0]?.s;
    expect(await state()).toMatchObject({
      status: "pending",
      hook: true,
      signing: [{ requires_signed_commits: true, checked_at: "2025-01-01T00:00:00.123456+00:00" }],
    });
    setTestDb(db);
    const ready = vi.spyOn(connection, "readyRuntimeSessions").mockReturnValue([]);
    vi.stubGlobal("__gitUpgradeRun", undefined);
    vi.stubEnv("UNC_OBSERVER_RUN", undefined);
    maintenance.installUpgradeHold(receipt.run);
    const probe = vi
      .spyOn(RuntimeGitProvider.prototype, "verifyGitPatRepository")
      .mockResolvedValue({
        gitProvider: "github",
        repoId: "42",
        repoUrl,
        owner: { login: "owner", userId: "1", email: null },
        expiresAt: null,
        membershipExpiresAt: null,
      });
    try {
      const payload = githubWebhookPayload("pull_request", {
        repoId: 42,
        fullName: "team/repo",
        action: "opened",
      });
      const late = await postProjectWebhook(
        signGithubWebhook({
          event: "pull_request",
          projectId,
          payload,
          secret: "signed",
        }).request(),
        { params: Promise.resolve({ projectId }) },
      );
      expect(late.status).toBe(503);
      await verifyUpgradeConnections(db);
      expect(probe).not.toHaveBeenCalled();
      ready.mockReturnValue([
        { runtimeId: "runtime", connectionId: "session", activeConnectionSeq: 1 },
      ]);
      await verifyUpgradeConnections(db);
      expect(probe).toHaveBeenCalledWith("42", true);
      expect(await state()).toMatchObject({
        status: "verified",
        signing: [{ requires_signed_commits: true }],
        hook: true,
        observers: [expect.any(String)],
      });
      expect(await db.transaction((tx) => taskRepositoryMode(tx, projectId))).toBe("history");
      const dispatch = vi.fn();
      for (const op of [
        { type: "listCiJobArtifacts", id: "1", expectedRepositoryId: "42" },
        {
          type: "createPullRequest",
          headBranch: "topic",
          baseBranch: "main",
          title: "test",
          expectedRepositoryId: "42",
        },
      ] as const) {
        expect(() => {
          maintenance.scopedProviderSend(
            {
              kind: "upgrade",
              accountId,
              projectId,
              runId: receipt.run,
              attempt: randomUUID(),
              repoUrl,
              forgeRepoId: "42",
              source: "project_pat",
            },
            { accountId, provider: "github", repoUrl },
            op,
            undefined,
            dispatch,
          );
        }).toThrow("Maintenance scope changed");
      }
      expect(dispatch).not.toHaveBeenCalled();
      expect(() => {
        maintenance.requireMaintenanceSend(
          { type: "GetGitPushStatus", agentId: "agent", pushId: randomUUID() },
          true,
        );
      }).toThrow("Ordinary dispatch held");
      const original = await state();
      expect(await sealed()).toEqual(before);
      const grants = async () =>
        (
          await client.query<{ project_id: string }>(
            "select project_id from account_integration_projects",
          )
        ).rows;
      expect(await grants()).toEqual([{ project_id: "old" }]);
      await verifyUpgradeConnections(db);
      expect(probe).toHaveBeenCalledTimes(1);
      await client.query("update projects set git_upgrade=jsonb_set(git_upgrade,'{until}','1')");
      await verifyUpgradeConnections(db);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(await state()).toMatchObject({ status: "verified", moved: original?.moved });
      expect(await grants()).toEqual([{ project_id: "old" }]);
      expect(await sealed()).toEqual(before);
      await expect(db.transaction((tx) => releaseMachine(tx))).rejects.toThrow(
        "Independent release holds",
      );
      await expect(
        db.transaction(async (tx) => {
          await releaseMachine(tx, (_, input) => {
            expect(input.holds[0]?.git_upgrade).toMatchObject({ status: "verified", hook: true });
            return Promise.resolve(hashTaskStatePayload(input));
          });
          expect(await checkUpgrade(tx)).toEqual(receipt);
          expect((await tx.select().from(projects))[0]?.gitUpgrade).toBeNull();
          throw Error("rollback isolated clearance");
        }),
      ).rejects.toThrow("rollback isolated clearance");
      await client.query("delete from account_integration_projects");
      await verifyUpgradeConnections(db);
      expect((await state())?.status).toBe("changed");
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      setTestDb(null);
    }
  }, 120_000);

  async function mounted(db: AppDb) {
    const stop = startUpgradeVerification(db);
    try {
      await stop.initial;
    } finally {
      stop();
    }
  }
  async function participant(db: AppDb, other = true, after?: () => void) {
    return db.transaction(async (tx) => {
      const baseline = await checkUpgrade(tx);
      const holds = (await tx.select().from(projects).orderBy(projects.id)).flatMap((p) =>
        p.gitUpgrade ? [{ id: p.id, git_upgrade: p.gitUpgrade }] : [],
      );
      const input = { baseline, holds, machine: { work: [] }, outstanding: [] };
      const proof = await verifyUpgradeClearance(tx, input);
      if (!proof || !other) return null;
      const digest = hashTaskStatePayload(input);
      after?.();
      return (await clearanceCurrent(tx, proof.until)) ? { digest, until: proof.until } : null;
    });
  }
  function boot(run: string) {
    vi.stubEnv("UNC_OBSERVER_RUN", undefined);
    vi.stubGlobal("__gitUpgradeRun", undefined);
    maintenance.installUpgradeHold(run);
    return vi
      .spyOn(connection, "readyRuntimeSessions")
      .mockReturnValue([{ runtimeId: "runtime", connectionId: "session", activeConnectionSeq: 1 }]);
  }
  function resetBoot() {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setTestDb(null);
  }

  async function originalPat() {
    await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: accountId } = await seedAccount(db, { slug: "original" });
    const repoUrl = "https://github.com/team/original";
    const projectId = "original";
    await db.insert(projects).values({
      id: projectId,
      slug: projectId,
      accountId,
      repoUrl,
      gitProvider: "github",
      forgeRepoId: "42",
      defaultBranch: "main",
    });
    await seedProjectGitToken(db, { accountId, projectId });
    await runMigrations({ databaseUrl });
    const baseline = await checkUpgrade(db);
    const start = await db.transaction(observerClock);
    let at = start;
    boot(baseline.run);
    vi.spyOn(clock, "observerClock").mockImplementation(() => Promise.resolve(at));
    const match = {
      gitProvider: "github" as const,
      repoId: "42",
      repoUrl,
      owner: { login: "owner", userId: "1", email: null },
      expiresAt: null,
      membershipExpiresAt: null,
    };
    const probe = vi
      .spyOn(RuntimeGitProvider.prototype, "verifyGitPatRepository")
      .mockResolvedValue(match);
    const pool = new Pool({ connectionString: databaseUrl });
    const replica = drizzle({ client: pool, relations: appRelations });
    return {
      db,
      replica,
      probe,
      match,
      start,
      advance: (elapsed: number) => {
        at = start + elapsed;
      },
      state: async () => (await replica.select({ s: projects.gitUpgrade }).from(projects))[0]?.s,
      journal: () => replica.transaction((tx) => checkpoint(tx, baseline)),
      custody: async () =>
        (await client.query<{ scope: string }>("select scope from secrets")).rows,
      close: async () => {
        resetBoot();
        await pool.end();
      },
    };
  }

  it.each([
    "conflict",
    "locked conflict",
    "locked denial",
    "locked match",
    "expired match",
    "settlement rollback",
  ])(
    "settles the saved PAT on restart: %s",
    async (mode) => {
      const { db, replica, probe, match, start, advance, state, journal, custody, close } =
        await originalPat();
      const conflict = mode.includes("conflict");
      const denial = mode === "locked denial";
      const rollback = mode === "settlement rollback";
      const locked = mode !== "conflict" && !rollback;
      const terminal = conflict || denial;
      const status = conflict ? "conflict" : denial ? "denied" : "verified";
      try {
        if (rollback) {
          const credit = capacity.creditConnection;
          vi.spyOn(capacity, "creditConnection").mockImplementationOnce(async (...args) => {
            await credit(...args);
            throw new Error("interrupt PAT settlement");
          });
        }
        probe.mockImplementationOnce(async () => {
          if (locked) {
            await client.query("begin");
            await client.query("select id from projects where id='original' for update");
          }
          if (conflict) return { denied: "repository_identity_mismatch" as const };
          if (denial) return { denied: "credential_rejected" as const };
          return match;
        });
        try {
          await mounted(db);
          if (locked || rollback) {
            expect((await journal()).owners[0]?.connection?.reply?.status).toBe(status);
            expect((await state())?.status).toBe("checking");
          }
        } finally {
          if (locked) await client.query("rollback");
        }
        expect(await custody()).toEqual([{ scope: "project" }]);
        expect(await participant(replica)).toBeNull();
        advance(terminal || mode === "expired match" ? 181000 : 10000);
        await mounted(replica);
        expect(probe).toHaveBeenCalledTimes(1);
        if (mode === "expired match") {
          expect(await custody()).toEqual([{ scope: "project" }]);
          expect(await participant(replica)).toBeNull();
        }
        await mounted(db);
        expect((await state())?.status).toBe(status);
        expect(probe).toHaveBeenCalledTimes(mode === "expired match" ? 2 : 1);
        if (terminal) {
          expect(await custody()).toEqual([{ scope: "project" }]);
          expect((await client.query("select * from account_integration_projects")).rows).toEqual(
            [],
          );
          expect(await participant(db)).toBeNull();
        } else {
          expect(await custody()).toEqual([{ scope: "account" }]);
          expect((await participant(db))?.until).toBe(
            start + (mode === "expired match" ? 181000 : 0) + 120000,
          );
        }
      } finally {
        await close();
      }
    },
    120000,
  );

  it.each(["pending ACK", "journal rollback", "writer disconnected", "total isolation"])(
    "fences saved PAT takeover across %s",
    async (mode) => {
      const { db, replica, probe, advance, state, journal, custody, close } = await originalPat();
      const isolated = mode === "total isolation";
      const paused = Promise.withResolvers<boolean>();
      const resume = Promise.withResolvers<boolean>();
      let first = true;
      const pause = async () => {
        paused.resolve(true);
        await resume.promise;
      };
      probe.mockImplementationOnce(async () => {
        if (mode === "pending ACK") await pause();
        return { denied: "repository_identity_mismatch" };
      });
      const save = capacity.saveCheckpoint;
      vi.spyOn(capacity, "saveCheckpoint").mockImplementation(async (tx, c) => {
        await save(tx, c);
        if (
          !first ||
          mode === "pending ACK" ||
          c.owners[0]?.connection?.reply?.status !== "conflict"
        )
          return;
        first = false;
        const serialize = capacity.serializeUpgrade;
        vi.spyOn(capacity, "serializeUpgrade").mockImplementationOnce(async (tx) => {
          await pause();
          return serialize(tx);
        });
        if (mode !== "journal rollback") {
          await tx.execute(sql`select pg_terminate_backend(pg_backend_pid())`);
        }
        throw new Error("rollback decoded mismatch");
      });
      const original = mounted(db);
      try {
        await Promise.race([
          paused.promise,
          original.then(() => {
            throw new Error("missing retry barrier");
          }),
        ]);
        const pending = (await journal()).owners[0]?.connection;
        expect(pending?.attempt).toBeTruthy();
        expect(pending?.reply).toBeUndefined();
        if (isolated) {
          const killed = await client.query<{ killed: boolean }>(
            "select pg_terminate_backend(pid,5000) killed from pg_stat_activity where datname=current_database() and application_name=$1",
            ["unc-git-read-" + String(pending?.attempt)],
          );
          expect(killed.rows).toEqual([{ killed: true }]);
        }
        advance(150000);
        await mounted(replica);
        expect(probe).toHaveBeenCalledTimes(1);
        expect(await participant(replica)).toBeNull();
        advance(181000);
        if (isolated) probe.mockResolvedValueOnce({ denied: "transient" });
        await mounted(replica);
        expect(await custody()).toEqual([{ scope: "project" }]);
        expect(await participant(replica)).toBeNull();
        if (isolated) {
          expect((await journal()).owners[0]?.lost).toBe(true);
          await mounted(replica);
          expect(await custody()).toEqual([{ scope: "account" }]);
          expect((await state())?.status).toBe("verified");
          expect((await journal()).owners[0]?.lost).toBeUndefined();
        }
        resume.resolve(true);
        await original;
        await mounted(replica);
        expect((await state())?.status).toBe("conflict");
        expect(await participant(replica)).toBeNull();
        expect(probe).toHaveBeenCalledTimes(isolated ? 3 : 1);
      } finally {
        resume.resolve(true);
        await original;
        await close();
      }
      if (mode === "writer disconnected" || isolated) {
        await expect(teardown()).rejects.toMatchObject({
          errors: [{ errors: [{ message: "Connection terminated unexpectedly" }] }],
        });
      }
    },
    120000,
  );

  async function patInventories(count: number) {
    await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: accountId } = await seedAccount(db, { slug: "pat-batches" });
    for (let i = 1; i <= count; i++) {
      const pat = unverifiedPat(accountId);
      const config = { ...pat.config, provider: "github" as const, origin: "https://github.com" };
      await db.insert(accountIntegrations).values({ ...pat, config, displayName: "PAT " + i });
      const slot = {
        accountId,
        scope: "account" as const,
        scopeId: pat.id,
        name: SECRET_NAMES.gitPatToken,
      };
      await putSealedSecret(db, {
        ...slot,
        ...(await sealTestSecret(db, accountId, "github-token-" + i)),
      });
      const stored = await getEnvelopeWithIdentity(db, slot, { exactTimestamp: true });
      if (!stored) throw new Error("Missing PAT");
      const coverage = Array.from({ length: 4 }, (_, n) => {
        const forgeRepoId = String(10 * i + n);
        const { repoUrl, repoUrlKey } = repositoryCoordinates(
          "https://github.com/o/r" + forgeRepoId,
        );
        return { repoUrl, repoUrlKey, forgeRepoId, verifiedAt: new Date().toISOString() };
      });
      await db
        .update(accountIntegrations)
        .set({
          config: {
            ...config,
            verifiedSecret: { id: stored.secretId, updatedAt: stored.secretUpdatedAt },
          },
          coverage,
        })
        .where(eq(accountIntegrations.id, pat.id));
    }
    await runMigrations({ databaseUrl });
    const baseline = await checkUpgrade(db);
    boot(baseline.run);
    return { db, baseline };
  }

  it("retains a PAT path contradiction without a project through a matching retry", async () => {
    const { db, baseline } = await patInventories(1);
    const probe = vi
      .spyOn(RuntimeGitProvider.prototype, "verifyGitPatRepository")
      .mockImplementation(function (this: RuntimeGitProvider, id) {
        return Promise.resolve({
          gitProvider: this.repository.provider,
          repoId: id ?? "",
          repoUrl: this.repository.repoUrl,
          owner: { login: "private-owner", userId: "1", email: null },
          expiresAt: null,
          membershipExpiresAt: null,
        });
      })
      .mockImplementationOnce(function (this: RuntimeGitProvider) {
        return Promise.resolve({
          denied: "repository_identity_mismatch" as const,
          repositoryObservation: {
            gitProvider: this.repository.provider,
            repoId: "71",
            repoUrl: this.repository.repoUrl,
          },
        });
      });
    try {
      expect(baseline.projects).toEqual([]);
      await mounted(db);
      expect(await participant(db)).toBeNull();
      const read = () => db.transaction((tx) => checkpoint(tx, baseline));
      const conflicts = (await read()).scans[0]?.conflicts;
      expect(conflicts).toEqual([expect.stringMatching(/^pat:/)]);
      await runMigrations({ databaseUrl });
      await mounted(db);
      expect(probe).toHaveBeenCalledTimes(4);
      expect((await read()).scans[0]?.conflicts).toEqual(conflicts);
      expect(await participant(db)).toBeNull();
    } finally {
      resetBoot();
    }
  }, 120000);

  it.each([1, 2])(
    "shares four runtime reads across concurrent account PAT inventories on %i driver(s)",
    async (drivers) => {
      const { db, baseline } = await patInventories(4);
      const pool = new Pool({ connectionString: databaseUrl });
      const replica = drizzle({ client: pool, relations: appRelations });
      if (drivers === 2) {
        // Each replica owns alternating observer reservations.
        const scan = observers.scanObserver;
        vi.spyOn(observers, "scanObserver").mockImplementation((owner, id, renew) => {
          const index = baseline.observers.findIndex((o) => o.id === id);
          return (index % 2 === 0) === (owner === db) ? scan(owner, id, renew) : Promise.resolve();
        });
      }
      const start = await db.transaction(observerClock);
      let at = start;
      vi.spyOn(clock, "observerClock").mockImplementation(() => Promise.resolve(at));
      // Let all four inventories request their first batch together.
      const ready = Promise.withResolvers<boolean>();
      let jobs = 0;
      const verify = patVerification.verifyPatRepositories;
      vi.spyOn(patVerification, "verifyPatRepositories").mockImplementation(async (...args) => {
        if (++jobs === 4) ready.resolve(true);
        await ready.promise;
        return verify(...args);
      });
      let active = 0;
      let peak = 0;
      const full = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      let wave = Promise.withResolvers<boolean>();
      const probe = vi
        .spyOn(RuntimeGitProvider.prototype, "verifyGitPatRepository")
        .mockImplementation(async function (this: RuntimeGitProvider, id) {
          peak = Math.max(peak, ++active);
          const wait = wave.promise;
          if (active % 4 === 0) {
            full.resolve(true);
            await release.promise;
            at += 17000;
            wave.resolve(true);
            wave = Promise.withResolvers<boolean>();
          }
          await wait;
          active--;
          return {
            repoId: id ?? "",
            repoUrl: this.repository.repoUrl,
            gitProvider: this.repository.provider,
            owner: { login: "private-owner", userId: "1", email: null },
            expiresAt: null,
            membershipExpiresAt: null,
          };
        });
      try {
        const startup = Promise.all([mounted(db), drivers === 2 ? mounted(replica) : null]);
        await full.promise;
        const inFlight = await replica.transaction((tx) => checkpoint(tx, baseline));
        release.resolve(true);
        await startup;
        expect(inFlight.reads).toHaveLength(4);
        expect(inFlight.pending).toHaveLength(4);
        expect((await replica.transaction((tx) => checkpoint(tx, baseline))).reads).toEqual([]);
        expect(probe).toHaveBeenCalledTimes(16);
        expect(peak).toBe(4);
        expect(at - start).toBe(68000);
        expect((await participant(db))?.until).toBe(start + 120000);
      } finally {
        release.resolve(true);
        await pool.end();
        resetBoot();
      }
    },
    120000,
  );

  it.each(["pat", "shared bot"])(
    "overlaps 13 colliding %s reads and 25 signing probes through the startup renewal point",
    async (mode) => {
      await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
      const db = drizzle({ client: appPool, relations: appRelations });
      const { id: accountId } = await seedAccount(db, { slug: "window" });
      const ids = Array.from({ length: 13 }, (_, n) =>
        String(100 + 11 * (n % 9) + 4 * Math.floor(n / 9)),
      );
      const host = "forge.example";
      const native = mode === "shared bot";
      for (const id of ids) {
        const repoUrl = "https://" + (native ? host : "github.com") + "/o/r" + id;
        await db.insert(projects).values({
          id,
          accountId,
          slug: "p" + id,
          gitProvider: native ? "gitlab" : "github",
          repoUrl,
          forgeRepoId: id,
          defaultBranch: "main",
        });
        if (!native || id === "100") await seedProjectGitToken(db, { accountId, projectId: id });
      }
      await db.insert(projects).values({ id: "policy", accountId, slug: "policy" });
      const route = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId,
          projectId: "policy",
          gitProvider: "gitlab",
          repoUrl: "http://forge.example/o/policy",
          origin: "http://forge.example",
          state: "attached",
          forgeRepoId: "900",
          defaultBranch: "main",
        }),
      );
      await db.insert(remoteBranchRules).values(
        Array.from({ length: 25 }, (_, i) => ({
          projectId: "policy",
          remoteId: route.id,
          branch: "feature/" + String(i),
          forgeRepoId: "900",
          checkedAt: new Date(1),
          requiresSignedCommits: true,
        })),
      );
      const memberships = [
        { kind: "group" as const, path: "o", accessLevel: 40, membershipExpiresAt: null },
      ];
      await seedGitlabBot(db, {
        host,
        accountId,
        memberships,
        grants: native ? [...ids, "policy"] : ["policy"],
      });
      await runMigrations({ databaseUrl });
      const baseline = await checkUpgrade(db);
      const ready = boot(baseline.run);
      let at = await db.transaction(observerClock);
      const start = at;
      vi.spyOn(clock, "observerClock").mockImplementation(() => Promise.resolve(at));
      const wave = (count: number) => {
        let left = count;
        let waiting: (() => void)[] = [];
        return () =>
          new Promise<void>((resolve) => {
            waiting.push(resolve);
            if (waiting.length === Math.min(4, left)) {
              left -= waiting.length;
              at += 10000;
              for (const wake of waiting) wake();
              waiting = [];
            }
          });
      };
      let connect = wave(13);
      let sign = wave(25);
      const probe = vi
        .spyOn(RuntimeGitProvider.prototype, "verifyGitPatRepository")
        .mockImplementation(async function (this: RuntimeGitProvider, id) {
          await connect();
          return {
            repoId: id ?? "",
            repoUrl: this.repository.repoUrl,
            gitProvider: this.repository.provider,
            owner: { login: "owner", userId: native ? "901" : "1", email: null },
            expiresAt: null,
            membershipExpiresAt: null,
          };
        });
      vi.spyOn(RuntimeGitProvider.prototype, "gitlabBotIdentity").mockResolvedValue({
        bot: true,
        userId: "901",
        username: "bot",
        tokenExpiresAt: null,
      });
      const coverage = vi
        .spyOn(RuntimeGitProvider.prototype, "gitlabBotCoverageResult")
        .mockResolvedValue({
          memberships,
          paginationComplete: true,
          writeEvidence: { canPush: true, tokenExpiresAt: null },
          repositoryObservations: ["900", ...(native ? ids : [])].map((repoId) => ({
            repoId,
            gitProvider: "gitlab" as const,
            repoUrl: "https://forge.example/o/" + (repoId === "900" ? "policy" : "r" + repoId),
          })),
        });
      let required: boolean | null = false;
      const rules = vi
        .spyOn(RuntimeGitProvider.prototype, "branchRules")
        .mockImplementation(async function (this: RuntimeGitProvider) {
          expect(this.repository.repoUrl).toBe("https://forge.example/o/policy");
          await sign();
          return { requiresSignedCommits: required };
        });
      try {
        ready.mockReturnValue([]);
        await mounted(db);
        expect(probe).not.toHaveBeenCalled();
        expect(await participant(db)).toBeNull();
        ready.mockReturnValue([
          { runtimeId: "runtime", connectionId: "reconnected", activeConnectionSeq: 2 },
        ]);
        await mounted(db);
        expect(probe).toHaveBeenCalledTimes(13);
        expect(coverage).toHaveBeenCalledTimes(1);
        expect(rules).toHaveBeenCalledTimes(25);
        expect(at - start).toBe(110000);
        const proof = await participant(db);
        expect(proof?.until).toBe(start + 120000);
        expect(await participant(db, false)).toBeNull();
        expect(
          maintenance.maintenanceHttp("POST", "/api/trpc/reconcileObserver", "127.0.0.1"),
        ).toBe(false);
        expect(maintenance.maintenanceMode()).toBe("activation");
        expect(
          (
            await client.query(
              "select count(*)::int n from remote_branch_rules where requires_signed_commits=false",
            )
          ).rows,
        ).toEqual([{ n: 25 }]);
        await client.query(
          "update remote_branch_rules set requires_signed_commits=true where branch='feature/0'",
        );
        expect(await participant(db)).toBeNull();
        await client.query(
          "update remote_branch_rules set requires_signed_commits=false where branch='feature/0'",
        );
        await runMigrations({ databaseUrl });
        expect(await participant(db)).toEqual(proof);
        expect(
          await participant(db, true, () => {
            at = start + 120000;
          }),
        ).toBeNull();
        expect(await participant(db)).toBeNull();
        required = true;
        connect = wave(13);
        sign = wave(25);
        await mounted(db);
        expect(rules).toHaveBeenCalledTimes(50);
        expect((await participant(db))?.until).toBe(start + 240000);
        expect(
          (
            await client.query(
              "select count(*)::int n from remote_branch_rules where requires_signed_commits",
            )
          ).rows,
        ).toEqual([{ n: 25 }]);
        if (native) {
          at = start + 240000;
          connect = wave(13);
          sign = wave(25);
          required = null;
          coverage.mockResolvedValueOnce({
            memberships: [],
            paginationComplete: true,
            writeEvidence: { canPush: true, tokenExpiresAt: null },
            repositoryObservations: [],
          });
          await mounted(db);
          expect(rules).toHaveBeenCalledTimes(50);
          expect(await participant(db)).toBeNull();
          await mounted(db);
          expect(rules).toHaveBeenCalledTimes(75);
          expect(await participant(db)).toBeNull();
          expect(
            (
              await client.query(
                "select count(*)::int n from remote_branch_rules where requires_signed_commits",
              )
            ).rows,
          ).toEqual([{ n: 25 }]);
          expect(
            (await client.query("select scope from secrets where scope='project'")).rows,
          ).toEqual([{ scope: "project" }]);
        } else {
          await client.query("delete from account_integration_projects where project_id='100'");
          expect(await participant(db)).toBeNull();
        }
      } finally {
        resetBoot();
      }
    },
    120000,
  );

  it.each([
    "conflict first",
    "conflict last",
    "lost",
    "stale success",
    "accounted refusal",
    "group grant",
  ])(
    "accounts for attached routes across replacement: %s",
    async (order) => {
      await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
      const db = drizzle({ client: appPool, relations: appRelations });
      const { id: accountId } = await seedAccount(db, { slug: "replacement" });
      const repoUrl = "https://gitlab.example/o/repo";
      await db.insert(projects).values({ id: "ungranted", accountId, slug: "ungranted" });
      const route = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId,
          projectId: "ungranted",
          gitProvider: "gitlab",
          repoUrl,
          origin: "https://gitlab.example",
          state: "attached",
          forgeRepoId: "42",
          defaultBranch: "main",
        }),
      );
      const granted = order === "group grant";
      const memberships = granted
        ? [{ kind: "group" as const, path: "o", accessLevel: 40, membershipExpiresAt: null }]
        : [];
      await seedGitlabBot(db, { accountId, memberships, grants: granted ? ["ungranted"] : [] });
      await runMigrations({ databaseUrl });
      const baseline = await checkUpgrade(db);
      boot(baseline.run);
      let at = await db.transaction(observerClock);
      vi.spyOn(clock, "observerClock").mockImplementation(() => Promise.resolve(at));
      vi.spyOn(RuntimeGitProvider.prototype, "gitlabBotIdentity").mockResolvedValue({
        bot: true,
        userId: "901",
        username: "bot",
        tokenExpiresAt: null,
      });
      const list = (id?: string) => ({
        memberships,
        paginationComplete: true as const,
        writeEvidence: { canPush: true, tokenExpiresAt: null },
        repositoryObservations: id ? [{ repoId: id, repoUrl, gitProvider: "gitlab" as const }] : [],
      });
      const read = vi
        .spyOn(RuntimeGitProvider.prototype, "gitlabBotCoverageResult")
        .mockResolvedValue(list());
      const journal = () => db.transaction((tx) => checkpoint(tx, baseline));
      try {
        await mounted(db);
        if (granted) {
          expect((await journal()).scans[0]?.proof).toBeNull();
          expect(await participant(db)).toBeNull();
          read.mockResolvedValueOnce(list("42"));
          await mounted(db);
          expect((await journal()).scans[0]?.proof?.seen).toEqual([route.id]);
          expect(await participant(db)).not.toBeNull();
          return;
        }
        expect(await participant(db)).not.toBeNull();
        at += 120000;
        const sent = Promise.withResolvers<boolean>();
        const original =
          Promise.withResolvers<
            Awaited<ReturnType<RuntimeGitProvider["gitlabBotCoverageResult"]>>
          >();
        read.mockImplementationOnce(() => {
          sent.resolve(true);
          return original.promise;
        });
        const old = mounted(db);
        await sent.promise;
        at += 121000;
        if (order === "accounted refusal") {
          await mounted(db);
          expect(await participant(db)).toBeNull();
          expect((await journal()).scans[0]?.unknown).toEqual([]);
          original.resolve({
            denied: "transient",
            observationsAccounted: true,
            repositoryObservations: [],
          });
          await old;
          expect(await participant(db)).not.toBeNull();
          at += 120000;
          await mounted(db);
          expect(await participant(db)).not.toBeNull();
          return;
        }
        if (order === "conflict first") {
          const started = Promise.withResolvers<boolean>();
          const retry = Promise.withResolvers<ReturnType<typeof list>>();
          read.mockImplementationOnce(() => {
            started.resolve(true);
            return retry.promise;
          });
          const second = mounted(db);
          await started.promise;
          original.resolve({
            denied: "transient",
            observationsAccounted: true,
            repositoryObservations: list("71").repositoryObservations,
          });
          await old;
          retry.resolve(list("42"));
          await second;
        } else {
          read.mockResolvedValueOnce(list(order === "stale success" ? "71" : "42"));
          await mounted(db);
          if (order !== "stale success") expect((await journal()).signing?.complete).toBe(at);
          expect(await participant(db)).toBeNull();
          if (order === "lost") original.reject(new Error("lost"));
          else original.resolve(list(order === "stale success" ? "42" : "71"));
          await old;
        }
        await runMigrations({ databaseUrl });
        expect(await participant(db)).toBeNull();
        await mounted(db);
        expect(await participant(db)).toBeNull();
        const [scan] = (await journal()).scans;
        if (order === "lost") {
          expect(scan?.unknown).toEqual([route.id]);
          read.mockResolvedValueOnce(list("42"));
          await mounted(db);
          expect(await participant(db)).not.toBeNull();
        } else {
          expect(scan?.conflicts).toEqual([route.id]);
          read.mockResolvedValueOnce(list("42"));
          await mounted(db);
          expect(await participant(db)).toBeNull();
        }
      } finally {
        resetBoot();
      }
    },
    120000,
  );

  it.each([
    "queued",
    "interrupted",
    "expired",
    "superseded",
    "lost",
    "restart lookup",
    "restart mint",
    "restart inventory",
    "empty settlement",
  ])(
    "accounts for an ungranted App route at transport dispatch: %s",
    async (mode) => {
      await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
      const db = drizzle({ client: appPool, relations: appRelations });
      stubFakeGithubAppEnv(vi.stubEnv);
      const { id: accountId } = await seedAccount(db, { slug: "dispatch" });
      const projectId = "sibling";
      await db.insert(projects).values({ id: projectId, slug: projectId, accountId });
      const route = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId,
          projectId,
          gitProvider: "github",
          repoUrl: "https://github.com/team/repo",
          origin: "https://github.com",
          state: "attached",
          forgeRepoId: "42",
          defaultBranch: "main",
        }),
      );
      await db.insert(accountIntegrations).values({
        id: "zz-app",
        provider: "github_app",
        displayName: "App",
        accountId,
        externalId: "73",
        accessMode: "selected_projects",
        coverage: [],
        config: {
          targetLogin: "acme",
          targetType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          boundByUserId: null,
          coverageSyncedAt: new Date(1).toISOString(),
        },
      });
      if (mode === "queued") {
        for (let i = 1; i <= 4; i++)
          await seedGitlabBot(db, { accountId, botUserId: String(i), grants: [], memberships: [] });
      }
      await runMigrations({ databaseUrl });
      const baseline = await checkUpgrade(db);
      boot(baseline.run);
      let at = await db.transaction(observerClock);
      vi.spyOn(clock, "observerClock").mockImplementation(() => Promise.resolve(at));
      const fake = createFakeGithubApp();
      fake.install(73, { selection: "selected" });
      const journal = () => db.transaction((tx) => checkpoint(tx, baseline));
      let interrupted: capacity.Clearance | undefined;
      fake.setIntercept(async ({ path }) => {
        if (
          !interrupted &&
          ((mode === "restart lookup" && path === "/app/installations/73") ||
            (mode === "restart mint" && path === "/app/installations/73/access_tokens"))
        ) {
          interrupted = await journal();
          return new Response(null, { status: 403 });
        }
        return path === "/app/installations/73"
          ? Response.json({
              id: 73,
              account: { login: "acme", type: "Organization" },
              repository_selection: "selected",
              suspended_at: null,
              permissions: { metadata: "read" },
            })
          : undefined;
      });
      vi.spyOn(minters, "getForgeTokenMinter").mockReturnValue(fake.minter);
      const mock = new MockAgent();
      mock.disableNetConnect();
      const api = mock.get<MockPool>("https://api.github.com");
      const request = { path: "/installation/repositories?per_page=100", method: "GET" };
      if (mode === "restart inventory")
        api.intercept(request).reply(async () => {
          interrupted = await journal();
          return { statusCode: 403, data: {} };
        });
      if (mode === "empty settlement")
        api.intercept(request).reply(async () => {
          await client.query("begin");
          await client.query("lock table project_git_remotes in share update exclusive mode");
          return { statusCode: 200, data: { repositories: [], total_count: 0 } };
        });
      if (mode === "lost") api.intercept(request).replyWithError(new Error("lost reply"));
      api.intercept(request).reply(200, { repositories: [], total_count: 0 });
      api
        .intercept(request)
        .reply(200, { repositories: [{ id: 42, full_name: "team/repo" }], total_count: 1 });
      const dispatch = vi
        .spyOn(Agent.prototype, "dispatch")
        .mockImplementation((options, handler) => api.dispatch(options, handler));
      const answers = [{ address: "8.8.8.8", family: 4 }];
      appDns.mockReset().mockResolvedValue(answers);
      const release = Promise.withResolvers<boolean>();
      try {
        if (mode === "queued") {
          const replica = drizzle({ client: appPool, relations: appRelations });
          const scan = observers.scanObserver;
          const split = vi
            .spyOn(observers, "scanObserver")
            .mockImplementation((owner, id, renew) =>
              (id === "zz-app") === (owner === replica)
                ? scan(owner, id, renew)
                : Promise.resolve(),
            );
          const full = Promise.withResolvers<boolean>();
          let bots = 0;
          const identity = vi.spyOn(RuntimeGitProvider.prototype, "gitlabBotIdentity");
          // Each bot host identifies the principal for its own reservation.
          identity.mockImplementation(() => {
            const scope = maintenance.maintenanceRead();
            if (scope?.kind !== "observer") throw new Error("Missing observer");
            return Promise.resolve({
              bot: true,
              userId: scope.integrationId.split("-")[1] ?? "",
              username: "bot",
              tokenExpiresAt: null,
            });
          });
          vi.spyOn(RuntimeGitProvider.prototype, "gitlabBotCoverageResult").mockImplementation(
            async () => {
              if (++bots === 4) full.resolve(true);
              await release.promise;
              return {
                memberships: [],
                paginationComplete: true,
                writeEvidence: { canPush: true, tokenExpiresAt: null },
                repositoryObservations: [],
              };
            },
          );
          const first = mounted(db);
          await full.promise;
          let waits = 0;
          vi.mocked(clock.observerClock).mockImplementation(async (tx) => {
            const c = await checkpoint(tx, baseline);
            const queued = c.pending.find((p) => p.id === "zz-app" && !p.admitted);
            if (queued && c.reads.length === 4 && ++waits === 2) at = queued.until;
            return at;
          });
          await mounted(replica);
          vi.mocked(clock.observerClock).mockImplementation(() => Promise.resolve(at));
          release.resolve(true);
          await first;
          expect(waits).toBe(2);
          expect((await journal()).pending).toEqual([]);
          expect(fake.requests).toHaveLength(0);
          split.mockRestore();
          at += 155000;
        } else if (mode === "empty settlement") {
          try {
            await mounted(db);
            expect(dispatch).toHaveBeenCalledOnce();
            const held = await journal();
            expect(held.pending).toEqual([]);
            expect(held.scans[0]?.proof).toBeNull();
            expect(held.scans[0]?.unknown).toEqual([]);
          } finally {
            await client.query("rollback");
          }
          at += 245000;
        } else if (mode.startsWith("restart ")) {
          await mounted(db);
          // Restore the committed checkpoint captured while the request awaited its reply.
          const snapshot = interrupted;
          if (!snapshot) throw new Error("Missing in-flight checkpoint");
          expect(snapshot.pending[0]).toMatchObject({
            admitted: true,
            armed: mode === "restart inventory",
          });
          expect(dispatch).toHaveBeenCalledTimes(mode === "restart inventory" ? 1 : 0);
          await db.transaction((tx) => capacity.saveCheckpoint(tx, snapshot));
          at += 245000;
        } else if (mode === "interrupted") {
          const crash = vi
            .spyOn(capacity, "withUpgradeRead")
            .mockRejectedValueOnce(new Error("interrupted before admission"));
          await mounted(db);
          crash.mockRestore();
          expect((await journal()).pending[0]?.admitted).toBe(false);
          at += 245000;
        } else {
          appDns.mockImplementationOnce(async () => {
            if (mode === "expired") at += 90000;
            if (mode === "superseded")
              await db.transaction(async (tx) => {
                const c = await checkpoint(tx, baseline);
                const [pending] = c.pending;
                if (!pending) throw new Error("Missing attempt");
                pending.replaced = true;
                await capacity.saveCheckpoint(tx, c);
              });
            return answers;
          });
          await mounted(db);
          expect(appDns).toHaveBeenCalledOnce();
          expect(dispatch).toHaveBeenCalledTimes(mode === "lost" ? 1 : 0);
          expect((await journal()).scans[0]?.unknown).toEqual(mode === "lost" ? [route.id] : []);
        }
        expect(await participant(db)).toBeNull();
        await runMigrations({ databaseUrl });
        await mounted(db);
        if (mode === "lost" || mode === "restart inventory") {
          expect(await participant(db)).toBeNull();
          expect((await journal()).scans[0]?.unknown).toEqual([route.id]);
          await mounted(db);
        }
        expect(await participant(db)).not.toBeNull();
      } finally {
        release.resolve(true);
        resetBoot();
        await mock.close();
      }
    },
    120000,
  );

  it.each(["empty", "attached", "denied"])(
    "rechecks the original App target without publishing permission or granting a fallback: %s",
    async (mode) => {
      await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
      const db = drizzle({ client: appPool, relations: appRelations });
      stubFakeGithubAppEnv(vi.stubEnv);
      const { id: accountId } = await seedAccount(db, { slug: "app" });
      const old = "2025-01-01T00:00:00Z";
      const fake = createFakeGithubApp();
      const repos = mode === "empty" ? [] : [{ id: 42, fullName: "team/repo" }];
      fake.install(73, { repos });
      let target = "wrong";
      fake.setIntercept((request) =>
        request.path === "/app/installations/73"
          ? Response.json({
              id: 73,
              account: { login: target, type: "Organization" },
              repository_selection: "all",
              suspended_at: null,
              permissions: {
                metadata: "read",
                contents: "write",
                workflows: "write",
                administration: "read",
              },
            })
          : undefined,
      );
      vi.spyOn(minters, "getForgeTokenMinter").mockReturnValue(fake.minter);
      const list = installations.listInstallationRepositories;
      vi.spyOn(installations, "listInstallationRepositories").mockImplementation(
        (id, deps, observations, hooks) => list(id, { ...deps, ...fake.deps }, observations, hooks),
      );
      if (mode !== "empty") {
        const projectId = "signed";
        await db.insert(projects).values({ id: projectId, slug: projectId, accountId });
        const remote = await db.transaction((tx) =>
          insertProjectRemote(tx, {
            accountId,
            projectId,
            gitProvider: "github",
            repoUrl: "https://github.com/team/repo",
            origin: "https://github.com",
            state: "attached",
            forgeRepoId: "42",
            defaultBranch: "main",
          }),
        );
        await db.insert(remoteBranchRules).values({
          projectId,
          remoteId: remote.id,
          branch: "main",
          forgeRepoId: "42",
          checkedAt: new Date(1),
          requiresSignedCommits: true,
        });
      }
      const config = {
        targetLogin: "acme",
        targetType: "Organization" as const,
        repositorySelection: "all" as const,
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: old,
        capabilities: {
          checkedAt: mode === "denied" ? new Date().toISOString() : old,
          permissions: { contents: "read" },
          appPermissions: null,
          events: null,
        },
      };
      await db.insert(accountIntegrations).values({
        id: "app",
        provider: "github_app",
        displayName: "App",
        accountId,
        externalId: "73",
        accessMode: "all_projects",
        config,
        coverage: repos.map((r) => ({
          repoId: String(r.id),
          fullName: r.fullName,
          key: r.fullName,
        })),
      });
      await runMigrations({ databaseUrl });
      const baseline = await checkUpgrade(db);
      boot(baseline.run);
      const rules = vi
        .spyOn(RuntimeGitProvider.prototype, "branchRules")
        .mockResolvedValue({ requiresSignedCommits: true });
      try {
        await mounted(db);
        expect(await participant(db)).toBeNull();
        target = "acme";
        await mounted(db);
        if (mode === "denied") {
          expect(fake.requests).toHaveLength(0);
          expect(await participant(db)).toBeNull();
        } else expect(await participant(db)).not.toBeNull();
        expect(rules).toHaveBeenCalledTimes(mode === "attached" ? 1 : 0);
        expect((await db.select().from(accountIntegrations))[0]?.config).toEqual(config);
      } finally {
        resetBoot();
      }
    },
    120000,
  );

  it("distinguishes exactly empty conversion from missing or wrong proof", async () => {
    await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
    const db = drizzle({ client: appPool, relations: appRelations });
    await client.query(
      "insert into webhook_deliveries(id,scope,installation_id,delivery_id,body_sha256,event,status,completed_at) values ('history','installation','52','done',repeat('a',64),'pull_request','done',now())",
    );
    await runMigrations({ databaseUrl });
    const base = await checkUpgrade(db);
    expect(base.converted).toBe(true);
    boot(base.run);
    try {
      expect(await participant(db)).toBeNull();
      await mounted(db);
      expect((await participant(db))?.until).toBeGreaterThan(Date.now());
      expect(
        await db.transaction((tx) =>
          verifyUpgradeClearance(tx, { baseline: { ...base, run: randomUUID() }, holds: [] }),
        ),
      ).toBeNull();
      await client.query("delete from instance_settings where key='git_upgrade_clearance'");
      await expect(runMigrations({ databaseUrl })).rejects.toThrow("Git conversion incomplete");
      expect(await participant(db)).toBeNull();
    } finally {
      resetBoot();
    }
  }, 120000);

  it("holds deleting owners and scopes direct work even without a representable remote", async () => {
    await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: deleting } = await seedAccount(db, { slug: "deleting" });
    const { id: accountId } = await seedAccount(db, { slug: "retained" });
    for (const id of ["missing", "closing", "healthy"]) {
      await db.insert(projects).values({
        id,
        slug: id,
        accountId: id === "closing" ? deleting : accountId,
        repoUrl: "https://github.com/team/" + id,
        gitProvider: "github",
        defaultBranch: "main",
        forgeRepoId: id === "missing" ? null : "42",
      });
    }
    await seedGitlabBot(db, { accountId: deleting, memberships: [] });
    await seedProjectGitToken(db, { accountId, projectId: "missing" });
    await seedProjectGitToken(db, { accountId: deleting, projectId: "closing" });
    await seedProjectGitToken(db, { accountId, projectId: "healthy" });
    await client.query("update accounts set deletion_started_at=now() where id=$1", [deleting]);
    await client.query(
      "insert into project_webhook_reconciles(project_id,due_at) values ('missing',now()),('closing',now()) on conflict(project_id) do update set due_at=now()",
    );
    const knownTag = randomUUID();
    const unknownTag = randomUUID();
    for (const id of [knownTag, unknownTag]) {
      await client.query(
        `insert into integration_inbox(id,account_id,provider,connection_key,occurrence_id,payload_hash,
          event_class,event_type,actor,envelope,payload,access_target,received_at)
          values ($1,$2,'gitlab','forge_staged_fact:v1',$3,repeat('a',64),'provider_state_fact','gitlab.tag.state',
            '{}','{}','{}',$4,now())`,
        [
          id,
          accountId,
          id,
          {
            frozen: {
              occurrence: JSON.stringify(["tag", "repo", "v1", "pushed"]),
              target: id === knownTag ? { projectId: "missing", remoteId: "retained" } : {},
            },
          },
        ],
      );
    }
    expect(await cli().done).toMatchObject({ code: 0 });
    const receipt = await checkUpgrade(db);
    expect((await db.transaction((tx) => checkpoint(tx, receipt))).owners).toContainEqual(
      expect.objectContaining({ id: "missing", custody: "unresolved" }),
    );
    expect(receipt.observers.some((o) => o.accountId === deleting)).toBe(false);
    expect(receipt.work.some((w) => w.kind === "webhook reconcile")).toBe(false);
    expect(receipt.work.filter((w) => w.kind === "missing tag receipt")).toEqual([
      { kind: "missing tag receipt", id: unknownTag },
    ]);
    const rows = await db.select().from(projects).orderBy(projects.id);
    for (const p of rows) {
      const state = p.gitUpgrade;
      expect(state?.work.filter((w) => w.kind === "missing tag receipt")).toEqual(
        p.id === "missing" ? [{ kind: "missing tag receipt", id: knownTag }] : [],
      );
      if (p.id === "healthy") {
        expect(state?.status).toBe("pending");
        expect(state?.work.some((w) => w.kind === "webhook reconcile")).toBe(false);
      } else {
        expect(state?.source).toBeNull();
        expect(state?.work).toContainEqual({ kind: "webhook reconcile", id: p.id });
      }
    }
    expect(await cli().done).toMatchObject({ code: 0 });
    expect(await checkUpgrade(db)).toEqual(receipt);
  }, 120_000);

  it("accounts for each pending installation target without extending the hold to a sibling", async () => {
    await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: accountId } = await seedAccount(db, { slug: "fanout" });
    await db.insert(accountIntegrations).values({
      id: "shared",
      accountId,
      provider: "github_app",
      displayName: "App",
      externalId: "52",
      accessMode: "all_projects",
      config: {
        targetLogin: "team",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: "2025-01-01T00:00:00Z",
      },
      coverage: [{ repoId: "42", fullName: "team/repo", key: "team/repo" }],
    });
    await db.insert(projects).values({
      id: "missing",
      accountId,
      slug: "missing",
      gitProvider: "github",
      repoUrl: "https://github.com/team/missing",
      defaultBranch: "main",
    });
    await client.query(`insert into account_integrations(id,account_id,provider,display_name,external_id,access_mode,config,coverage)
    select 'selected',account_id,provider,'Selected','53','selected_projects',config,coverage from account_integrations where id='shared';
    insert into account_integration_projects(account_id,account_integration_id,project_id)
    select account_id,id,'missing' from account_integrations where id='selected';
    insert into github_app_installation_reconciles(installation_id,generation) values ('53',1);
    insert into webhook_deliveries(id,scope,installation_id,delivery_id,body_sha256,event,status,installation_fanout)
    select id,'installation','52',id,repeat('a',64),'pull_request','failed','{"version":1,"installationId":"52"}'::jsonb
    from (values ('receipt'),('settled-children')) d(id)`);
    for (const [index, id] of ["A", "B", "C"].entries()) {
      await db.insert(projects).values({ id, accountId, slug: id.toLowerCase() });
      await client.query(
        `insert into project_git_remotes (id,account_id,project_id,name,repo_url,repo_url_key,default_branch,git_provider,origin,forge_repo_id,state,is_default) values
     ($1,$2,$3,'origin','https://github.com/team/repo','github.com/team/repo','main','github','https://github.com','42','attached',true)`,
        ["r" + id, accountId, id],
      );
      if (index < 2)
        await client.query(
          `insert into webhook_installation_targets(receipt_id,installation_id,remote_id,account_id,project_id,target,source)
     values ('receipt','52',$1,$2,$3,$4,'{"kind":"installation","installationId":"52"}')`,
          ["r" + id, accountId, id, { accountId, projectId: id, remoteId: "r" + id }],
        );
    }
    await client.query(`insert into webhook_installation_targets(receipt_id,installation_id,remote_id,account_id,project_id,target,source,outcome,completed_at)
      select 'settled-children',installation_id,remote_id,account_id,project_id,target,source,'admitted',now() from webhook_installation_targets`);
    expect(await cli().done).toMatchObject({ code: 0 });
    const receipt = await checkUpgrade(db);
    expect(
      receipt.work.filter((w) =>
        ["delivery recovery", "installation reconcile", "installation target admission"].includes(
          w.kind,
        ),
      ),
    ).toEqual([]);
    const states = await db.select().from(projects).orderBy(projects.id);
    expect(
      states.map((r) => [
        r.id,
        r.gitUpgrade?.work.filter((w) => w.kind === "installation reconcile").map((w) => w.id),
      ]),
    ).toEqual([
      ["A", []],
      ["B", []],
      ["C", []],
      ["missing", ["53"]],
    ]);
    expect(
      (await client.query("select id from project_git_remotes where project_id='missing'")).rows,
    ).toEqual([]);
    const parents = ["receipt", "settled-children"];
    expect(
      states.map((r) =>
        r.gitUpgrade?.work
          .filter((w) => w.kind === "delivery recovery")
          .map((w) => w.id)
          .sort(),
      ),
    ).toEqual([parents, parents, [], []]);
    expect(
      states.map((r) =>
        r.gitUpgrade?.work
          .filter((w) => w.kind === "installation target admission")
          .map((w) => z.array(z.string()).parse(JSON.parse(w.id))),
      ),
    ).toEqual([[["receipt", "rA"]], [["receipt", "rB"]], [], []]);
    await client.query(
      `update projects set git_upgrade=jsonb_set(git_upgrade,'{work}','[]') where id='B'`,
    );
    await expect(checkUpgrade(db)).rejects.toThrow("Incomplete");
    expect((await cli().done).code).not.toBe(0);
  }, 120_000);

  it("reads a frozen legacy bot and stale App without changing shared coverage or clearing denials", async () => {
    await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: accountId } = await seedAccount(db, { slug: "native" });
    const old = "2025-01-01T00:00:00Z";
    const permissions = { contents: "write", workflows: "write", metadata: "read" };
    const fresh = new Date(await db.transaction(observerClock)).toISOString();
    const repos = {
      bot: "40",
      denied: "40",
      app: "42",
      revoked: "43",
      refused: "44",
      blocked: "45",
      readonly: "46",
      fresh: "47",
      missing: "48",
    };
    for (const [id, repoId] of Object.entries(repos)) {
      const bot = id === "bot" || id === "denied";
      await db.insert(projects).values({
        id,
        slug: id,
        accountId,
        repoUrl: bot ? "https://gitlab.example/team/repo" : "https://github.com/team/" + id,
        gitProvider: bot ? "gitlab" : "github",
        forgeRepoId: repoId,
        defaultBranch: "main",
      });
      if (bot) {
        const integrationId = await seedGitlabBot(db, {
          accountId,
          grants: [id],
          botUserId: id === "bot" ? "901" : "902",
          healthError: id === "denied" ? "token_invalid" : null,
          memberships: [{ kind: "project", path: "team/repo", accessLevel: 30, projectId: repoId }],
        });
        if (id === "bot")
          await client.query("update projects set webhook_bot_denied=$1 where id='bot'", [
            { integrationId, lifecycleRevision: 1 },
          ]);
      } else {
        await db.insert(accountIntegrations).values({
          id,
          accountId,
          externalId: repoId,
          displayName: "App",
          provider: "github_app",
          accessMode: "all_projects",
          config: {
            targetLogin: "team",
            targetType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            boundByUserId: null,
            coverageSyncedAt: old,
            capabilities:
              id === "missing"
                ? undefined
                : {
                    checkedAt: old,
                    permissionsCheckedAt: id === "readonly" || id === "fresh" ? fresh : old,
                    events: null,
                    appPermissions: null,
                    permissions:
                      id === "readonly" || id === "app"
                        ? { ...permissions, contents: "read" }
                        : permissions,
                  },
          },
          coverage: [{ repoId, fullName: "team/" + id, key: "team/" + id }],
        });
      }
    }
    const shared = async () =>
      (
        await client.query<Record<string, object>>(
          "select id,config,coverage,health_error from account_integrations order by id",
        )
      ).rows;
    for (const projectId of ["app", "revoked", "readonly"])
      await seedProjectGitToken(db, { accountId, projectId });
    const slots = async () =>
      (
        await client.query<Record<string, string>>(
          "select id,scope_id,ciphertext from secrets where scope='project' order by id",
        )
      ).rows;
    const fallback = await slots();
    const before = await shared();
    expect(await cli().done).toMatchObject({ code: 0 });
    const receipt = await checkUpgrade(db);
    const checkHeld = async () => {
      expect(
        (
          await client.query(`select p.git_upgrade->>'status' status, p.git_upgrade->'source' source,
        r.state,r.is_default from projects p join project_git_remotes r on r.project_id=p.id
        where p.id='readonly'`)
        ).rows,
      ).toEqual([{ status: "unavailable", source: null, state: "quarantined", is_default: false }]);
    };
    await checkHeld();
    expect(await cli().done).toMatchObject({ code: 0 });
    await checkHeld();
    setTestDb(db);
    try {
      vi.spyOn(maintenance, "upgradeRun").mockReturnValue(receipt.run);
      vi.spyOn(connection, "readyRuntimeSessions").mockReturnValue([
        { runtimeId: "runtime", connectionId: "session", activeConnectionSeq: 1 },
      ]);
      const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
        format: "pem",
        type: "pkcs1",
      });
      const sends: string[] = [];
      let step = "GET";
      let reply: (() => Response) | undefined;
      const makeMinter = () =>
        new minters.InAppForgeTokenMinter({
          loadCredentials: () =>
            Promise.resolve({
              source: "db" as const,
              appId: 1,
              slug: "app",
              clientId: "test",
              clientSecret: "test",
              privateKey,
              webhookSecret: null,
            }),
          fetch: (url, init) =>
            Promise.resolve().then(() => {
              const id = Number(url.split("/")[5]);
              const method = init.method;
              sends.push(String(method) + ":" + String(id));
              if (id === 45 || (id === 44 && method === "POST"))
                return Response.json({ message: "Forbidden" }, { status: 403 });
              if (id === 42 && step === method && reply) return reply();
              return method === "GET"
                ? Response.json({
                    id,
                    account: { login: "team", type: "Organization" },
                    repository_selection: "selected",
                    suspended_at: null,
                    permissions: id === 43 ? {} : permissions,
                  })
                : Response.json({
                    token: "synthetic",
                    expires_at: new Date(Date.now() + 300000).toISOString(),
                    permissions,
                    repositories: [{ id }],
                    repository_selection: "selected",
                  });
            }),
        });
      const minter = vi.spyOn(minters, "getForgeTokenMinter").mockReturnValue(makeMinter());
      const readApp = async () => {
        const [row] = await db
          .select()
          .from(projects)
          .where(sql`id='app'`);
        return row?.gitUpgrade;
      };
      const frozen = await readApp();
      const source = frozen?.source;
      expect(source).toMatchObject({ kind: "github_app", id: "app" });
      let throttleProbe = true;
      const appRead = vi
        .spyOn(RuntimeGitProvider.prototype, "verifySavedApp")
        .mockImplementation((repoId) => {
          if (repoId === "42" && throttleProbe) {
            throttleProbe = false;
            return Promise.reject(new GitProviderRateLimitedError("throttled", 403));
          }
          const project = Object.entries(repos).find(([, id]) => id === repoId)?.[0];
          return Promise.resolve({
            gitProvider: "github" as const,
            repoUrl: "https://github.com/team/" + String(project),
            repoId,
            defaultBranch: "main",
          });
        });
      const botRead = vi
        .spyOn(RuntimeGitProvider.prototype, "verifyGitPatRepository")
        .mockResolvedValue({
          gitProvider: "gitlab",
          repoUrl: "https://gitlab.example/team/repo",
          repoId: "40",
          owner: { userId: "901", login: "bot", email: null },
          expiresAt: null,
          membershipExpiresAt: null,
        });
      const expireWait = () =>
        client.query(
          "update projects set git_upgrade=jsonb_set(git_upgrade,'{until}','1') where id='app'",
        );
      const failures = [
        {
          ms: 60000,
          send: () => {
            throw new Error("transport dropped");
          },
        },
        {
          ms: 60000,
          send: () => new Response("short", { status: 404, headers: { "content-length": "60" } }),
        },
        {
          ms: 60000,
          send: () =>
            new Response(
              new ReadableStream({
                start(c) {
                  c.error(new Error("broken"));
                },
              }),
            ),
        },
        {
          ms: 120000,
          send: () => new Response(null, { status: 403, headers: { "retry-after": "120" } }),
        },
      ];
      for (step of ["GET", "POST"]) {
        for (const failure of failures) {
          reply = failure.send;
          const at = await db.transaction(observerClock);
          await verifyUpgradeConnections(db);
          const held = await readApp();
          expect(held).toMatchObject({ status: "retry", source });
          expect(held?.until).toBeGreaterThanOrEqual(at + failure.ms);
          expect(held?.attempt).toBeUndefined();
          expect(held?.mint).toBeUndefined();
          expect(sends.filter((s) => s.endsWith(":42")).at(-1)).toBe(step + ":42");
          const count = sends.length;
          minter.mockReturnValue(makeMinter());
          const pool = new Pool({ connectionString: databaseUrl });
          try {
            await verifyUpgradeConnections(drizzle({ client: pool, relations: appRelations }));
          } finally {
            await pool.end();
          }
          expect(sends).toHaveLength(count);
          expect(appRead.mock.calls.map(([id]) => id).sort()).toEqual(["47", "48"]);
          await expireWait();
        }
      }
      reply = undefined;
      const beforeRead = await db.transaction(observerClock);
      await verifyUpgradeConnections(db);
      const limitedRead = await readApp();
      expect(limitedRead).toMatchObject({ status: "retry", source });
      expect(limitedRead?.until).toBeGreaterThanOrEqual(beforeRead + 60_000);
      expect(limitedRead?.mint).toBeUndefined();
      expect(limitedRead?.attempt).toBeUndefined();
      await verifyUpgradeConnections(db);
      expect(appRead.mock.calls.map(([id]) => id).sort()).toEqual(["42", "47", "48"]);
      await expireWait();
      await verifyUpgradeConnections(db);
      const states = await db.select().from(projects).orderBy(projects.id);
      expect(sends.filter((s) => s.endsWith(":44") || s.endsWith(":45")).sort()).toEqual([
        "GET:44",
        "GET:45",
        "POST:44",
      ]);
      expect(states[0]?.gitUpgrade?.source?.id).toBe(source?.id);
      expect(states.map((r) => [r.id, r.gitUpgrade?.status])).toEqual([
        ["app", "verified"],
        ["blocked", "denied"],
        ["bot", "verified"],
        ["denied", "unavailable"],
        ["fresh", "verified"],
        ["missing", "verified"],
        ["readonly", "unavailable"],
        ["refused", "denied"],
        ["revoked", "denied"],
      ]);
      expect(states[0]?.gitUpgrade?.source?.kind).toBe("github_app");
      expect(frozen?.work.length).toBeGreaterThan(0);
      expect(frozen?.observers.length).toBeGreaterThan(0);
      expect(states[0]?.gitUpgrade).toMatchObject({
        work: frozen?.work,
        observers: frozen?.observers,
      });
      expect(await checkUpgrade(db)).toEqual(receipt);
      expect(await slots()).toEqual(fallback);
      expect(states[2]?.gitUpgrade).toMatchObject({ hook: true, source: { kind: "gitlab_bot" } });
      expect(states[2]?.webhookBotDenied).toMatchObject({
        integrationId: "bot-901-gitlab.example",
      });
      expect(appRead.mock.calls.map(([id]) => id).sort()).toEqual(["42", "42", "47", "48"]);
      expect(sends.filter((s) => /:(46|47|48)$/.test(s)).sort()).toEqual([
        "GET:48",
        "POST:47",
        "POST:48",
      ]);
      await checkHeld();
      expect(botRead).toHaveBeenCalledTimes(1);
      expect(await shared()).toEqual(before);
      expect((await client.query("select * from github_app_installation_reconciles")).rows).toEqual(
        [],
      );

      await client.query(
        "update projects set git_upgrade=jsonb_set(git_upgrade,'{until}','1') where id in ('bot','app')",
      );
      appRead.mockResolvedValueOnce({ denied: "repository_identity_mismatch" });
      botRead.mockResolvedValueOnce({ denied: "repository_identity_mismatch" });
      const commit = capacity.saveCheckpoint;
      vi.spyOn(capacity, "saveCheckpoint").mockImplementation(async (tx, c) => {
        await commit(tx, c);
        const consumed = c.owners.some((o) => ["app", "bot"].includes(o.id) && !o.connection);
        if (consumed) {
          const { rows } = await tx.execute(
            sql`select id from projects where id in ('app','bot') and git_upgrade->>'status'='checking'`,
          );
          if (rows.some((row) => c.owners.some((o) => o.id === row.id && !o.connection)))
            throw new Error("interrupt native settlement");
        }
      });
      await verifyUpgradeConnections(db);
      const waiting = await db.transaction((tx) => checkpoint(tx, receipt));
      expect(
        waiting.owners.filter((o) => o.connection?.reply?.status === "conflict").map((o) => o.id),
      ).toEqual(["app", "bot"]);
      vi.mocked(capacity.saveCheckpoint).mockRestore();
      await verifyUpgradeConnections(db);
      expect((await readApp())?.status).toBe("conflict");
      expect(
        (await client.query("select git_upgrade->>'status' status from projects where id='bot'"))
          .rows,
      ).toEqual([{ status: "conflict" }]);
      expect(botRead).toHaveBeenCalledTimes(2);
      expect(appRead).toHaveBeenCalledTimes(5);
      expect(await shared()).toEqual(before);
      expect(await slots()).toEqual(fallback);
    } finally {
      vi.restoreAllMocks();
      setTestDb(null);
    }
  }, 120_000);
  it("pins corroborated PR bases, retains unresolved sends and refuses ambiguous task history", async () => {
    await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: accountId } = await seedAccount(db, { slug: "pins" });
    const repoUrl = "https://github.com/team/repo";
    await db.insert(projects).values({
      id: "p",
      slug: "repo",
      accountId,
      gitProvider: "github",
      repoUrl,
      defaultBranch: "today",
      forgeRepoId: "42",
    });
    await db.insert(users).values({ id: "user", name: "User", email: "user@example.test" });
    for (const [index, id] of ["exact", "missing", "published", "replaced"].entries()) {
      const target = {
        kind: "trigger_pr_head",
        repository: { repoUrl, provider: "github", forgeRepoId: id === "replaced" ? "41" : "42" },
        branch: "topic",
        baseBranch: "release/1",
        initialHeadSha: "a".repeat(40),
      };
      await client.query(
        `insert into tasks(id,project_id,slug,number,title,content,execution_policy,created_by,delivery_code,code_target)
       values ($1::text,'p',$1::text,$2,'test','','{}','user','required',$3)`,
        [id, index + 1, id === "missing" || id === "published" ? null : target],
      );
    }
    await client.query(
      `insert into git_push_requests(id,task_id,project_id,runtime_id,coordinator_agent_id,repo_url,git_provider,forge_repo_id,default_branch,branch,origin,timeout_seconds,deadline_at,state,send_attempts)
    values ('unknown','published','p','runtime',1,$1,'github','42','main','topic','ssh',60,now(),'awaiting_result',1)`,
      [repoUrl],
    );
    await client.query(`
      insert into task_results(id,project_id,task_id,cycle,number) values ('result','p','published',1,1);
      insert into result_attempts(id,project_id,task_id,result_id,cycle,attempt_number,command_id,summary,request_hash,validation_required)
        values ('attempt','p','published','result',1,1,'cmd','summary',repeat('a',64),false);
      insert into result_items(id,project_id,attempt_id,position,registered_type,role,title,display_metadata,snapshot_source_task_id,snapshot_branch,snapshot_head_sha,snapshot_provider)
        values ('item','p','attempt',0,'repository_snapshot','primary','code','{}','published','topic',repeat('a',40),'github');
      insert into result_attempt_publications(id,project_id,task_id,result_id,attempt_id,primary_item_id,provider,provider_pull_request_id,
        provider_pull_request_number,provider_pull_request_url,base_branch,head_branch,submitted_head_sha,publication_command_id)
        values ('pr','p','published','result','attempt','item','github','10',1,'https://github.com/team/repo/pull/1',
          'release/2','topic',repeat('a',40),'result-publication:attempt');
    `);
    expect(await cli().done).toMatchObject({ code: 0 });
    const [project] = await db.select().from(projects);
    expect(project?.gitUpgrade?.tasks).toEqual(["missing", "replaced"]);
    expect(project?.gitUpgrade?.work).toContainEqual({ kind: "push:counted", id: "unknown" });
    expect(
      (
        await client.query(
          "select id,base_branch,remote_id is not null pinned from tasks order by id",
        )
      ).rows,
    ).toEqual([
      { id: "exact", base_branch: "release/1", pinned: true },
      { id: "missing", base_branch: null, pinned: false },
      { id: "published", base_branch: "release/2", pinned: true },
      { id: "replaced", base_branch: null, pinned: false },
    ]);
    expect((await client.query("select state,send_attempts from git_push_requests")).rows).toEqual([
      { state: "awaiting_result", send_attempts: 1 },
    ]);
  }, 120_000);
  it("retains the logical GitLab alias and dispatches only with its precise TLS binding", async () => {
    await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: accountId } = await seedAccount(db, { slug: "aliases" });
    const repoUrl = "http://gitlab.example:80/team/repo";
    const effective = "https://gitlab.example:80/team/repo";
    for (const id of ["exact", "wrong", "plain"]) {
      await db.insert(projects).values({
        id,
        slug: id,
        accountId,
        gitProvider: "gitlab",
        repoUrl,
        defaultBranch: "main",
        forgeRepoId: "42",
      });
      const bind =
        id === "plain"
          ? gitTokenBinding(repoUrl)
          : gitTransportTokenBinding(id === "wrong" ? repoUrl.replace(":80", "") : repoUrl);
      const sealed = await sealTestSecret(db, accountId, "synthetic", bind);
      await putSealedSecret(db, {
        accountId,
        scope: "project",
        scopeId: id,
        name: "git_token",
        ...sealed,
      });
    }
    expect(await cli().done).toMatchObject({ code: 0 });
    const receipt = await checkUpgrade(db);
    setTestDb(db);
    try {
      vi.spyOn(maintenance, "upgradeRun").mockReturnValue(receipt.run);
      vi.spyOn(connection, "readyRuntimeSessions").mockReturnValue([
        { runtimeId: "runtime", connectionId: "session", activeConnectionSeq: 1 },
      ]);
      const probe = vi
        .spyOn(RuntimeGitProvider.prototype, "verifyGitPatRepository")
        .mockResolvedValue({
          gitProvider: "gitlab",
          repoId: "42",
          repoUrl: effective,
          owner: { login: "owner", userId: "1", email: null },
          expiresAt: null,
          membershipExpiresAt: "2099-01-01T00:00:00Z",
        });
      await verifyUpgradeConnections(db);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(
        (
          await client.query(
            "select id,git_upgrade->>'status' status,repo_url from projects order by id",
          )
        ).rows,
      ).toEqual([
        { id: "exact", status: "verified", repo_url: repoUrl },
        { id: "plain", status: "unavailable", repo_url: repoUrl },
        { id: "wrong", status: "unavailable", repo_url: repoUrl },
      ]);
      expect(
        (await client.query("select coverage->0->>'repoUrl' url from account_integrations")).rows,
      ).toEqual([{ url: effective }]);
      await client.query(
        "update projects set git_upgrade=jsonb_set(git_upgrade,'{until}','1') where id='exact'",
      );
      probe.mockResolvedValueOnce({
        gitProvider: "gitlab",
        repoId: "42",
        repoUrl: effective,
        owner: { login: "owner", userId: "1", email: null },
        expiresAt: null,
        membershipExpiresAt: "2099-03-01T00:00:00Z",
      });
      await verifyUpgradeConnections(db);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(
        (
          await client.query(
            "select coverage->0->>'membershipExpiresAt' deadline from account_integrations",
          )
        ).rows,
      ).toEqual([{ deadline: "2099-03-01T00:00:00Z" }]);
    } finally {
      vi.restoreAllMocks();
      setTestDb(null);
    }
  }, 120_000);
  it("upgrades populated Git storage without changing legacy authority", async () => {
    const prefix = join(directory, "before-remotes");
    const pivot = migrations.indexOf("20261217135057_project_git_remotes");
    expect(pivot).toBeGreaterThan(0);
    for (const name of migrations.slice(0, pivot))
      await cp(join(MIGRATIONS, name), join(prefix, name), { recursive: true });
    await runMigrations({ databaseUrl, migrationsFolder: prefix });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: accountId } = await seedAccount(db, { slug: "legacy" });
    const projectId = "legacy-project";
    const ref = { table: "projects", column: "webhook_secret_ciphertext", rowId: projectId };
    const webhookSecret = encryptAppSecret(ref, "legacy-hook");
    await client.query(
      `insert into projects(id,account_id,slug,git_provider,repo_url,default_branch,forge_repo_id,webhook_id,webhook_events_version,webhook_secret_ciphertext)
    values ($1,$2,'repo','github','https://github.com/team/repo','main','42','123',$3,$4)`,
      [projectId, accountId, WEBHOOK_EVENTS_VERSION, webhookSecret],
    );
    await db.insert(users).values({ id: "owner", name: "Owner", email: "owner@example.test" });
    await db.insert(members).values({
      id: randomUUID(),
      organizationId: accountId,
      userId: "owner",
      role: "owner",
      createdAt: new Date(),
    });
    await client.query(
      "INSERT INTO tasks(id,project_id,slug,number,title,content,execution_policy,created_by) VALUES ('task',$1,'work',1,'Work','','{}','owner')",
      [projectId],
    );
    await db
      .insert(accountIntegrations)
      .values({ id: "existing", accountId, provider: "slack", displayName: "Workspace" });
    const token = await seedProjectGitToken(db, { accountId, projectId });
    const snapshot = async () =>
      (
        await client.query<Record<string, object>>(`
      SELECT to_jsonb(p)-'git_upgrade' AS project,to_jsonb(i) AS integration,to_jsonb(s) AS secret,to_jsonb(t)-'remote_id' AS task
      FROM projects p CROSS JOIN account_integrations i CROSS JOIN secrets s CROSS JOIN tasks t
    `)
      ).rows;
    const timestamp = new Date("2025-01-01T00:00:00.000Z");
    const affirmative = {
      accountId,
      projectId,
      gitProvider: "github",
      repoUrl: "https://github.com/team/repo",
      branch: "release/next",
      forgeRepoId: "42",
      checkedAt: "2025-01-01T00:00:00.000000Z",
    } as const;
    await db.insert(projectBranchRules).values({
      ...affirmative,
      requiresSignedCommits: true,
      checkedAt: timestamp,
    });
    const capture = await offlineSignedPolicy(db, [affirmative], "capture");
    const before = await snapshot();
    expect(before).toHaveLength(1);
    await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
    expect(await snapshot()).toEqual(before);
    expect(await db.select().from(remoteBranchRules)).toEqual([]);
    expect(await offlineSignedPolicy(db, [affirmative], "capture")).toEqual(capture);
    setTestDb(db);
    vi.stubEnv("UNC_E2E_REAL_GIT", "1");
    const validate = vi
      .spyOn(RuntimeGitProvider.prototype, "validateCredentials")
      .mockResolvedValue({ login: "owner", email: "owner@example.test", repoId: "42" });
    const rules = vi
      .spyOn(RuntimeGitProvider.prototype, "branchRules")
      .mockResolvedValue({ requiresSignedCommits: false });
    try {
      const caller = projectRouter.createCaller(taskActionsContext(db, "owner", accountId));
      const saved = await caller.update({ id: projectId, defaultBranch: "release/next" });
      expect(validate).toHaveBeenCalledWith("release/next");
      expect(saved).toMatchObject({ defaultBranch: "release/next" });
      const payload = githubWebhookPayload("pull_request", {
        repoId: 42,
        fullName: "team/repo",
        action: "opened",
      });
      const deliver = (secret: string) =>
        postProjectWebhook(
          signGithubWebhook({ event: "pull_request", projectId, payload, secret }).request(),
          { params: Promise.resolve({ projectId }) },
        );
      expect((await deliver("invalid")).status).toBe(401);
      const response = await deliver("legacy-hook");
      expect(response.status).toBe(200);
      expect(
        await db.select({ provider: integrationInbox.provider }).from(integrationInbox),
      ).toContainEqual({ provider: "github" });
    } finally {
      rules.mockRestore();
      validate.mockRestore();
      vi.unstubAllEnvs();
      setTestDb(null);
    }
    expect(
      await resolveGitCredential(db, { projectId, actor: null, op: "webhook_admin" }),
    ).toMatchObject({ envelope: token.envelope, principal: "pat" });
    expect((await client.query("SELECT remote_id FROM tasks")).rows).toEqual([{ remote_id: null }]);
    expect(
      (
        await client.query(
          "SELECT id FROM project_git_remotes UNION ALL SELECT id FROM account_integrations WHERE provider='git_pat'",
        )
      ).rows,
    ).toEqual([]);
  }, 120_000);

  it("preserves exact SSH vetoes when hook storage upgrades an already-attached installation", async () => {
    const prefix = join(directory, "before-hook-storage");
    const pivot = migrations.indexOf("20261217135241_remote_hook_storage");
    expect(pivot).toBeGreaterThan(0);
    for (const name of migrations.slice(0, pivot))
      await cp(join(MIGRATIONS, name), join(prefix, name), { recursive: true });
    await runMigrations({ databaseUrl, migrationsFolder: prefix });
    const db = drizzle({ client: appPool, relations: appRelations });
    const { id: accountId } = await seedAccount(db, { slug: "attached" });
    const projectId = "bound-project";
    const repoUrl = "https://github.com/team/repo";
    await client.query("insert into projects(id,account_id,slug) values ($1,$2,'repo')", [
      projectId,
      accountId,
    ]);
    await client.query(
      `INSERT INTO project_git_remotes
         (id, account_id, project_id, name, repo_url, repo_url_key, default_branch,
          git_provider, origin, forge_repo_id, state, is_default)
       VALUES ('remote',$1,$2,'origin',$3,$3,'main','github','https://github.com','42','attached',true)`,
      [accountId, projectId, repoUrl],
    );
    const branch = "release/stable";
    const checkedAt = "2025-01-01T00:00:00.123456Z";
    await client.query(
      `INSERT INTO project_branch_rules
         (project_id,repo_url,git_provider,branch,requires_signed_commits,checked_at)
       VALUES ($1,$2,'github',$3,true,$4)`,
      [projectId, repoUrl, branch, checkedAt],
    );
    const capture = await offlineSignedPolicy(
      db,
      [
        {
          accountId,
          projectId,
          repoUrl,
          gitProvider: "github",
          forgeRepoId: "42",
          branch,
          checkedAt,
        },
      ],
      "capture",
    );
    await runMigrations({ databaseUrl, migrationsFolder: MIGRATIONS });
    const transfer = await offlineSignedPolicy(db, { kind: "attached", capture }, "preflight");
    await offlineSignedPolicy(db, transfer, "apply");
    expect(await offlineSignedPolicy(db, transfer, "verify")).toEqual({ verified: 1 });
    expect(
      (
        await client.query(
          `SELECT project_id, remote_id, forge_repo_id, branch, requires_signed_commits,
         to_char(checked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp
         FROM remote_branch_rules`,
        )
      ).rows,
    ).toEqual([
      {
        project_id: projectId,
        remote_id: "remote",
        forge_repo_id: "42",
        branch,
        requires_signed_commits: true,
        stamp: checkedAt,
      },
    ]);
  }, 120_000);

  it("migrates a bare fresh database with only the database URL and both root keys", async () => {
    const result = await cli(MASTER, {}, true).done;
    expect(result.code, result.output).toBe(0);
    const ledger = await journal();
    expect(ledger.map((row) => row.name)).toEqual(migrations);
    const hook = "20261217135241_remote_hook_storage";
    const marker = migrations[migrations.indexOf(hook) + 1];
    if (!marker) throw new Error("Missing conflict marker migration");
    expect(marker).toMatch(/_repository_conflict_revision$/);
    const snapshotHeader = z.object({ id: z.string(), prevIds: z.array(z.string()) });
    const hookSnapshot = snapshotHeader.parse(
      JSON.parse(await readFile(join(MIGRATIONS, hook, "snapshot.json"), "utf8")),
    );
    const markerSnapshot = snapshotHeader.parse(
      JSON.parse(await readFile(join(MIGRATIONS, marker, "snapshot.json"), "utf8")),
    );
    expect(markerSnapshot.prevIds).toEqual([hookSnapshot.id]);
    expect(
      (
        await client.query(
          "SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name='project_git_remotes' AND column_name='repository_conflict_revision'",
        )
      ).rows,
    ).toEqual([{ data_type: "uuid", is_nullable: "YES" }]);
    const storageTables = await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('file_blobs','session_exports','storage_maintenance') ORDER BY table_name",
    );
    expect(storageTables.rows.map((row: { table_name: string }) => row.table_name)).toEqual([
      "file_blobs",
      "session_exports",
      "storage_maintenance",
    ]);
    const locators = await client.query(
      "SELECT table_name,column_name,is_nullable FROM information_schema.columns WHERE table_schema='public' AND ((table_name='uploads' AND column_name IN ('stored_path','blob_id')) OR (table_name='artifacts' AND column_name='blob_id')) ORDER BY table_name,column_name",
    );
    expect(locators.rows).toEqual([
      { table_name: "artifacts", column_name: "blob_id", is_nullable: "YES" },
      { table_name: "uploads", column_name: "blob_id", is_nullable: "NO" },
    ]);
    await expect(
      client.query(
        "INSERT INTO file_blobs (id,backend,kind,object_key,state) VALUES (gen_random_uuid(),'s3','upload','invalid','pending')",
      ),
    ).rejects.toThrow("file_blobs_pending_expiry_check");

    const rerun = await cli(MASTER, {}, true).done;
    expect(rerun.code, rerun.output).toBe(0);
    expect(await journal()).toEqual(ledger);
  }, 180_000);

  it.each(["empty", "populated"] as const)(
    "upgrades the %s dev tip offline and reruns unchanged",
    async (fixture) => {
      const prefix = join(directory, database);
      await mkdir(prefix);
      const draftIndex = migrations.findIndex((name) => name.endsWith("_project_git_remotes"));
      expect(draftIndex).toBeGreaterThan(0);
      const prefixNames = migrations.slice(0, draftIndex);
      expect(prefixNames.at(-1)).toMatch(/_task_retention_point_guard_locks$/);
      for (const name of prefixNames) {
        await cp(join(MIGRATIONS, name), join(prefix, name), { recursive: true });
      }
      await migrate(drizzle({ client }), { migrationsFolder: prefix });
      const prefixLedger = await journal();
      expect(prefixLedger.map(({ name }) => name)).toEqual(prefixNames);

      const repoUrl = "https://github.com/team/legacy";
      if (fixture === "populated") {
        await client.query(`
        INSERT INTO accounts (id, slug, created_at) VALUES ('account', 'account', now());
        INSERT INTO projects (id, slug, account_id) VALUES
          ('legacy', 'legacy', 'account'), ('no-git', 'no-git', 'account');
      `);
        await client.query(
          `UPDATE projects SET repo_url=$1, default_branch='main', git_provider='github',
          forge_repo_id='42' WHERE id='legacy'`,
          [repoUrl],
        );
        const db = drizzle({ client: appPool, relations: appRelations });
        await provisionTestAccountKeys(db, "account");
        await seedProjectGitToken(db, { accountId: "account", projectId: "legacy" });
      }
      const state = async () => ({
        receipts: (
          await client.query(
            "SELECT key,value FROM instance_settings WHERE key LIKE 'git_%' ORDER BY key",
          )
        ).rows,
        holds: (await client.query("SELECT id,git_upgrade FROM projects ORDER BY id")).rows,
        remotes: (
          await client.query(
            "SELECT id,project_id,repo_url,forge_repo_id,state FROM project_git_remotes ORDER BY id",
          )
        ).rows,
      });
      const migrateDefault = () =>
        cli(
          MASTER,
          {
            NODE_ENV: "production",
            UNC_PUBLIC_URL: "https://unc.example.test",
            UNC_ACCOUNT_SUBDOMAINS: "true",
          },
          true,
        ).done;
      const initial = await migrateDefault();
      expect(initial.code, initial.output).toBe(0);
      const ledger = await journal();
      expect(ledger.slice(0, draftIndex)).toEqual(prefixLedger);
      expect(ledger.map(({ name }) => name)).toEqual(migrations);
      const converted = await state();
      if (fixture === "populated") {
        expect(converted.receipts).toEqual(
          expect.arrayContaining([expect.objectContaining({ key: "git_upgrade" })]),
        );
        expect(converted.holds).toMatchObject([
          { id: "legacy", git_upgrade: { source: { kind: "project_pat" }, status: "pending" } },
          { id: "no-git", git_upgrade: { source: null, status: "unavailable" } },
        ]);
        expect(converted.remotes).toMatchObject([
          { project_id: "legacy", repo_url: repoUrl, forge_repo_id: "42", state: "quarantined" },
        ]);
      } else {
        expect(converted.holds).toEqual([]);
        expect(converted.remotes).toEqual([]);
      }

      const rerun = await migrateDefault();
      expect(rerun.code, rerun.output).toBe(0);
      expect(await journal()).toEqual(ledger);
      expect(await state()).toEqual(converted);
    },
    180_000,
  );

  it("upgrades persisted legacy attachments and retries failed classification without SQL replay", async () => {
    const env = {
      NODE_ENV: "production",
      UNC_PUBLIC_URL: "https://unc.example.test",
      UNC_ACCOUNT_SUBDOMAINS: "true",
    };
    const prefix = join(directory, database);
    await mkdir(prefix);
    const copyIndex = migrations.findIndex((name) => name.endsWith("_task_attachments_copy"));
    expect(copyIndex).toBeGreaterThan(0);
    const prefixNames = migrations.slice(0, copyIndex);
    for (const name of prefixNames) {
      await cp(join(MIGRATIONS, name), join(prefix, name), { recursive: true });
    }
    await migrate(drizzle({ client }), { migrationsFolder: prefix });
    expect((await journal()).map((row) => row.name)).toEqual(prefixNames);

    const brief = [
      "https://unrelated.example.test/origin-account/source/documents/doc_2",
      "https://other-account.unc.example.test/source/documents/doc_3",
      "unc://source/document/4-1 unc://source/document/5-99 unc://source/document/6 unc://source/document/7",
      "> Brief background",
    ].join("\n\n");
    const content = [
      "[Setup](https://origin-account.unc.example.test/source/documents/doc_1) [Layout](unc://holder/wireframe/1-1)",
      "`unc://holder/wireframe/2`",
      "> unc://holder/wireframe/3",
      "```text\nunc://holder/wireframe/4\n```",
      "<<<provider-context\nunc://holder/wireframe/5\nprovider-context>>>",
      "unc://holder/wireframe/6",
    ].join("\n\n");
    await client.query(`
      INSERT INTO accounts (id, slug, created_at) VALUES ('account', 'origin-account', now());
      INSERT INTO projects (id, slug, account_id) VALUES
        ('host', 'holder', 'account'), ('source', 'source', 'account');
      INSERT INTO users (id, name, email) VALUES ('member', 'Member', 'member@example.test');
      INSERT INTO document_kinds (id, project_id, name, description)
        VALUES ('kind', 'source', 'test', 'Fixture');
      INSERT INTO documents
        (id, project_id, seq, kind, title, body, version, current_revision_id, placement)
        SELECT 'doc-' || n, 'source', n, 'test', 'Document', '', 1, 'rev-' || n, 'library'
        FROM generate_series(1,7) n;
      INSERT INTO document_revisions
        (id, project_id, document_id, version, canonical_markdown, content_hash, title, rationale, source_kind)
        SELECT 'rev-' || n, 'source', 'doc-' || n, 1, '', 'hash', 'Document', 'Fixture', 'user'
        FROM generate_series(1,7) n;
    `);
    await client.query(
      `INSERT INTO tasks
         (id, project_id, slug, number, title, brief, content, created_by, execution_policy)
       VALUES ('task', 'host', 'task', 1, 'Task', $1, $2, 'member', '{}')`,
      [brief, content],
    );
    await client.query(`
      INSERT INTO document_revisions
        (id, project_id, document_id, version, canonical_markdown, content_hash, title, rationale, source_kind)
        VALUES ('rev-1-v2', 'source', 'doc-1', 2, '', 'hash', 'Document', 'Fixture', 'user');
      UPDATE documents SET current_revision_id = 'rev-1-v2', version = 2 WHERE id = 'doc-1';
      INSERT INTO task_document_attachments
        (id, account_id, task_project_id, task_id, document_project_id,
         document_id, role, agent_access, consumed_revision_id, first_consumed_revision_id,
         granted_by_user_id, created_at, updated_at)
        SELECT 'att-' || n, 'account', 'host', 'task', 'source', 'doc-' || n,
               'reference', 'edit', CASE WHEN n = 1 THEN 'rev-1-v2' ELSE 'rev-' || n END,
               'rev-' || n, 'member', '2025-01-02T03:04:05Z', '2025-04-02T03:04:05Z'
        FROM generate_series(1,6) n;
      INSERT INTO events (id, task_id, event_type, source, payload)
        VALUES ('01AAAAAAAAAAAAAAAAAAAAAAAA', 'task', 'TaskDocumentAttachmentChanged', 'agent',
         '{"type":"TaskDocumentAttachmentChanged","operation":"grant","attachmentId":"att-6",
           "documentId":"doc-6","source":"parent_agent_reference"}');
      INSERT INTO wireframes (id, project_id, seq, title, current_revision_id, current_version)
        SELECT 'wire-' || n, 'host', n, 'Layout', 'wire-rev-' || n, 1
        FROM generate_series(1,6) n;
      INSERT INTO task_wireframe_attachments (project_id, task_id, wireframe_id, first_associated_at)
        SELECT 'host', 'task', 'wire-' || n, '2025-03-04T05:06:07Z'::timestamptz
        FROM generate_series(1,6) n;
      INSERT INTO wireframe_revisions
        (id, project_id, wireframe_id, version, canonical_json, content_hash, appearance_state,
         rationale, command_scope, command_id, command_request_hash, acting_task_id)
        VALUES
          ('wire-rev-1', 'host', 'wire-1', 1, '{}', repeat('0',64), 'neutral',
           'Fixture', 'user:member', 'command-1', repeat('0',64), NULL),
          ('wire-rev-6', 'host', 'wire-6', 1, '{}', repeat('0',64), 'styled',
           'Fixture', 'agent:123', 'command-6', repeat('0',64), 'task');
      INSERT INTO task_document_attachments
        (id, account_id, task_project_id, task_id, document_project_id,
         document_id, role, agent_access, consumed_revision_id, first_consumed_revision_id,
         granted_by_user_id, revoked_by_user_id, revoked_at, created_at, updated_at)
        VALUES ('revoked', 'account', 'host', 'task', 'source',
                'doc-1', 'dependency', 'read', 'rev-1', 'rev-1', 'member', 'member',
                '2024-07-07T04:00:00Z', '2024-06-07T04:00:00Z', '2024-07-07T04:00:00Z');
      CREATE FUNCTION fail_origin_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'attachment origin fixture commit failure';
      END;
      $$;
    `);
    const repoUrl = "https://github.com/team/legacy";
    await client.query(
      `UPDATE projects SET repo_url=$1, default_branch='main', git_provider='github',
              forge_repo_id='42' WHERE id='host'`,
      [repoUrl],
    );
    const db = drizzle({ client: appPool, relations: appRelations });
    await provisionTestAccountKeys(db, "account");
    await seedProjectGitToken(db, { accountId: "account", projectId: "host" });
    const gitState = async () => ({
      receipts: (
        await client.query(
          "SELECT key,value FROM instance_settings WHERE key LIKE 'git_%' ORDER BY key",
        )
      ).rows,
      holds: (await client.query("SELECT id,git_upgrade FROM projects ORDER BY id")).rows,
      remotes: (
        await client.query(
          "SELECT id,project_id,repo_url,forge_repo_id,state FROM project_git_remotes ORDER BY id",
        )
      ).rows,
      pats: (
        await client.query(
          "SELECT id,provider FROM account_integrations WHERE provider::text = 'git_pat' ORDER BY id",
        )
      ).rows,
    });
    const documentEvidenceColumns = `
      id, account_id, task_project_id, task_id, document_id, role, agent_access,
      consumed_revision_id, first_consumed_revision_id, granted_by_user_id, granted_by_agent_id,
      revoked_at, revoked_by_user_id, revoked_by_agent_id, created_at, updated_at
    `;
    const documentsBefore = await client.query<{ id: string }>(
      `SELECT ${documentEvidenceColumns}, document_project_id AS source_project_id
       FROM task_document_attachments ORDER BY id`,
    );
    const wireframesBefore = await client.query<{ wireframe_id: string }>(
      `SELECT a.project_id AS task_project_id, a.project_id AS source_project_id, p.account_id,
              a.task_id, a.wireframe_id, a.first_associated_at AS created_at,
              a.first_associated_at AS updated_at
       FROM task_wireframe_attachments a JOIN projects p ON p.id = a.project_id
       ORDER BY a.wireframe_id`,
    );
    const installFailure = () =>
      client.query(`CREATE CONSTRAINT TRIGGER fail_origin_fixture
        AFTER UPDATE ON task_attachments DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION fail_origin_fixture()`);
    const origins = async () =>
      (
        await client.query<{
          id: string;
          target: string;
          origin_pending: boolean;
          setup: boolean;
          independent: boolean;
        }>(`SELECT id, coalesce(wireframe_id, id) AS target, origin_pending, setup, independent
            FROM task_attachments ORDER BY target`)
      ).rows;

    await installFailure();
    expect(await origins()).toEqual([]);
    const missingPolicy = await cli(MASTER, { ...env, UNC_PUBLIC_URL: "" }, true).done;
    expect(missingPolicy.code).toBe(1);
    expect(missingPolicy.stderr).toContain("UNC_PUBLIC_URL and UNC_ACCOUNT_SUBDOMAINS");
    const ledger = await journal();
    expect(ledger.map((row) => row.name)).toEqual(migrations);
    const unconverted = {
      receipts: [],
      holds: [
        { id: "host", git_upgrade: null },
        { id: "source", git_upgrade: null },
      ],
      remotes: [],
      pats: [],
    };
    expect(await gitState()).toEqual(unconverted);
    expect(
      (
        await client.query(
          `SELECT to_regclass('task_document_attachments') AS documents,
              to_regclass('task_wireframe_attachments') AS wireframes`,
        )
      ).rows,
    ).toEqual([{ documents: null, wireframes: null }]);
    const before = await origins();
    expect(before).toHaveLength(13);
    expect(before.filter((row) => row.origin_pending)).toHaveLength(12);
    expect(before.every((row) => !row.setup && !row.independent)).toBe(true);
    expect(
      (
        await client.query<{ id: string }>(
          `SELECT ${documentEvidenceColumns}, source_project_id
       FROM task_attachments WHERE kind = 'document' ORDER BY id`,
        )
      ).rows,
    ).toEqual(documentsBefore.rows);
    expect(
      (
        await client.query<{ wireframe_id: string }>(
          `SELECT task_project_id, source_project_id, account_id, task_id, wireframe_id, created_at, updated_at
       FROM task_attachments WHERE kind = 'wireframe' AND wireframe_role = 'participation'
       ORDER BY wireframe_id`,
        )
      ).rows,
    ).toEqual(wireframesBefore.rows);

    const failure = await cli(MASTER, env, true).done;
    expect(failure.code).toBe(1);
    expect(failure.stderr).toContain("attachment origin fixture commit failure");
    expect(await origins()).toEqual(before);
    expect(await journal()).toEqual(ledger);
    expect(await gitState()).toEqual(unconverted);

    await client.query("DROP TRIGGER fail_origin_fixture ON task_attachments");
    const retry = await cli(MASTER, env, true).done;
    expect(retry.code, retry.output).toBe(0);
    const after = await origins();
    expect(after.filter((row) => row.origin_pending)).toEqual([]);
    expect(after.filter((row) => row.setup).map((row) => row.target)).toEqual([
      "att-1",
      "att-4",
      "att-6",
      "wire-1",
      "wire-6",
    ]);
    expect(after.filter((row) => row.independent).map((row) => row.target)).toEqual([
      "att-2",
      "att-3",
      "att-5",
      "att-6",
      "wire-2",
      "wire-3",
      "wire-4",
      "wire-5",
      "wire-6",
    ]);
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
    expect(await journal()).toEqual(ledger);
    const converted = await gitState();
    expect(converted.receipts).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: "git_upgrade" })]),
    );
    expect(converted.holds).toMatchObject([
      { id: "host", git_upgrade: { source: { kind: "project_pat" }, status: "pending" } },
      { id: "source", git_upgrade: { source: null, status: "unavailable" } },
    ]);
    expect(converted.remotes).toMatchObject([
      { project_id: "host", repo_url: repoUrl, forge_repo_id: "42", state: "quarantined" },
    ]);
    expect(converted.pats).toEqual([]);

    await installFailure();
    const repeat = await cli(MASTER, env, true).done;
    expect(repeat.code, repeat.output).toBe(0);
    expect(await origins()).toEqual(after);
    expect(await journal()).toEqual(ledger);
    expect(await gitState()).toEqual(converted);
  }, 180_000);

  it("indexes all attachment foreign keys and purges an exact target through unrelated history", async () => {
    const initial = await cli(MASTER, {}, true).done;
    expect(initial.code, initial.output).toBe(0);
    const foreignKeys = await client.query<{ conname: string; indexed: boolean }>(`
      SELECT f.conname, EXISTS (
        SELECT 1 FROM pg_index i
        JOIN pg_class idx ON idx.oid = i.indexrelid
        JOIN pg_am am ON am.oid = idx.relam
        WHERE i.indrelid = f.conrelid AND i.indisvalid AND i.indisready AND i.indislive
          AND am.amname = 'btree' AND i.indpred IS NULL
          AND i.indnkeyatts >= cardinality(f.conkey)
          AND ARRAY(SELECT k.col FROM unnest(i.indkey) WITH ORDINALITY AS k(col, pos)
                    WHERE k.pos <= cardinality(f.conkey) ORDER BY k.col)
              = ARRAY(SELECT unnest(f.conkey) ORDER BY 1)
      ) AS indexed
      FROM pg_constraint f WHERE f.contype = 'f' AND f.conrelid = 'task_attachments'::regclass
    `);
    expect(foreignKeys.rows.length).toBeGreaterThan(20);
    expect(foreignKeys.rows.filter((row) => !row.indexed)).toEqual([]);

    await client.query(`
      INSERT INTO accounts (id, slug, created_at) VALUES ('account', 'purge-fixture', now());
      INSERT INTO projects (id, slug, account_id) VALUES ('project', 'project', 'account');
      INSERT INTO users (id, name, email) VALUES ('member', 'Member', 'member@example.test');
      INSERT INTO tasks (id, project_id, slug, number, title, content, created_by, execution_policy)
        VALUES ('holder', 'project', 'holder', 1, 'Holder', '', 'member', '{}'),
               ('source', 'project', 'source', 2, 'Source', '', 'member', '{}');
      INSERT INTO todos (id, task_id, seq, content, kind, target_type, target_user)
        SELECT 'todo-' || n, 'source', n, 'Question', 'question', 'user', 'member'
        FROM generate_series(1,6000) n;
      INSERT INTO task_attachments
        (id, account_id, task_project_id, task_id, source_project_id, kind,
         retention_source_task_id, todo_id, revoked_at)
        SELECT 'old-' || n, 'account', 'project', 'holder', 'project', 'todo',
               'source', 'todo-' || n, now()
        FROM generate_series(1,6000) n;
      INSERT INTO task_attachments
        (id, account_id, task_project_id, task_id, source_project_id, kind,
         retention_source_task_id, todo_id, independent)
        VALUES ('active', 'account', 'project', 'holder', 'project', 'todo', 'source', 'todo-1', true);
      ANALYZE task_attachments;
    `);
    // Match the exact foreign-key cascade lookup, which includes revoked history.
    const plan = await client.query<{ "QUERY PLAN": string }>(`
      EXPLAIN (COSTS OFF) DELETE FROM ONLY task_attachments
      WHERE retention_source_task_id = 'source' AND todo_id = 'todo-1'
    `);
    expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
      "task_attachments_todo_fk_idx",
    );
    await client.query("DELETE FROM todos WHERE task_id = 'source' AND id = 'todo-1'");
    expect(
      (
        await client.query(
          `SELECT count(*)::int AS remaining, count(*) FILTER (WHERE todo_id = 'todo-1')::int AS purged_target
       FROM task_attachments`,
        )
      ).rows,
    ).toEqual([{ remaining: 5999, purged_target: 0 }]);
  }, 180_000);

  it("serializes two CLI runners on the advisory lock with file hold barriers", async () => {
    const firstBarrier = join(directory, `first-${database}`);
    const secondBarrier = join(directory, `second-${database}`);
    const first = cli(MASTER, { NODE_ENV: "test", UNC_DB_MIGRATE_TEST_LOCK_BARRIER: firstBarrier });
    let second: ReturnType<typeof cli> | undefined;
    try {
      await until(() => exists(`${firstBarrier}.ready`));
      second = cli(MASTER, { NODE_ENV: "test", UNC_DB_MIGRATE_TEST_LOCK_BARRIER: secondBarrier });
      await until(
        async () =>
          (
            await client.query(
              `SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name='unc-migrate' AND wait_event='advisory' AND cardinality(pg_blocking_pids(pid))>0`,
            )
          ).rowCount === 1,
      );
      expect(await exists(`${secondBarrier}.ready`)).toBe(false);
      expect(await journalTable()).toBeNull();
      await writeFile(`${firstBarrier}.release`, "go");
      expect((await first.done).code).toBe(0);
      await until(() => exists(`${secondBarrier}.ready`));
      const ledger = await journal();
      expect(ledger.map((row) => row.name)).toEqual(migrations);
      await writeFile(`${secondBarrier}.release`, "go");
      expect((await second.done).code).toBe(0);
      expect(await journal()).toEqual(ledger);
    } finally {
      await writeFile(`${firstBarrier}.release`, "cleanup");
      await writeFile(`${secondBarrier}.release`, "cleanup");
      await first.done;
      if (second) await second.done;
    }
  }, 120_000);

  it("prints the redacted PostgreSQL cause when a migration statement fails", async () => {
    await client.query("CREATE TABLE users (synthetic text)");
    const result = await cli(MASTER, {}, true).done;
    expect(result.code, result.output).toBe(1);
    expect(result.stderr).toContain(
      'Database migration failed: relation "users" already exists (SQLSTATE 42P07)',
    );
    expect(result.output).not.toContain("Failed query");
    expect(
      (await client.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows,
    ).toEqual([{ n: 0 }]);
  }, 120_000);
});

describePostgres("queue-free schema bootstrap", () => {
  it("installs loop invalidation from schema-only tables without a migration journal", async () => {
    const env = await createPostgresTestEnv({
      label: "queue_free_bootstrap",
      schema: { kind: "app" },
    });
    try {
      expect(
        await env.readCommitted(
          "SELECT to_regclass('queues') AS queues, to_regclass('task_scheduler_claims') AS claims, to_regclass('drizzle.__drizzle_migrations') AS journal",
        ),
      ).toEqual([{ queues: null, claims: null, journal: null }]);
      const bootstrap = await env.session("schema-only bootstrap");
      await bootstrap.db.execute(sql.raw(LOOP_SEED_INVALIDATION_SQL));
      await bootstrap.db.execute(sql.raw(LOOP_SEED_INVALIDATION_SQL));
    } finally {
      await env.destroy();
    }
  }, 180_000);
});
