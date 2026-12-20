import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { repositoryServingRuntimeSql } from "@/server/runtime/repository-reach";
import { selectRuntimeForProviderOp } from "@/server/engine/runtime-pinning";
import { runtimeDispatchRefusal } from "@/server/git/runtime-required";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { UserCredentialChangedError } from "@/server/git/user-credential-fence";
import {
  accountIntegrationProjects,
  accountIntegrations,
  credentialAccounts,
  externalFailureCauses,
  projects,
  runtimes,
  taskEffects,
  tasks,
  users,
} from "@/server/db/schema";
import {
  assertRemoteCredential,
  createRemoteProvider,
  prepareRemoteCredential,
} from "@/server/git/remote-credentials";
import { encryptAppSecret } from "@/server/app-secrets";
import { credentialAccountTokenRef } from "@/server/app-secrets/credential-accounts";
import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { requireRemoteSelection, type RemoteRef } from "@/server/git/remote-connection";
import {
  RuntimeRequiredError,
  createGitlabHostProvider,
  createForgeUserLookupProvider,
} from "@/server/git/provider";
import {
  CommandAckLostError,
  CommandNotDispatchedError,
  registerStubRuntimeSocket,
} from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  REPOSITORY_BOUND_PROVISION_CAPABILITIES,
  providerOpResultSchemas,
  type ProviderOpResult,
} from "@/server/runtime/protocol";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { gitTokenBinding } from "@/lib/sealed-secret";
import {
  createTestDatabase,
  destroyTestDatabase,
  instrumentPgliteStatements,
  type TestDb,
} from "../helpers/db";
import { openTestSecret, seedAccount, seedTestGitPat, sealTestSecret } from "../helpers/secrets";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { attachFixtureRepository } from "../helpers/fixtures";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import {
  assertEffectExternalOperation,
  prepareEffectExternalOperation,
  runEffectExternalOperation,
  withExternalEffect,
} from "@/server/task-state/effects/external";
import { externalEffectKeysSql } from "@/server/task-state/effects/external-selection";

vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
const ACCOUNT = "provider-account";
const PROJECT = "provider-project";
const TASK = "provider-task";
const REPO = "https://github.com/a/b";
const PIN = "runtime-z";
const FALLBACK = "runtime-a";
const DEDICATED = "runtime-0-dedicated";
let ref: RemoteRef;
let pat: string;
let result: ProviderOpResult = { ok: true, value: { exists: true } };

beforeAll(async () => {
  ({ db, pglite } = await createTestDatabase());
  await seedAccount(db, { id: ACCOUNT, slug: ACCOUNT });
  await seedAccount(db, { id: "foreign", slug: "foreign" });
  await db.insert(projects).values({ id: PROJECT, accountId: ACCOUNT, slug: "product" });
  const remote = await attachFixtureRepository(
    db,
    { accountId: ACCOUNT, projectId: PROJECT },
    { repoUrl: REPO, forgeRepoId: "7" },
  );
  ref = { accountId: ACCOUNT, projectId: PROJECT, remoteId: remote.id };
  pat = await seedTestGitPat(db, {
    accountId: ACCOUNT,
    gitProvider: "github",
    origin: remote.origin,
    repositories: [remote],
    projectIds: [PROJECT],
  });
  for (const id of [PIN, FALLBACK]) await createTestRuntime(db, { id, accountId: ACCOUNT });
  await createTestRuntime(db, { id: "runtime-foreign", accountId: "foreign" });
  await db
    .insert(users)
    .values({ id: "provider-user", name: "Member", email: "provider-member@example.test" });
  await createTestRuntime(db, {
    id: DEDICATED,
    accountId: ACCOUNT,
    assigneeUserId: "provider-user",
  });
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: TASK,
      projectId: PROJECT,
      number: 1,
      title: "Provider task",
      slug: "provider-task",
      content: "",
      createdBy: "provider-user",
      runtimeId: PIN,
      remoteId: ref.remoteId,
      baseBranch: "main",
      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: "provider-create",
    ingress: "browser",
    receipt: { scope: "project", scopeId: PROJECT },
  });
});
afterAll(async () => {
  await destroyTestDatabase(pglite);
});
afterEach(() => {
  vi.restoreAllMocks();
});
beforeEach(async () => {
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    const ack = await acceptRuntimeCommand(...args);
    if (args[1].type !== "ProviderOp") throw new Error("Expected ProviderOp");
    return { ...ack, result: providerOpResultSchemas[args[1].op.type].parse(result) };
  });
  result = { ok: true, value: { exists: true } };
  await db.update(runtimes).set({ status: "disconnected" });
  await db.update(tasks).set({ runtimeId: PIN }).where(eq(tasks.id, TASK));
  for (const runtimeId of [PIN, FALLBACK])
    await connectTestRuntime(db, runtimeId, {
      session: registerStubRuntimeSocket(runtimeId, REPOSITORY_BOUND_PROVISION_CAPABILITIES),
    });
});

