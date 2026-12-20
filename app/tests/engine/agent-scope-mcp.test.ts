import { sessionAuthority } from "@/server/runtime/session-authority";
import {
  buildExecutionSpawnGitConfig,
  resolveStoredAgentExecutionTarget,
} from "@/server/engine/agent-execution-repo";
import { attachFixtureRepository } from "../helpers/fixtures";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { MCP_STDIO_CAPABILITY, SPAWN_CONTINUE_INPUT_CAPABILITY } from "@/server/runtime/protocol";
import { seedProjectGitToken, seedMcpSecrets, sealTestSecret } from "../helpers/secrets";
/**
 * Which project an agent's context comes from — MCP servers and prompt inputs
 * alike — when the agent is ADVISORY to a linked project.
 *
 * Two bugs are pinned here, both found from one report: a `backend` agent
 * scoped to `toonnation-backend` inside a `toon` collab task could not see the
 * `metabase` MCP server configured on the project it was actually working in.
 *
 *  1. every spawn site loaded the HOST project's servers, so a scoped agent got
 *     the superproject's tools and none of its own;
 *  2. the prompt's RULES block read `roles.scopeProjectId` live while its
 *     memories read the agent's immutable execution snapshot — and
 *     `role.update` writes that column with no invalidation fence, so editing a
 *     role moved a live agent's rules onto a project its checkout, memories and
 *     MCP session had never heard of.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  accountIntegrationProjects,
  accountIntegrations,
  agentRules,
  agents,
  memories,
  integrationOauthTokens,
  memoryKinds,
  projectLinks,
  projectModels,
  projects,
  roles,
  runtimes,
  taskChannels,
  MEMORY_VISIBILITY_ALL,
} from "@/server/db/schema";
import { agentScopeProjectId } from "@/server/engine/agent-scope";
import {
  loadAgentMcpServers,
  buildAgentMcpServers,
  loadAgentMcpConfig,
} from "@/server/engine/mcp-servers";
import { buildInitialPrompt, executeSpawnWorker } from "@/server/engine/lifecycle";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { newWireCommandId } from "@/server/runtime/command-id";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { hostExecutionTarget, scaffoldTask, scopedExecutionTarget } from "../helpers/fixtures";
import { mcpSecretBinding } from "@/lib/sealed-secret";
import * as secretStore from "@/server/kbs/secrets-store";
import { SECRET_NAMES } from "@/server/kbs/secrets-store";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import type { PGlite } from "@electric-sql/pglite";

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

let db: TestDb;
let pglite: PGlite;

beforeEach(async () => {
  process.env.VITEST = "true";
  vi.mocked(sendRuntimeCommand).mockClear();
  ({ db, pglite } = await createTestDatabase());
});

afterEach(async () => {
  await destroyTestDatabase(pglite);
});

/** A second project in the same account, linked from `sourceProjectId`. */
async function linkedProject(
  accountId: string,
  sourceProjectId: string,
  slug: string,
  opts?: { link?: boolean },
): Promise<string> {
  const id = ulid();
  await db.insert(projects).values({
    id,
    accountId,
    slug,
  });
  await attachFixtureRepository(
    db,
    { accountId: accountId, projectId: id },
    { repoUrl: `https://github.com/x/${slug}`, defaultBranch: "main", forgeRepoId: "123" },
  );
  await seedProjectGitToken(db, { accountId, projectId: id, plaintext: "t" });
  if (opts?.link !== false) {
    await db.insert(projectLinks).values({
      id: ulid(),
      accountId,
      sourceProjectId,
      targetProjectId: id,
    });
  }
  return id;
}

async function addServer(projectId: string, alias: string): Promise<string> {
  const id = ulid();
  const [project] = await db
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) throw new Error(`missing project ${projectId}`);
  await db.insert(accountIntegrations).values({
    id,
    accountId: project.accountId,
    provider: "mcp",
    mcpTransport: "http",
    accessMode: "selected_projects",
    displayName: alias,
    alias,
    url: `https://${alias}.example.com/mcp`,
    authType: "none",
  });
  await db.insert(accountIntegrationProjects).values({
    accountId: project.accountId,
    accountIntegrationId: id,
    projectId,
  });
  return id;
}

