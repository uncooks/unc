import { patSecretTimestamp } from "@/server/git/pat-storage";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setTestDb } from "@/server/db/client";
import { parseGitlabBotConfig } from "@/server/git/gitlab-bot/config";
import { setGitlabHostOpsForTests } from "@/server/git/gitlab-bot/host-ops";
import { refreshGitlabBot, removeGitlabBot } from "@/server/git/gitlab-bot/lifecycle";
import { readProjectRemote } from "@/server/git/project-remotes";
import { GitProviderError } from "@/server/git/errors";
import { putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { consumeRemoteHookChanges } from "@/server/git/remote-hook-jobs";
import { accountIntegrations, integrationChangeEvents, secrets } from "@/server/db/schema";
import { CONNECTION_CHANGED_MESSAGE } from "@/server/git/coverage-changed-error";
import { createRemoteProvider } from "@/server/git/remote-credentials";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  providerOpResultSchemas,
  REPOSITORY_BOUND_BRANCHES_CAPABILITY,
  RUNTIME_PROTOCOL_VERSION,
} from "@/server/runtime/protocol";
import { attachFixtureRepository, scaffoldTask } from "../helpers/fixtures";
import {
  fakeBotUser,
  installFakeGitlabHost,
  sealBotToken,
  seedGitlabBot,
} from "../helpers/fake-gitlab-bot";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