async function repositoryReader(options?: { deadlineAt?: number; signal?: AbortSignal }) {
  const { anchor } = await requireRemoteSelection(db, ref);
  return createRemoteProvider(db, ref, anchor, options);
}

/** A fresh stub socket for the runtime advertising exactly these capabilities. */
async function reconnectWith(runtimeId: string, capabilities: string[]) {
  await connectTestRuntime(db, runtimeId, {
    session: registerStubRuntimeSocket(runtimeId, capabilities),
  });
}

describe("runtime provider selection", () => {
  it("prefers a connected account-serving pin without changing it", async () => {
    expect((await selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK })).id).toBe(
      PIN,
    );
    expect((await db.select().from(tasks).where(eq(tasks.id, TASK)))[0]?.runtimeId).toBe(PIN);
  });
  it("falls back while the pin is offline and leaves the pin unchanged", async () => {
    await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, PIN));
    expect((await selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK })).id).toBe(
      FALLBACK,
    );
    expect((await db.select().from(tasks).where(eq(tasks.id, TASK)))[0]?.runtimeId).toBe(PIN);
  });
  it("refuses the wrong account even when its runtime is connected and pinned", async () => {
    await db.update(runtimes).set({ status: "disconnected" });
    await connectTestRuntime(db, "runtime-foreign");
    await db.update(tasks).set({ runtimeId: "runtime-foreign" }).where(eq(tasks.id, TASK));
    await expect(
      selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK }),
    ).rejects.toBeInstanceOf(RuntimeRequiredError);
  });
  it("prefers Shared for account work and an eligible live Dedicated pin for task work", async () => {
    await connectTestRuntime(db, DEDICATED);
    const sqlElection = async (pin: string | null) => {
      const result = await db.execute<{ id: string }>(
        sql`SELECT ${repositoryServingRuntimeSql(sql`${ACCOUNT}`, pin === null ? null : sql`${pin}`)} AS id`,
      );
      return result.rows[0]?.id;
    };

    expect((await selectRuntimeForProviderOp(db, { accountId: ACCOUNT })).id).toBe(FALLBACK);
    expect(await sqlElection(null)).toBe(FALLBACK);

    await db.update(tasks).set({ runtimeId: DEDICATED }).where(eq(tasks.id, TASK));
    expect((await selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK })).id).toBe(
      DEDICATED,
    );
    expect(await sqlElection(DEDICATED)).toBe(DEDICATED);

    await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, DEDICATED));
    expect((await selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK })).id).toBe(
      FALLBACK,
    );
    expect(await sqlElection(DEDICATED)).toBe(FALLBACK);
  });
  it("falls back from a connected pin owned by another replica", async () => {
    await connectTestRuntime(db, PIN, { localReady: false });
    expect((await selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK })).id).toBe(
      FALLBACK,
    );
    await connectTestRuntime(db, FALLBACK, { localReady: false });
    await expect(
      selectRuntimeForProviderOp(db, { accountId: ACCOUNT, taskId: TASK }),
    ).rejects.toBeInstanceOf(RuntimeRequiredError);
  });
  it("rejects stale connection leases", async () => {
    await db.update(runtimes).set({ connectionLeaseAt: new Date(0) });
    await expect(selectRuntimeForProviderOp(db, { accountId: ACCOUNT })).rejects.toThrow(
      "Connect a runtime to reach the repository.",
    );
  });
});