/** Point an agent's immutable snapshot at `projectId`, advisory or not. */
async function setExecutionRepo(
  agentId: number,
  projectId: string,
  readOnly: boolean,
): Promise<void> {
  await db
    .update(agents)
    .set({
      executionRepo: (await (readOnly ? scopedExecutionTarget : hostExecutionTarget)(db, projectId))
        .snapshot,
      executionProjectId: projectId,
    })
    .where(eq(agents.id, agentId));
}

describe("agentScopeProjectId", () => {
  it("reads the snapshot and nothing else", () => {
    expect(
      agentScopeProjectId({
        kind: "git",
        projectId: "p1",
        repoUrl: "u",
        defaultBranch: "main",
        gitProvider: "github",
        readOnly: true,
      }),
    ).toBe("p1");
    expect(agentScopeProjectId({ kind: "scratch", projectId: "p1", readOnly: false })).toBeNull();
    // A legacy row predating the snapshot migration is host-pinned by
    // definition — never the role's current scope.
    expect(agentScopeProjectId(null)).toBeNull();
  });
});

describe("loadAgentMcpServers", () => {
  it("gives a scoped agent its OWN project's servers and none of the host's", async () => {
    const s = await scaffoldTask(db);
    const backendId = await linkedProject(s.accountId, s.projectId, `be-${ulid().slice(0, 6)}`);
    await addServer(s.projectId, "host-tool");
    const metabase = await addServer(backendId, "metabase");
    await setExecutionRepo(s.coordinator.id, backendId, true);

    const servers = await loadAgentMcpServers(db, s.coordinator.id);
    expect(servers).toEqual([{ alias: "metabase", id: metabase }]);
    expect(
      (await loadAgentMcpConfig(db, s.coordinator.id, { refreshExpiring: true })).servers,
    ).toEqual(await buildAgentMcpServers(db, s.coordinator.id));
  });

  it("leaves an unscoped agent on the host's servers", async () => {
    const s = await scaffoldTask(db);
    const hostTool = await addServer(s.projectId, "host-tool");
    const backendId = await linkedProject(s.accountId, s.projectId, `be-${ulid().slice(0, 6)}`);
    await addServer(backendId, "metabase");
    await setExecutionRepo(s.coordinator.id, s.projectId, false);

    const servers = await loadAgentMcpServers(db, s.coordinator.id);
    expect(servers).toEqual([{ alias: "host-tool", id: hostTool }]);
  });

  it("withholds custom tools when the project link no longer authorizes the scope", async () => {
    const s = await scaffoldTask(db);
    await addServer(s.projectId, "host-tool");
    const orphanId = await linkedProject(s.accountId, s.projectId, `orphan-${ulid().slice(0, 6)}`, {
      link: false,
    });
    await addServer(orphanId, "metabase");
    await setExecutionRepo(s.coordinator.id, orphanId, true);

    const servers = await loadAgentMcpServers(db, s.coordinator.id);
    expect(servers).toEqual([]);
    expect(
      (await loadAgentMcpConfig(db, s.coordinator.id, { refreshExpiring: true })).servers,
    ).toEqual({});
  });
});