vi.mock("@/server/runtime/connection", async (original) => {
  const actual = await original<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual);
});
vi.mock("@/server/runtime/commands", async (original) => {
  const actual = await original<typeof import("@/server/runtime/commands")>();
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

const HOST = "gitlab.example";
const REPO = `https://${HOST}/team/app`;

/**
 * A bot credential carries the bot row's revisions. Refresh, Remove and a grant
 * revocation lock the row FOR UPDATE and bump or delete it. Dispatch refuses
 * contention without sending, then refuses the stale generation on retry. Two refreshes
 * serialize on the row and the `refreshSeq` fence. Two change consumers never
 * claim the same event.
 */
describePostgres("GitLab bot coverage concurrency", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let holder: PostgresSession;
  let sent: string[];

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "gitlab_bot_coverage", schema: { kind: "app" } });
    seed = await env.session("fixture");
    first = await env.session("dispatcher");
    second = await env.session("bot writer");
    holder = await env.session("bot row holder");
    setTestDb(seed.db);
    sent = [];
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      await runSendBoundary(args, () => {
        sent.push(command.type);
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
        result: providerOpResultSchemas.checkBranch.parse({ ok: true, value: { exists: true } }),
      };
    });
  }, 120_000);

  afterEach(async () => {
    setGitlabHostOpsForTests(null);
    setTestDb(null);
    await holder.query("ROLLBACK");
    await env.destroy();
  });

  /** A GitLab project covered by a Developer bot, with a connected account runtime. */
  async function fixture(grants = false) {
    const s = await scaffoldTask(seed.db, {
      withWorker: false,
      coordinatorState: "idle",
      repository: false,
    });
    const remote = await attachFixtureRepository(seed.db, s, { repoUrl: REPO, forgeRepoId: "77" });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, [REPOSITORY_BOUND_BRANCHES_CAPABILITY]),
    });
    const botId = await seedGitlabBot(seed.db, {
      accountId: s.accountId,
      memberships: [{ kind: "group", path: "team", accessLevel: 30, membershipExpiresAt: null }],
      ...(grants ? { grants: [s.projectId] } : {}),
    });
    const [slot] = await seed.db
      .select({ secretId: secrets.id, updatedAt: patSecretTimestamp() })
      .from(secrets)
      .where(eq(secrets.scopeId, botId));
    const config = parseGitlabBotConfig((await botRow(botId))?.config ?? null);
    if (!slot || !config) throw new Error("Missing exact bot token generation");
    await seed.db
      .update(accountIntegrations)
      .set({ config: { ...config, writeEvidence: { ...slot, canPush: true } } })
      .where(eq(accountIntegrations.id, botId));
    const host = installFakeGitlabHost(
      fakeBotUser({
        userId: "901",
        username: "group_901_bot_x",
        memberships: [{ kind: "group", path: "team", accessLevel: 40, membershipExpiresAt: null }],
      }),
    );
    host.canPush = true;
    return { ...s, botId, remote };
  }

  async function holdBot(botId: string) {
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [botId]);
  }

  async function botRow(botId: string) {
    const [row] = await seed.db
      .select({
        config: accountIntegrations.config,
        lifecycleRevision: accountIntegrations.lifecycleRevision,
      })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, botId));
    return row;
  }

  it.each(["partial", "contention", "wrong-route", "replaced-slot"] as const)(
    "settles only exact GitLab bot observations independently of publication: %s",
    async (mode) => {
      const owner = await fixture();
      let scan: "observation" | "competitor" | "failure" = "observation";
      setGitlabHostOpsForTests(() => ({
        identity: () =>
          Promise.resolve({
            userId: "901",
            username: "group_901_bot_x",
            bot: true,
            tokenExpiresAt: null,
          }),
        coverage: () => {
          if (scan === "failure") throw new GitProviderError("Unavailable", 503, "transient");
          const memberships = [{ kind: "group" as const, path: "team", accessLevel: 40 }];
          if (scan === "competitor")
            return Promise.resolve({
              memberships,
              writeEvidence: { canPush: true, tokenExpiresAt: null },
            });
          const repositoryObservations = [
            {
              gitProvider: "gitlab" as const,
              repoId: "78",
              repoUrl: mode === "wrong-route" ? `https://${HOST}/Team/app` : REPO,
            },
          ];
          return mode === "contention"
            ? Promise.resolve({ memberships, repositoryObservations })
            : Promise.resolve({ denied: "transient" as const, repositoryObservations });
        },
        projects: () => Promise.resolve({ projects: [], nextCursor: null }),
        lookup: () => Promise.reject(new Error("Unexpected lookup")),
      }));
      const fetched = barrier();
      const release = barrier();
      const pending = refreshGitlabBot(first.db, {
        integrationId: owner.botId,
        hooks: {
          afterFetch: async () => {
            fetched.release();
            await release.wait;
          },
        },
      });
      const refused = expect(pending).rejects.toBeInstanceOf(GitProviderError);
      try {
        await fetched.wait;
        if (mode === "contention") {
          scan = "competitor";
          await refreshGitlabBot(second.db, { integrationId: owner.botId });
          scan = "failure";
        }
        if (mode === "replaced-slot") {
          const token = await sealBotToken(second.db, owner.accountId, HOST, "replacement");
          await second.db.transaction((tx) =>
            putSealedSecret(tx, {
              accountId: owner.accountId,
              scope: "account",
              scopeId: owner.botId,
              name: SECRET_NAMES.gitlabBotToken,
              ...token,
            }),
          );
        }
      } finally {
        release.release();
      }
      await refused;
      expect(parseGitlabBotConfig((await botRow(owner.botId))?.config ?? null)?.refreshSeq).toBe(
        mode === "contention" ? 1 : 0,
      );
      await removeGitlabBot(second.db, owner.botId);
      const row = await readProjectRemote(seed.db, { ...owner, id: owner.remote.id });
      expect(row?.repositoryConflictRevision).toEqual(
        mode === "partial" || mode === "contention" ? expect.any(String) : null,
      );
    },
  );

  it("a refresh that bumps the revision refuses a dispatch that resolved the old one", async () => {
    const f = await fixture();
    const provider = await createRemoteProvider(first.db, {
      accountId: f.accountId,
      projectId: f.projectId,
      remoteId: f.remote.id,
    });
    await holdBot(f.botId);
    const refresh = refreshGitlabBot(second.db, { integrationId: f.botId });
    expect(await env.waitUntilBlocked(second)).toContain(holder.pid);
    await expect(provider.checkBranch("main")).rejects.toThrow("busy, try again");
    await env.assertNotBlocked(first);
    expect(sent).toEqual([]);
    await holder.query("COMMIT");
    await expect(refresh).resolves.toMatchObject({ kind: "synced", changed: true });
    await expect(provider.checkBranch("main")).rejects.toThrow(CONNECTION_CHANGED_MESSAGE);
    expect(sent).toEqual([]);
    expect((await botRow(f.botId))?.lifecycleRevision).toBe(1);
  });

  it("a Remove refuses a dispatch that resolved the bot before it", async () => {
    const f = await fixture();
    const provider = await createRemoteProvider(first.db, {
      accountId: f.accountId,
      projectId: f.projectId,
      remoteId: f.remote.id,
    });
    await holdBot(f.botId);
    const removal = removeGitlabBot(second.db, f.botId);
    expect(await env.waitUntilBlocked(second)).toContain(holder.pid);
    await expect(provider.checkBranch("main")).rejects.toThrow("busy, try again");
    await env.assertNotBlocked(first);
    expect(sent).toEqual([]);
    await holder.query("COMMIT");
    await removal;
    await expect(provider.checkBranch("main")).rejects.toThrow(CONNECTION_CHANGED_MESSAGE);
    expect(sent).toEqual([]);
    expect(await botRow(f.botId)).toBeUndefined();
  });

  it("a grant revocation refuses a dispatch that resolved the grant before it", async () => {
    const f = await fixture(true);
    const provider = await createRemoteProvider(first.db, {
      accountId: f.accountId,
      projectId: f.projectId,
      remoteId: f.remote.id,
    });
    await holdBot(f.botId);
    await holder.query(
      "DELETE FROM account_integration_projects WHERE account_integration_id = $1 AND project_id = $2",
      [f.botId, f.projectId],
    );
    await holder.query(
      "UPDATE account_integrations SET access_revision = access_revision + 1 WHERE id = $1",
      [f.botId],
    );
    await expect(provider.checkBranch("main")).rejects.toThrow("busy, try again");
    await env.assertNotBlocked(first);
    expect(sent).toEqual([]);
    await holder.query("COMMIT");
    await expect(provider.checkBranch("main")).rejects.toThrow(CONNECTION_CHANGED_MESSAGE);
    expect(sent).toEqual([]);
  });

  it("two refreshes serialize on the row: one writes the change, the other retries on refreshSeq", async () => {
    const f = await fixture();
    await holdBot(f.botId);
    const refreshes = [first, second].map((session) =>
      refreshGitlabBot(session.db, { integrationId: f.botId }),
    );
    await env.waitUntilBlockedBy([first, second], holder);
    await holder.query("COMMIT");
    const outcomes = await Promise.all(refreshes);
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(["synced", "synced"]);
    expect(outcomes.map((outcome) => outcome.kind === "synced" && outcome.changed).sort()).toEqual([
      false,
      true,
    ]);
    const row = await botRow(f.botId);
    expect(parseGitlabBotConfig(row?.config)?.refreshSeq).toBe(2);
    expect(row?.lifecycleRevision).toBe(1);
    const events = await env.readCommitted<{ kind: string }>(
      "SELECT kind FROM integration_change_events WHERE integration_id = $1",
      [f.botId],
    );
    expect(events).toEqual([{ kind: "synced" }]);
  });

  it("a change consumer skips events another consumer holds", async () => {
    const f = await fixture();
    const event = (kind: "synced" | "removed") => ({
      accountId: f.accountId,
      integrationId: f.botId,
      provider: "gitlab_bot" as const,
      kind,
      lifecycleRevision: 0,
      accessRevision: null,
    });
    await seed.db.insert(integrationChangeEvents).values([event("synced"), event("synced")]);
    await holder.query("BEGIN");
    await holder.query(
      "SELECT id FROM integration_change_events WHERE provider = 'gitlab_bot' FOR UPDATE",
    );
    await seed.db.insert(integrationChangeEvents).values(event("removed"));
    const consumed = consumeRemoteHookChanges(first.db, 10);
    await expect(consumed).resolves.toBe(1);
    await env.assertNotBlocked(first);
    await holder.query("ROLLBACK");
    await expect(consumeRemoteHookChanges(second.db, 10)).resolves.toBe(2);
    const pending = await seed.db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM integration_change_events WHERE consumed_at IS NULL`,
    );
    expect(pending.rows[0]?.count).toBe(0);
  });
});