describe("runtime dispatch guard", () => {
  const RT = { id: "rt-1", name: "laptop" };
  const holds = {
    connected: () => Promise.resolve(true),
    sessionReady: () => true,
    servesAccount: () => Promise.resolve(true),
  };
  it.each([
    ["removed", undefined, holds, "Runtime rt-1 was removed before the repository operation ran."],
    [
      "offline",
      RT,
      { ...holds, connected: () => Promise.resolve(false) },
      "Runtime laptop is offline. Reconnect it to reach the repository.",
    ],
    [
      "session superseded",
      RT,
      { ...holds, sessionReady: () => false },
      "Runtime laptop reconnected while the repository operation was dispatched; its session was superseded. Retry.",
    ],
    [
      "account no longer served",
      RT,
      { ...holds, servesAccount: () => Promise.resolve(false) },
      "Runtime laptop no longer serves this organization, so it cannot reach the repository.",
    ],
  ])("names the %s guard", async (_case, runtime, checks, message) => {
    const refusal = await runtimeDispatchRefusal(runtime, "rt-1", checks);
    expect(refusal).toBeInstanceOf(RuntimeRequiredError);
    expect(refusal?.message).toBe(message);
  });
  it("passes when every guard holds", async () => {
    expect(await runtimeDispatchRefusal(RT, "rt-1", holds)).toBeNull();
  });
});

describe("Forge user lookup host provider", () => {
  async function lookup(provider: "github" | "gitlab") {
    const host = provider === "github" ? "github.com" : "gitlab.example.test";
    const { envelope } = await sealTestSecret(
      db,
      ACCOUNT,
      "lookup-token",
      gitTokenBinding(`https://${host}`),
    );
    return createForgeUserLookupProvider(db, {
      accountId: ACCOUNT,
      provider,
      host,
      credential: {
        envelope,
        authScheme: provider === "github" ? "github_token" : "gitlab_private_token",
        principal: provider === "github" ? "github_app" : "gitlab_bot",
        expiresAt: null,
        coverageFence: null,
        authority: null,
      },
    });
  }
  it.each(["github", "gitlab"] as const)(
    "dispatches %s lookup without repository preflight",
    async (provider) => {
      await reconnectWith(FALLBACK, []);
      result = { ok: true, value: { userId: "42", login: "Robot[bot]" } };
      expect(await (await lookup(provider)).resolveUser("robot[bot]")).toEqual({
        userId: "42",
        login: "Robot[bot]",
      });
      const [call] = vi.mocked(sendRuntimeCommand).mock.calls;
      expect(call?.[0]).toBe(FALLBACK);
      expect(call?.[1]).toMatchObject({
        type: "ProviderOp",
        provider,
        repoUrl: provider === "github" ? "https://github.com" : "https://gitlab.example.test",
        op: { type: "resolveUser", login: "robot[bot]" },
      });

      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
    },
  );
});

describe("GitLab host provider", () => {
  async function hostProvider() {
    const { envelope } = await sealTestSecret(
      db,
      ACCOUNT,
      "bot-token",
      gitTokenBinding("https://gitlab.example.test"),
    );
    return createGitlabHostProvider(db, {
      accountId: ACCOUNT,
      host: "gitlab.example.test",
      credential: {
        envelope,
        authScheme: "gitlab_private_token",
        principal: "gitlab_bot",
        expiresAt: null,
        coverageFence: null,
        authority: null,
      },
    });
  }

  it("dispatches a host-scoped lookup", async () => {
    await reconnectWith(FALLBACK, []);
    result = {
      ok: true,
      value: { id: "42", pathWithNamespace: "team/app", defaultBranch: "main" },
    };
    await expect((await hostProvider()).gitlabProjectLookup("team/app")).resolves.toEqual({
      id: "42",
      pathWithNamespace: "team/app",
      defaultBranch: "main",
    });
    const [call] = vi.mocked(sendRuntimeCommand).mock.calls;
    expect(call?.[0]).toBe(FALLBACK);
    expect(call?.[1]).toMatchObject({
      type: "ProviderOp",
      provider: "gitlab",
      repoUrl: "https://gitlab.example.test",
      authScheme: "gitlab_private_token",
      op: { type: "gitlabProjectLookup", path: "team/app" },
    });
  });
});