describe("direct MCP credentials", () => {
  it("projects sealed bearer and header envelopes without exposing refresh credentials", async () => {
    const s = await scaffoldTask(db);
    const id = await addServer(s.projectId, "private-tool");
    await db
      .update(accountIntegrations)
      .set({ authType: "bearer", url: "https://private-tool.example.com/mcp?tenant=one" })
      .where(eq(accountIntegrations.id, id));
    const sealed = await seedMcpSecrets(db, {
      accountId: s.accountId,
      integrationId: id,
      bearerToken: "bearer-sentinel",
      staticHeaders: { "X-Api-Key": "header-sentinel" },
      refreshToken: "refresh-sentinel",
    });
    const config = await loadAgentMcpConfig(db, s.coordinator.id);
    expect(config.mcpConfigRevision).toBeGreaterThan(0);
    expect(
      (await loadAgentMcpConfig(db, s.coordinator.id, { refreshExpiring: true })).servers,
    ).toEqual(config.servers);
    expect(config.servers["private-tool"]).toEqual({
      url: "https://private-tool.example.com/mcp?tenant=one",
      integrationId: id,
      auth: {
        bearer: sealed[SECRET_NAMES.mcpBearerToken]?.envelope,
        headers: { "X-Api-Key": sealed[SECRET_NAMES.mcpHeaderPrefix + "X-Api-Key"]?.envelope },
      },
    });
    for (const secret of ["bearer-sentinel", "header-sentinel", "refresh-sentinel"])
      expect(JSON.stringify(config)).not.toContain(secret);
    expect(JSON.stringify(config)).not.toContain(SECRET_NAMES.mcpOauthRefreshToken);
  });

  it("revalidates the whole authorized set after reading the final server", async () => {
    const s = await scaffoldTask(db);
    const first = await addServer(s.projectId, "first-tool");
    const last = await addServer(s.projectId, "last-tool");
    const readEnvelopes = secretStore.listEnvelopes;
    const read = vi.spyOn(secretStore, "listEnvelopes").mockImplementation(async (...args) => {
      const envelopes = await readEnvelopes(...args);
      if (args[2] === last)
        await db
          .delete(accountIntegrationProjects)
          .where(eq(accountIntegrationProjects.accountIntegrationId, first));
      return envelopes;
    });
    try {
      const config = await loadAgentMcpConfig(db, s.coordinator.id);
      expect(config.servers).toEqual({
        "last-tool": { url: "https://last-tool.example.com/mcp", integrationId: last },
      });
    } finally {
      read.mockRestore();
    }
  });

  it("refreshes an expiring token before spawn and sends its current credential revision", async () => {
    const s = await scaffoldTask(db);
    const id = await addServer(s.projectId, "oauth-tool");
    const url = "https://oauth-tool.example.com/mcp";
    await db
      .update(accountIntegrations)
      .set({ authType: "oauth", oauthClientId: "client" })
      .where(eq(accountIntegrations.id, id));
    await seedMcpSecrets(db, {
      accountId: s.accountId,
      integrationId: id,
      accessToken: "old-access",
      refreshToken: "old-refresh",
    });
    await db.insert(integrationOauthTokens).values({
      id: ulid(),
      accountId: s.accountId,
      provider: "mcp",
      accountIntegrationId: id,
      expiresAt: new Date(Date.now() + 60_000),
      credentialRevision: 7,
    });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(db, runtimeId);
    const access = await sealTestSecret(
      db,
      s.accountId,
      "new-access",
      mcpSecretBinding("mcp-oauth-access", url),
    );
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => ({
      ...(await acceptRuntimeCommand(...args)),
      result: { ok: true, value: { accessToken: access.envelope, refreshToken: null, expiresAt } },
    }));
    const config = await loadAgentMcpConfig(db, s.coordinator.id, { refreshExpiring: true });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    expect(config.servers["oauth-tool"]).toEqual({
      url,
      integrationId: id,
      auth: { oauthAccess: access.envelope, oauthExpiresAt: expiresAt, credentialRevision: 8 },
    });
    expect(await loadAgentMcpServers(db, s.coordinator.id)).toEqual([{ alias: "oauth-tool", id }]);
    await db
      .update(integrationOauthTokens)
      .set({ needsReauthAt: new Date() })
      .where(eq(integrationOauthTokens.accountIntegrationId, id));
    expect(await buildAgentMcpServers(db, s.coordinator.id)).toEqual({});
  });
});