describe("forge item provider operations", () => {
  it.each(["listForgeItems", "readForgeItem"] as const)(
    "dispatches forge item operation %s",
    async (op) => {
      const git = await repositoryReader();
      const run = () =>
        op === "listForgeItems"
          ? git.listForgeItems({ targetKind: "issue", state: "open" })
          : git.readForgeItem({
              targetKind: "issue",
              number: 13,
              includeConversation: true,
              allowConfidential: false,
            });
      result =
        op === "listForgeItems"
          ? { ok: true, value: { items: [] } }
          : { ok: false, error: { class: "not_found", message: "Missing", httpStatus: 404 } };
      if (op === "listForgeItems") await expect(run()).resolves.toEqual({ items: [] });
      else await expect(run()).rejects.toMatchObject({ errorClass: "not_found" });
      const sent = vi.mocked(sendRuntimeCommand).mock.lastCall;
      expect(sent?.[0]).toBe(FALLBACK);
      expect(sent?.[1]).toMatchObject({
        type: "ProviderOp",
        op: { type: op, expectedRepositoryId: "7" },
      });

      vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
        new CommandNotDispatchedError("Socket lost", {
          missingCapabilities: [],
        }),
      );
      await expect(run()).rejects.toMatchObject({
        name: "RuntimeRequiredError",
      });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
    },
  );
  it("cannot expand attached item reads to confidential or recovery targets", async () => {
    const git = await repositoryReader();
    await expect(
      git.readForgeItem({
        targetKind: "issue",
        number: 13,
        includeConversation: true,
        allowConfidential: true,
      }),
    ).rejects.toThrow(CoverageChangedError);
    const recoveryRead = {
      targetKind: "pr",
      state: "open",
      recoveryBranch: "existing",
    } as const;
    await expect(git.listForgeItems(recoveryRead)).rejects.toThrow(CoverageChangedError);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("refuses an older socket without permission to run exact repository reads", async () => {
    for (const runtimeId of [PIN, FALLBACK]) await reconnectWith(runtimeId, []);
    const git = await repositoryReader();
    await expect(git.listForgeItems({ targetKind: "issue", state: "open" })).rejects.toBeInstanceOf(
      RuntimeRequiredError,
    );
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });
});

describe("linked-user exact push credentials", () => {
  it.each(["relink", "revoke"] as const)(
    "separates the user transport token from the automation probe and fences %s",
    async (change) => {
      const link = { userId: "provider-user", providerId: "github", accountId: "42" };
      const id = randomUUID();
      const grant = { accountId: ACCOUNT, accountIntegrationId: pat, projectId: PROJECT };
      await db.insert(credentialAccounts).values({
        ...link,
        id,
        forgeLogin: "writer",
        oauthClientId: "fixture-client",
        accessToken: encryptAppSecret(
          credentialAccountTokenRef("access_token_ciphertext", link),
          "fixture-linked-user-token",
        ),
        accessTokenExpiresAt: new Date(Date.now() + 3600_000),
      });
      vi.spyOn(getForgeTokenMinter(), "resolveOAuthClient").mockResolvedValue({
        provider: "github",
        clientId: "fixture-client",
      });
      try {
        result = { ok: true, value: { allowed: true } };
        const prepared = await prepareRemoteCredential(db, ref, "push", { userId: link.userId });
        expect(prepared.credential.principal).toBe(`user:${id}`);
        expect(prepared.anchor.integrationId).toBe(pat);
        expect(prepared.credential.envelope.bind).toEqual(gitTokenBinding(REPO));
        expect(await openTestSecret(db, ACCOUNT, prepared.credential.envelope)).toBe(
          "fixture-linked-user-token",
        );
        const command = vi.mocked(sendRuntimeCommand).mock.lastCall?.[1];
        expect(command).toMatchObject({
          type: "ProviderOp",
          repoUrl: REPO,
          op: {
            type: "checkUserPushAccess",
            userId: "42",
            login: "writer",
            expectedRepositoryId: "7",
          },
        });
        if (command?.type !== "ProviderOp") throw new Error("Missing automation permission probe");
        expect(await openTestSecret(db, ACCOUNT, command.token)).toBe("fixture-repo-token");
        const fetched = await prepareRemoteCredential(db, ref, "fetch", { userId: link.userId });
        expect(fetched.credential.principal).toBe("pat");
        if (change === "relink")
          await db
            .update(credentialAccounts)
            .set({ forgeLogin: "other" })
            .where(eq(credentialAccounts.id, id));
        else
          await db
            .delete(accountIntegrationProjects)
            .where(eq(accountIntegrationProjects.accountIntegrationId, pat));
        await expect(db.transaction((tx) => assertRemoteCredential(tx, prepared))).rejects.toThrow(
          change === "relink" ? UserCredentialChangedError : CoverageChangedError,
        );
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      } finally {
        await db.delete(credentialAccounts).where(eq(credentialAccounts.id, id));
        await db.insert(accountIntegrationProjects).values(grant).onConflictDoNothing();
      }
    },
  );
});

async function withNativeClock(
  test: (clock: { now: () => number; advance: (ms: number) => void }) => Promise<void>,
) {
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    await test({
      now: () => now,
      advance: (ms) => {
        now += ms;
      },
    });
  } finally {
    clock.mockRestore();
  }
}

function expectProviderBudget(index: number, deadlineMs: number) {
  const call = vi.mocked(sendRuntimeCommand).mock.calls[index];
  expect(call?.[1]).toMatchObject({ type: "ProviderOp", deadlineMs });
  expect(call?.[2]).toBe(deadlineMs + 5_000);
}

describe("exact repository provider dispatch", () => {
  it("sends a sealed account PAT and immutable repository witness in its read budget", async () => {
    await withNativeClock(async () => {
      const git = await repositoryReader();
      expect(await git.checkBranch("feature")).toEqual({ exists: true });
      expectProviderBudget(0, 20_000);
      const [id, command] = vi.mocked(sendRuntimeCommand).mock.calls[0] ?? [];
      expect(id).toBe(FALLBACK);
      expect(command).toMatchObject({
        authScheme: "github_token",
        type: "ProviderOp",
        provider: "github",
        repoUrl: REPO,
        op: { type: "checkBranch", branch: "feature", expectedRepositoryId: "7" },
        token: { v: 2, bind: gitTokenBinding(REPO) },
      });
      expect(JSON.stringify(command)).not.toContain("fixture-repo-token");
    });
  });

  it("bounds a repository read by its caller deadline", async () => {
    await withNativeClock(async () => {
      const git = await repositoryReader({ deadlineAt: Date.now() + 10_000 });
      await expect(git.checkBranch("feature")).resolves.toEqual({ exists: true });
      expectProviderBudget(0, 10_000);
    });
  });

  it("does not dispatch an aborted read", async () => {
    const controller = new AbortController();
    const git = await repositoryReader({ signal: controller.signal });
    controller.abort(new Error("cancelled"));
    await expect(git.checkBranch("main")).rejects.toThrow("cancelled");
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("rechecks the runtime session at dispatch", async () => {
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, args[0]));
      return acceptRuntimeCommand(...args);
    });
    await expect((await repositoryReader()).checkBranch("main")).rejects.toBeInstanceOf(
      RuntimeRequiredError,
    );
  });

  it("does not retry a read with lost ACK or leak provider detail into the user message", async () => {
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      await acceptRuntimeCommand(...args);
      throw new CommandAckLostError({
        runtimeId: args[0],
        commandId: "lost",
        commandType: "ProviderOp",
        dispatchedAt: new Date(),
        message: "provider returned a confidential diagnostic",
      });
    });
    await expect((await repositoryReader()).checkBranch("main")).rejects.toMatchObject({
      errorClass: "transient",
      message: "Repository operation outcome is unconfirmed",
    });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed result envelopes", async () => {
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => ({
      ...(await acceptRuntimeCommand(...args)),
      result: { ok: true, value: { exists: "not-a-boolean" } },
    }));
    await expect((await repositoryReader()).checkBranch("main")).rejects.toThrow(
      "invalid repository result",
    );
  });

  it("does not reselect after the captured account PAT loses its exact grant", async () => {
    const git = await repositoryReader();
    const grant = { accountId: ACCOUNT, accountIntegrationId: pat, projectId: PROJECT };
    await db
      .delete(accountIntegrationProjects)
      .where(eq(accountIntegrationProjects.accountIntegrationId, pat));
    try {
      await expect(git.checkBranch("main")).rejects.toThrow(CoverageChangedError);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await db.insert(accountIntegrationProjects).values(grant);
    }
  });

  it("blocks a stale grant at the physical send fence even after preparing the command", async () => {
    const grant = { accountId: ACCOUNT, accountIntegrationId: pat, projectId: PROJECT };
    const physical = vi.fn();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      await db
        .delete(accountIntegrationProjects)
        .where(eq(accountIntegrationProjects.accountIntegrationId, pat));
      return acceptRuntimeCommand(...args).then((ack) => {
        physical();
        return ack;
      });
    });
    try {
      await expect((await repositoryReader()).checkBranch("main")).rejects.toThrow(
        CoverageChangedError,
      );
      expect(physical).not.toHaveBeenCalled();
    } finally {
      await db.insert(accountIntegrationProjects).values(grant).onConflictDoNothing();
    }
  });
});