describe("prompt inputs follow the snapshot, not the role", () => {
  /** A rule + a read-only memory on `projectId`, both findable by content. */
  async function seedContext(projectId: string, marker: string): Promise<void> {
    const kindId = ulid();
    await db.insert(memoryKinds).values({
      id: kindId,
      projectId,
      name: `${marker}-kind`,
      description: `${marker} KIND`,
    });
    await db.insert(memories).values({
      id: ulid(),
      projectId,
      seq: 1,
      kindId,
      description: `${marker} rule`,
      content: `${marker} MEMORY BODY`,
      readOnly: true,
      visibility: MEMORY_VISIBILITY_ALL,
    });
    await db.insert(agentRules).values({
      id: ulid(),
      projectId,
      name: `${marker}-rule`,
      content: `${marker} RULE BODY`,
      modelMatch: "",
      audienceMask: MEMORY_VISIBILITY_ALL,
      enabled: true,
      position: 1,
    });
  }

  it("does not move a host-snapshot agent's rules when its role is repointed", async () => {
    const s = await scaffoldTask(db, { withWorker: true });
    const otherId = await linkedProject(s.accountId, s.projectId, `other-${ulid().slice(0, 6)}`);
    await seedContext(s.projectId, "HOST");
    await seedContext(otherId, "OTHER");

    // The agent was born unscoped; somebody then repoints the role. No
    // invalidation fence fires, so this is the reachable case.
    await db.update(roles).set({ scopeProjectId: otherId }).where(eq(roles.id, s.workerRoleId));

    const prompt = await buildInitialPrompt(db, {
      wireName: "worker",
      taskId: s.taskId,
      projectId: s.projectId,
      roleId: s.workerRoleId,
      adapterType: "claude",
      executionTarget: await hostExecutionTarget(db, s.projectId),
    });

    expect(prompt).toContain("HOST RULE BODY");
    expect(prompt).toContain("HOST MEMORY BODY");
    // The whole point: rules used to follow the role here while memories did
    // not, so another project's instructions landed in this agent's prompt.
    expect(prompt).not.toContain("OTHER RULE BODY");
    expect(prompt).not.toContain("OTHER MEMORY BODY");
  });

  it("keeps a scoped agent on its snapshot's project after the role moves on", async () => {
    const s = await scaffoldTask(db, { withWorker: true });
    const frozenId = await linkedProject(s.accountId, s.projectId, `frozen-${ulid().slice(0, 6)}`);
    const movedId = await linkedProject(s.accountId, s.projectId, `moved-${ulid().slice(0, 6)}`);
    await seedContext(frozenId, "FROZEN");
    await seedContext(movedId, "MOVED");

    await db.update(roles).set({ scopeProjectId: movedId }).where(eq(roles.id, s.workerRoleId));

    const prompt = await buildInitialPrompt(db, {
      wireName: "worker",
      taskId: s.taskId,
      projectId: s.projectId,
      roleId: s.workerRoleId,
      adapterType: "claude",
      executionTarget: await scopedExecutionTarget(db, frozenId),
    });

    expect(prompt).toContain("FROZEN RULE BODY");
    expect(prompt).toContain("FROZEN MEMORY BODY");
    expect(prompt).not.toContain("MOVED RULE BODY");
    expect(prompt).not.toContain("MOVED MEMORY BODY");
  });
});