describe("exact Forge permission-read dispatch", () => {
  it("binds the collaborator read to the repository and does not retry a lost ACK", async () => {
    result = { ok: true, value: { permission: "write", userId: "42" } };
    const git = await repositoryReader();
    await expect(
      git.getCollaboratorPermission({ login: "reviewer", userId: "42" }),
    ).resolves.toEqual({
      permission: "write",
      userId: "42",
    });
    expect(vi.mocked(sendRuntimeCommand).mock.lastCall?.[1]).toMatchObject({
      type: "ProviderOp",
      op: { type: "getCollaboratorPermission", expectedRepositoryId: "7" },
    });

    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      await acceptRuntimeCommand(...args);
      throw new CommandAckLostError({
        runtimeId: args[0],
        commandId: "lost",
        commandType: "ProviderOp",
        dispatchedAt: new Date(),
        message: "provider read lost",
      });
    });
    await expect(
      git.getCollaboratorPermission({ login: "reviewer", userId: "42" }),
    ).rejects.toMatchObject({
      errorClass: "transient",
      message: "Repository operation outcome is unconfirmed",
    });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
  });
});

describe("pinned commit effect admission", () => {
  it.each([false, true])(
    "observes its exact recorded key once across wrappers (reset=%s)",
    async (reset) => {
      const [effect] = await db
        .insert(taskEffects)
        .values({
          id: randomUUID(),
          taskId: TASK,
          effectKind: "commit_artifact_reconcile",
          originCycle: 0,
          payload: {
            repository: {
              verifiedOwner: {
                provider: "github",
                forgeOrigin: "https://github.com",
                repositoryId: "7",
              },
            },
            pinned: { credentialKey: "pat:exact-commit-owner" },
          },
          target: randomUUID(),
          state: "leased",
          leaseToken: randomUUID(),
          leaseExpiresAt: new Date(Date.now() + 60_000),
          attemptState: "claimed",
        })
        .returning();
      if (!effect) throw new Error("Missing leased commit reconciliation");
      const op = "ListBranchCommits";
      let causeId: string | null = null;
      if (reset) {
        const { rows } = await db.execute<{
          account_id: string;
          system: "git";
          scope_key: string;
          work_kind: string;
          credential_key: string;
        }>(externalEffectKeysSql(sql`${effect.id}`, op));
        const key = rows[0];
        if (!key) throw new Error("Missing exact pinned retry key");
        causeId = randomUUID();
        await db.insert(externalFailureCauses).values({
          id: causeId,
          accountId: key.account_id,
          system: key.system,
          scopeKey: key.scope_key,
          workKind: key.work_kind,
          credentialKey: key.credential_key,
          resetAt: new Date(),
          episode: 2,
        });
      }
      const counter = createSqlStatementCounter();
      const stop = instrumentPgliteStatements(pglite, counter);
      const send = vi.fn(() => Promise.resolve("checked"));
      try {
        await withExternalEffect(db, effect, async () => {
          await Promise.all([assertEffectExternalOperation(op), assertEffectExternalOperation(op)]);
          const admission = await prepareEffectExternalOperation(op);
          expect(admission).toMatchObject({
            projectId: PROJECT,
            blocked: false,
            observedFailure: false,
            key: {
              workKind: "commit_artifact_reconcile:ListBranchCommits",
              credentialKey: "pat:exact-commit-owner",
            },
          });
          expect(await runEffectExternalOperation(op, null, send)).toBe("checked");
          expect(await runEffectExternalOperation(op, null, send)).toBe("checked");
          expect(send).toHaveBeenCalledTimes(2);
        });
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
          savepoints: 0,
        });
      } finally {
        stop();
        if (causeId)
          await db.delete(externalFailureCauses).where(eq(externalFailureCauses.id, causeId));
        await db.delete(taskEffects).where(eq(taskEffects.id, effect.id));
      }
    },
  );
});

describe("exact GitHub App reissue", () => {
  const app = "provider-app";
  beforeEach(async () => {
    await db.insert(accountIntegrations).values({
      id: app,
      accountId: ACCOUNT,
      provider: "github_app",
      externalId: "4242",
      displayName: "Provider fixture",
      accessMode: "all_projects",
      config: {
        targetLogin: "a",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: "provider-user",
        coverageSyncedAt: new Date().toISOString(),
        capabilities: {
          events: null,
          appPermissions: null,
          permissions: { contents: "write", workflows: "write", metadata: "read", issues: "write" },
          checkedAt: new Date().toISOString(),
        },
      },
      coverage: [{ repoId: "7", fullName: "a/b", key: "a/b" }],
    });
  });
  afterEach(async () => {
    await db.delete(accountIntegrations).where(eq(accountIntegrations.id, app));
  });

  it.each([false, true])(
    "keeps the original installation, operation and deadline after 401 (revoked=%s)",
    async (revoke) => {
      const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
        token: "synthetic-installation-token",
        expiresAt: new Date(Date.now() + 3_600_000),
        repositorySelection: "selected",
        repositoryIds: [7],
        permissions: { issues: "read", metadata: "read" },
      });
      await withNativeClock(async ({ now, advance }) => {
        const git = await repositoryReader({ deadlineAt: now() + 10_000 });
        const read = () => git.listForgeItems({ targetKind: "issue", state: "open" });
        result = { ok: true, value: { items: [] } };
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          const ack = await acceptRuntimeCommand(...args);
          advance(2_000);
          if (revoke)
            await db
              .update(accountIntegrations)
              .set({ accessRevision: 1 })
              .where(eq(accountIntegrations.id, app));
          return {
            ...ack,
            result: {
              ok: false,
              error: {
                class: "unauthorized",
                message: "Expired installation token",
                httpStatus: 401,
              },
            },
          };
        });

        if (revoke) await expect(read()).rejects.toThrow(CoverageChangedError);
        else {
          await expect(read()).resolves.toEqual({ items: [] });
          expectProviderBudget(1, 8_000);
          const commands = vi
            .mocked(sendRuntimeCommand)
            .mock.calls.map(([, cmd]) => cmd)
            .filter((cmd) => cmd.type === "ProviderOp");
          expect(commands[0]?.token).not.toEqual(commands[1]?.token);
        }

        expectProviderBudget(0, 10_000);
        expect(sendRuntimeCommand).toHaveBeenCalledTimes(revoke ? 1 : 2);
        expect(mint.mock.calls).toHaveLength(revoke ? 1 : 2);
        for (const [index, call] of mint.mock.calls.entries()) {
          expect(call).toMatchObject([
            4242,
            {
              binding: { accountId: ACCOUNT, integrationId: app, epoch: 0 },
              repositoryIds: [7],
              permissions: { issues: "read", metadata: "read" },
              fresh: index > 0,
            },
          ]);
        }
      });
    },
  );
});