describe("the spawn command itself", () => {
  /**
   * The end-to-end claim the original report was about: what lands in the
   * agent's `.mcp.json`. `loadAgentMcpServers` being right is necessary but not
   * sufficient — this pins the one line in `executeSpawnWorker` that wires it
   * into the `SpawnAgent` payload.
   */
  async function spawnAndReadMcpConfig(
    s: Awaited<ReturnType<typeof scaffoldTask>>,
    capabilities: string[] = [],
    continueInput?: { text: string; triggeringEventId: string },
  ) {
    const { runtimeId } = await createTestRuntime(db, {
      accountId: s.accountId,
    });
    await db.update(runtimes).set({ capabilities }).where(eq(runtimes.id, runtimeId));
    // A continue rides only on an owned spawn attempt.
    const spawnIncarnationId = crypto.randomUUID();
    await db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: spawnIncarnationId, pid: null })
      .where(eq(agents.id, s.coordinator.id));
    const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    if (!agent) throw new Error("Missing coordinator");
    const session = await connectTestRuntime(db, runtimeId);
    const gitConfig = agent.executionRepo
      ? await buildExecutionSpawnGitConfig(db, await resolveStoredAgentExecutionTarget(db, agent), {
          worktree: (repo) => ({
            type: "Branch",
            parentBranch: repo.defaultBranch,
            branch: agent.branchName,
          }),
          user: undefined,
          actor: { userId: s.userId },
          wireName: agent.wireName,
        })
      : null;
    await executeSpawnWorker({
      gitConfig,
      spawnIncarnationId,
      authority: sessionAuthority(runtimeId, session.connectionId, session.activeConnectionSeq),
      db,
      coordinatorRuntimeId: runtimeId,
      workerAgentId: s.coordinator.id,
      executionGeneration: 0,
      initialPrompt: "prompt",
      mcpSessionToken: "test-jwt",
      adapterType: "claude",
      model: "opus",
      autoResumeOnQuota: false,
      ...(continueInput
        ? {
            spawnAttempt: {
              effectId: ulid(),
              taskId: s.taskId,
              agentId: s.coordinator.id,
              runtimeId,
              executionGeneration: 0,
              spawnIncarnationId,
              commandId: newWireCommandId(),
              originKey: "test",
              originCycle: 0,
              restartBudget: "none",
              continueInput,
            },
          }
        : {}),
    });
    const spawn = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.map(([, command]) => command)
      .filter((command) => command.type === "SpawnAgent")
      .at(-1);
    if (spawn?.type !== "SpawnAgent") throw new Error("no SpawnAgent command was sent");
    return spawn.mcpConfig.servers;
  }

  it.each([false, true])(
    "includes stdio at spawn only for a capable target (%s)",
    async (capable) => {
      const s = await scaffoldTask(db);
      const id = await addServer(s.projectId, "stdio-tool");
      await db
        .update(accountIntegrations)
        .set({
          mcpTransport: "stdio",
          url: null,
          mcpStdioCommand: "uvx",
          mcpStdioPackage: "mcp-server-fetch",
          mcpStdioArgs: [],
        })
        .where(eq(accountIntegrations.id, id));
      const servers = await spawnAndReadMcpConfig(s, capable ? [MCP_STDIO_CAPABILITY] : []);
      expect(Object.hasOwn(servers, "stdio-tool")).toBe(capable);
    },
  );

  it("rebuilds and degrades a spawn when the selected replacement socket refuses stdio", async () => {
    const s = await scaffoldTask(db);
    const id = await addServer(s.projectId, "stdio-tool");
    await db
      .update(accountIntegrations)
      .set({
        mcpTransport: "stdio",
        url: null,
        mcpStdioCommand: "uvx",
        mcpStdioPackage: "mcp-server-fetch",
        mcpStdioArgs: [],
      })
      .where(eq(accountIntegrations.id, id));
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
      new CommandNotDispatchedError("stdio unavailable", {
        missingCapabilities: [MCP_STDIO_CAPABILITY],
      }),
    );
    const servers = await spawnAndReadMcpConfig(s, [MCP_STDIO_CAPABILITY]);
    expect(Object.hasOwn(servers, "stdio-tool")).toBe(false);
    const spawns = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.map(([, command]) => command)
      .filter((command) => command.type === "SpawnAgent");
    expect(spawns).toHaveLength(2);
    expect(spawns[1]?.mcpConfig.mcpConfigRevision).toBeGreaterThan(
      spawns[0]?.mcpConfig.mcpConfigRevision ?? 0,
    );
  });

  const continueInput = { text: "continue", triggeringEventId: "continue-event" };
  const sentSpawns = () =>
    vi
      .mocked(sendRuntimeCommand)
      .mock.calls.map(([, command]) => command)
      .filter((command) => command.type === "SpawnAgent");

  it("resends a spawn without its continue input when the selected socket refuses it", async () => {
    const s = await scaffoldTask(db);
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
      new CommandNotDispatchedError("continue input unavailable", {
        missingCapabilities: [SPAWN_CONTINUE_INPUT_CAPABILITY],
      }),
    );
    await spawnAndReadMcpConfig(s, [SPAWN_CONTINUE_INPUT_CAPABILITY], continueInput);
    const spawns = sentSpawns();
    expect(spawns.map((spawn) => spawn.continueInput)).toEqual([continueInput, undefined]);
  });

  it("drops each refused spawn feature once, sending neither to a socket lacking both", async () => {
    const s = await scaffoldTask(db);
    const id = await addServer(s.projectId, "stdio-tool");
    await db
      .update(accountIntegrations)
      .set({
        mcpTransport: "stdio",
        url: null,
        mcpStdioCommand: "uvx",
        mcpStdioPackage: "mcp-server-fetch",
        mcpStdioArgs: [],
      })
      .where(eq(accountIntegrations.id, id));
    vi.mocked(sendRuntimeCommand)
      .mockRejectedValueOnce(
        new CommandNotDispatchedError("stdio unavailable", {
          missingCapabilities: [MCP_STDIO_CAPABILITY],
        }),
      )
      .mockRejectedValueOnce(
        new CommandNotDispatchedError("continue input unavailable", {
          missingCapabilities: [SPAWN_CONTINUE_INPUT_CAPABILITY],
        }),
      );
    await spawnAndReadMcpConfig(
      s,
      [MCP_STDIO_CAPABILITY, SPAWN_CONTINUE_INPUT_CAPABILITY],
      continueInput,
    );
    const spawns = sentSpawns();
    expect(spawns).toHaveLength(3);
    expect(spawns.map((spawn) => Object.hasOwn(spawn.mcpConfig.servers, "stdio-tool"))).toEqual([
      true,
      false,
      false,
    ]);
    expect(spawns.map((spawn) => spawn.continueInput)).toEqual([
      continueInput,
      continueInput,
      undefined,
    ]);
  });

  it("rethrows a spawn refusal that names no feature left to drop", async () => {
    const s = await scaffoldTask(db);
    const refusal = new CommandNotDispatchedError("continue input unavailable", {
      missingCapabilities: [SPAWN_CONTINUE_INPUT_CAPABILITY],
    });
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(refusal);
    await expect(spawnAndReadMcpConfig(s)).rejects.toBe(refusal);
    expect(sentSpawns()).toHaveLength(1);
  });

  it("puts the scope project's servers in a scoped agent's mcpConfig, and none of the host's", async () => {
    const s = await scaffoldTask(db);
    const backendId = await linkedProject(s.accountId, s.projectId, `be-${ulid().slice(0, 6)}`);
    await addServer(s.projectId, "host-tool");
    const metabase = await addServer(backendId, "metabase");
    await setExecutionRepo(s.coordinator.id, backendId, true);

    const servers = await spawnAndReadMcpConfig(s);

    // `unc` is the built-in server and is always present.
    expect(Object.keys(servers).sort()).toEqual(["metabase", "unc"]);
    expect(servers.metabase).toEqual({
      url: "https://metabase.example.com/mcp",
      integrationId: metabase,
    });
  });

  it("leaves an unscoped agent's mcpConfig on the host's servers", async () => {
    const s = await scaffoldTask(db);
    const hostTool = await addServer(s.projectId, "host-tool");
    await setExecutionRepo(s.coordinator.id, s.projectId, false);

    const servers = await spawnAndReadMcpConfig(s);

    expect(Object.keys(servers).sort()).toEqual(["host-tool", "unc"]);
    expect(servers["host-tool"]).toEqual({
      url: "https://host-tool.example.com/mcp",
      integrationId: hostTool,
    });
  });

  it("puts the project's model compaction threshold in the spawn config", async () => {
    const s = await scaffoldTask(db);
    await db
      .update(projects)
      .set({
        harnessSettings: { version: 1, claude: { workflows: true, commitAttribution: false } },
      })
      .where(eq(projects.id, s.projectId));
    await db.insert(projectModels).values({
      id: ulid(),
      projectId: s.projectId,
      modelMatch: "opus",
      autoCompactTokens: 425_000,
      maxCompactions: 4,
    });

    await spawnAndReadMcpConfig(s);

    const spawn = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.map(([, command]) => command)
      .find((command) => command.type === "SpawnAgent");
    if (spawn?.type !== "SpawnAgent") throw new Error("no SpawnAgent command was sent");
    expect(spawn.config.autoCompactTokens).toBe(425_000);
    expect(spawn.config.harnessSettings?.options).toMatchObject({
      workflows: true,
      commitAttribution: false,
      autoMemory: false,
    });
  });

  it("registers none of a denied integration's tools despite an open host Slack conversation", async () => {
    const s = await scaffoldTask(db);
    const backendId = await linkedProject(s.accountId, s.projectId, `be-${ulid().slice(0, 6)}`);
    await addServer(s.projectId, "host-only-tool");
    await db.insert(taskChannels).values({
      id: crypto.randomUUID(),
      taskId: s.taskId,
      provider: "slack",
      logicalKey: `workspace:channel:${ulid()}`,
      kind: "thread",
      coordinates: {},
    });
    await setExecutionRepo(s.coordinator.id, backendId, true);

    const servers = await spawnAndReadMcpConfig(s);

    expect(Object.keys(servers)).toEqual(["unc"]);
    expect(JSON.stringify(servers)).not.toContain("host-only-tool");
  });
});
