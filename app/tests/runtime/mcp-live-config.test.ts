import { hasRuntimeDueWork, isRuntimeQuiet } from "@/server/runtime/idle";
import * as dueWorkPoke from "@/server/scheduler/due-work-poke";
import { createAccountKeyResealJob } from "@/server/engine/account-key-reseal";
import { armAccountKeyReseal } from "@/server/kbs/account-key-reseal-demand";
import { accountKeyRotationStatus } from "@/server/kbs/account-custody";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import { runtimeEnvBinding, sealSecret, type SealedEnvelope } from "@/lib/sealed-secret";
import { accountKeys, secrets } from "@/server/db/schema";
import { seedAccount } from "../helpers/secrets";
import * as taskEvents from "@/server/engine/events";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { testSignalContext } from "../helpers/runtime-signal";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { buildProjectMcpServersBatch } from "@/server/engine/mcp-servers-batch";
import { mcpStdioSecretBinding } from "@/lib/sealed-secret";
import { MCP_STDIO_CAPABILITY } from "@/server/runtime/protocol";
import { isStdioMcpServerEntry } from "@/server/engine/mcp-server-entry";
import type { McpServerEntry } from "@/server/runtime/protocol";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import {
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
  clearExternalFailureCauses,
} from "@/server/external-failure";
import { mcpRefreshFailureKey } from "@/server/engine/mcp-refresh-failure";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  externalFailureCauses,
  externalFailureBlockedWork,
  accountIntegrationProjects,
  accountIntegrations,
  agents,
  events,
  integrationOauthTokens,
  mcpConfigDeliveries,
  members,
  projectLinks,
  projects,
  runtimes,
} from "@/server/db/schema";
import * as secretsStore from "@/server/kbs/secrets-store";
import * as mcpServers from "@/server/engine/mcp-servers";
import { ingestExternalMcpCall, ingestMcpStdioExited } from "@/server/mcp/external-call";
import {
  createMcpConfigDeliveryJob,
  deliverMcpConfig,
  fanOutMcpConfig,
  onMcpCredentialsChanged,
  queueAgentMcpConfig,
  reconcileRuntimeMcpConfig,
} from "@/server/mcp/live-config";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  instrumentPgliteStatements,
  type TestDb,
} from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { seedMcpSecrets, sealTestSecret } from "../helpers/secrets";
import {
  connectTestRuntime,
  createTestRuntime,
  offboardRuntimeAssignee,
} from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { wireEnvelopeOf } from "../helpers/runtime-command-mocks";
import {
  serializeControlPlaneMessage,
  type ControlPlaneToRuntimeMessage,
} from "@/server/runtime/protocol";
import type { PGlite } from "@electric-sql/pglite";

vi.mock("@/server/scheduler/due-work-poke", { spy: true });

vi.mock("@/server/engine/mcp-oauth-refresh", () => ({ refreshMcpOAuth: vi.fn() }));

vi.mock("@/server/runtime/commands", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  const { checkedRuntimeCommandMock, acceptRuntimeCommand } =
    await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});
vi.mock("@/server/engine/mcp-servers", { spy: true });

let db: TestDb;
let pglite: PGlite;
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  vi.mocked(sendRuntimeCommand).mockClear();
});
afterEach(async () => {
  await destroyTestDatabase(pglite);
});

function httpAuth(entry: McpServerEntry | undefined) {
  return entry && !isStdioMcpServerEntry(entry) ? entry.auth : undefined;
}

async function setup() {
  const task = await scaffoldTask(db, { withWorker: false });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: task.accountId,
  });
  const incarnation = randomUUID();
  await db
    .update(agents)
    .set({ runtimeId, pid: 123, turnIncarnationId: incarnation })
    .where(eq(agents.id, task.coordinator.id));
  const integrationId = ulid();
  await db.insert(accountIntegrations).values({
    id: integrationId,
    accountId: task.accountId,
    provider: "mcp",
    mcpTransport: "http",
    accessMode: "selected_projects",
    displayName: "server",
    alias: "server",
    url: "https://example.com/mcp",
    authType: "none",
  });
  await db.insert(accountIntegrationProjects).values({
    accountId: task.accountId,
    accountIntegrationId: integrationId,
    projectId: task.projectId,
  });
  return { ...task, runtimeId, incarnation, integrationId, agentId: task.coordinator.id };
}
async function pending(agentId: number) {
  const [row] = await db
    .select()
    .from(mcpConfigDeliveries)
    .where(eq(mcpConfigDeliveries.agentId, agentId));
  if (!row) throw new Error("missing pending delivery");
  return row;
}
async function revoke(integrationId: string) {
  await db
    .delete(accountIntegrationProjects)
    .where(eq(accountIntegrationProjects.accountIntegrationId, integrationId));
}

describe("stdio MCP projection and recipient filtering", () => {
  async function stdioFixture() {
    const f = await setup();
    await db
      .update(accountIntegrations)
      .set({
        mcpTransport: "stdio",
        url: null,
        mcpStdioCommand: "npx",
        mcpStdioPackage: "@example/mcp@1",
        mcpStdioArgs: ["--verbose"],
      })
      .where(eq(accountIntegrations.id, f.integrationId));
    const secret = await sealTestSecret(
      db,
      f.accountId,
      "synthetic-env-private",
      mcpStdioSecretBinding("npx", "@example/mcp@1", "API_TOKEN"),
    );
    await secretsStore.putSealedSecret(db, {
      accountId: f.accountId,
      scope: "account",
      scopeId: f.integrationId,
      name: "mcp_env:API_TOKEN",
      ...secret,
    });
    const exactCaseSecret = await sealTestSecret(
      db,
      f.accountId,
      "case-sensitive-secret",
      mcpStdioSecretBinding("npx", "@example/mcp@1", "Api_Token"),
    );
    await secretsStore.putSealedSecret(db, {
      accountId: f.accountId,
      scope: "account",
      scopeId: f.integrationId,
      name: "mcp_env:Api_Token",
      ...exactCaseSecret,
    });
    return { ...f, secret, exactCaseSecret };
  }

  it("builds the same sealed stdio entry through ordinary, snapshot and batched projections", async () => {
    const f = await stdioFixture();
    await db
      .update(runtimes)
      .set({ capabilities: [MCP_STDIO_CAPABILITY] })
      .where(eq(runtimes.id, f.runtimeId));
    const expected = {
      server: {
        transport: "stdio",
        integrationId: f.integrationId,
        command: "npx",
        package: "@example/mcp@1",
        args: ["--verbose"],
        env: { API_TOKEN: f.secret.envelope, Api_Token: f.exactCaseSecret.envelope },
      },
    };
    expect(await mcpServers.buildAgentMcpServers(db, f.agentId)).toEqual(expected);
    expect(await mcpServers.loadAgentMcpServers(db, f.agentId)).toEqual([
      { alias: "server", id: f.integrationId },
    ]);
    expect((await mcpServers.loadAgentMcpPreparation(db, f.agentId))?.servers).toEqual(expected);
    expect(
      (await mcpServers.loadAgentMcpConfig(db, f.agentId, { refreshExpiring: true })).servers,
    ).toEqual(expected);
    expect((await buildProjectMcpServersBatch(db, [f.projectId])).get(f.projectId)).toEqual(
      expected,
    );
  });

  it("rebuilds live delivery after the selected socket loses stdio capability", async () => {
    const f = await stdioFixture();
    await connectTestRuntime(db, f.runtimeId);
    await db
      .update(runtimes)
      .set({ capabilities: [MCP_STDIO_CAPABILITY] })
      .where(eq(runtimes.id, f.runtimeId));
    vi.mocked(dueWorkPoke.wakeDueWorkJobs).mockClear();
    await queueAgentMcpConfig(db, f.agentId);
    expect(dueWorkPoke.wakeDueWorkJobs).toHaveBeenCalledWith(["mcp-config-delivery"]);
    const before = await pending(f.agentId);
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async () => {
      await db.update(runtimes).set({ capabilities: [] }).where(eq(runtimes.id, f.runtimeId));
      throw new CommandNotDispatchedError("stdio unavailable", {
        missingCapabilities: [MCP_STDIO_CAPABILITY],
      });
    });
    await expect(deliverMcpConfig(db, before)).rejects.toThrow("stdio unavailable");
    const rebuilt = await pending(f.agentId);
    expect(rebuilt.revision).toBeGreaterThan(before.revision);
    expect(rebuilt.servers).toEqual({});
    await deliverMcpConfig(db, rebuilt);
    expect((await pending(f.agentId)).revision).toBe(rebuilt.revision);
    const calls = vi.mocked(sendRuntimeCommand).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[1]).toMatchObject({
      type: "UpdateMcpServers",
      servers: { server: { transport: "stdio" } },
    });
    expect(calls[0]?.[7]).toBe(MCP_STDIO_CAPABILITY);
    expect(calls[1]?.[1]).toMatchObject({ type: "UpdateMcpServers", servers: {} });
    expect(calls[1]?.[7]).toBeUndefined();
    expect(calls[1]?.[4]).not.toBe(calls[0]?.[4]);
  });

  it("filters before single/batch persistence and comparison and restores capability on reconnect", async () => {
    const f = await stdioFixture();
    await connectTestRuntime(db, f.runtimeId);
    await db.update(runtimes).set({ capabilities: [] }).where(eq(runtimes.id, f.runtimeId));
    await queueAgentMcpConfig(db, f.agentId);
    expect((await pending(f.agentId)).servers).toEqual({});
    expect((await mcpServers.loadAgentMcpPreparation(db, f.agentId))?.servers).toEqual({});
    await fanOutMcpConfig(db, { accountId: f.accountId });
    const omitted = await pending(f.agentId);
    await deliverMcpConfig(db, omitted);
    expect((await pending(f.agentId)).revision).toBe(omitted.revision);
    await db
      .update(runtimes)
      .set({ capabilities: [MCP_STDIO_CAPABILITY] })
      .where(eq(runtimes.id, f.runtimeId));
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    const enabled = await pending(f.agentId);
    expect(enabled.revision).toBeGreaterThan(omitted.revision);
    expect(enabled.servers.server).toMatchObject({ transport: "stdio" });
    await deliverMcpConfig(db, enabled);
    expect((await pending(f.agentId)).revision).toBe(enabled.revision);
    expect(vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[7]).toBe(MCP_STDIO_CAPABILITY);
    await db.update(runtimes).set({ capabilities: [] }).where(eq(runtimes.id, f.runtimeId));
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    const disabled = await pending(f.agentId);
    expect(disabled.servers).toEqual({});
    expect(disabled.revision).toBeGreaterThan(enabled.revision);
    await deliverMcpConfig(db, disabled);
    expect((await pending(f.agentId)).revision).toBe(disabled.revision);
  });

  it("uses persisted capability while a capable runtime is disconnected", async () => {
    const f = await stdioFixture();
    await db
      .update(runtimes)
      .set({ status: "disconnected", capabilities: [MCP_STDIO_CAPABILITY] })
      .where(eq(runtimes.id, f.runtimeId));
    expect((await mcpServers.loadAgentMcpPreparation(db, f.agentId))?.servers.server).toMatchObject(
      { transport: "stdio" },
    );
    await queueAgentMcpConfig(db, f.agentId);
    const single = await pending(f.agentId);
    expect(single.servers.server).toMatchObject({ transport: "stdio" });
    await queueAgentMcpConfig(db, f.agentId, {
      runtimeId: f.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: f.incarnation,
    });
    const prepared = await pending(f.agentId);
    expect(prepared.servers).toEqual(single.servers);
    expect(prepared.revision).toBeGreaterThan(single.revision);
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    expect((await pending(f.agentId)).servers).toEqual(single.servers);
  });

  it("batches mixed-capability recipients of one project with constant SQL and no filtered-cache leakage", async () => {
    const f = await stdioFixture();
    await db
      .update(runtimes)
      .set({ capabilities: [MCP_STDIO_CAPABILITY] })
      .where(eq(runtimes.id, f.runtimeId));
    const { runtimeId: incapableRuntime } = await createTestRuntime(db, {
      accountId: f.accountId,
    });
    await db.update(runtimes).set({ capabilities: [] }).where(eq(runtimes.id, incapableRuntime));
    const httpId = ulid();
    await db.insert(accountIntegrations).values({
      id: httpId,
      accountId: f.accountId,
      provider: "mcp",
      mcpTransport: "http",
      alias: "http",
      displayName: "HTTP",
      authType: "none",
      url: "https://example.com/http",
      accessMode: "all_projects",
    });
    const expected = await mcpServers.buildAgentMcpServers(db, f.agentId);
    const filtered = { http: expected.http };
    const addAgent = async (index: number) => {
      const runtimeId = index % 2 === 0 ? f.runtimeId : incapableRuntime;
      const [row] = await db
        .insert(agents)
        .values({
          taskId: f.taskId,
          state: "working",
          roleId: f.coordinatorRoleId,
          agentConfig: { type: "claude", model: "opus" },
          wireName: `mixed-${String(index)}`,
          worktreePath: `/mixed/${String(index)}`,
          branchName: `mixed-${String(index)}`,
          instanceIndex: index + 2,
          runtimeId,
          turnIncarnationId: randomUUID(),
          pid: 1000 + index,
        })
        .returning();
      if (!row) throw new Error("missing mixed agent");
      return row;
    };
    const incapable = await addAgent(1);
    expect((await mcpServers.loadAgentMcpPreparation(db, incapable.id))?.servers).toEqual(filtered);
    await queueAgentMcpConfig(db, incapable.id);
    expect((await pending(incapable.id)).servers).toEqual(filtered);
    await queueAgentMcpConfig(db, incapable.id, {
      runtimeId: incapableRuntime,
      executionGeneration: incapable.executionGeneration,
      spawnIncarnationId: incapable.turnIncarnationId ?? "",
    });
    expect((await pending(incapable.id)).servers).toEqual(filtered);
    const observed = observeTestDatabase(pglite);
    await fanOutMcpConfig(observed.db, { accountId: f.accountId });
    const baseline = observed.queries.length;
    expect(baseline).toBeLessThanOrEqual(20);
    for (let index = 2; index < 8; index++) await addAgent(index);
    observed.queries.length = 0;
    await fanOutMcpConfig(observed.db, { accountId: f.accountId });
    expect(observed.queries).toHaveLength(baseline);
    const deliveries = await db.select().from(mcpConfigDeliveries);
    expect(deliveries).toHaveLength(8);
    for (const row of deliveries)
      expect(row.servers).toEqual(row.runtimeId === f.runtimeId ? expected : filtered);
    expect(observed.queries.filter(({ sql }) => sql.includes('from "secrets"'))).toHaveLength(1);
  });
});

describe("MCP preparation alias isolation", () => {
  it.each(
    ["__proto__", "constructor", "toString"].flatMap((alias) =>
      (["oauth", "bearer", "headers"] as const).map((credential) => ({ alias, credential })),
    ),
  )(
    "isolates $credential credentials for $alias across preparations",
    async ({ alias, credential }) => {
      const f = await setup();
      const other = await setup();
      await db
        .update(accountIntegrations)
        .set({ alias, authType: credential === "headers" ? "none" : credential })
        .where(eq(accountIntegrations.id, f.integrationId));
      if (credential === "oauth")
        await db.insert(integrationOauthTokens).values({
          id: ulid(),
          accountId: f.accountId,
          provider: "mcp",
          accountIntegrationId: f.integrationId,
          credentialRevision: 7,
        });
      const sealed = await seedMcpSecrets(db, {
        accountId: f.accountId,
        integrationId: f.integrationId,
        bearerToken: credential === "bearer" ? "private-bearer" : undefined,
        accessToken: credential === "oauth" ? "private-access" : undefined,
        refreshToken: credential === "oauth" ? "private-refresh" : undefined,
        staticHeaders: { "X-Api-Key": "private-header" },
      });
      const prototypeTargets = [
        Object.prototype,
        Object,
        Reflect.get(Object.prototype, "toString") as object,
      ];
      const before = prototypeTargets.map((target) =>
        Object.getOwnPropertyDescriptor(target, "auth"),
      );
      try {
        const prepared = await mcpServers.loadAgentMcpPreparation(db, f.agentId);
        const subsequent = await mcpServers.loadAgentMcpPreparation(db, other.agentId);
        expect(
          prototypeTargets.map((target) => Object.getOwnPropertyDescriptor(target, "auth")),
        ).toEqual(before);
        if (prepared === null) throw new Error("missing MCP preparation");
        const servers = prepared.servers;
        expect(Object.keys(servers)).toEqual([alias]);
        expect(Object.hasOwn(servers, alias)).toBe(true);
        expect(servers[alias]).toEqual({
          integrationId: f.integrationId,
          url: "https://example.com/mcp",
          auth: {
            headers: {
              "X-Api-Key":
                sealed[secretsStore.SECRET_NAMES.mcpHeaderPrefix + "X-Api-Key"]?.envelope,
            },
            ...(credential === "bearer"
              ? { bearer: sealed[secretsStore.SECRET_NAMES.mcpBearerToken]?.envelope }
              : {}),
            ...(credential === "oauth"
              ? {
                  oauthExpiresAt: null,
                  credentialRevision: 7,
                  oauthAccess: sealed[secretsStore.SECRET_NAMES.mcpOauthAccessToken]?.envelope,
                }
              : {}),
          },
        });
        expect(Object.keys(JSON.parse(JSON.stringify(servers)) as typeof servers)).toEqual([alias]);
        expect(subsequent?.servers).toEqual({
          server: { integrationId: other.integrationId, url: "https://example.com/mcp" },
        });
        expect(httpAuth(subsequent?.servers.server)).toBeUndefined();
      } finally {
        for (const [index, target] of prototypeTargets.entries()) {
          const descriptor = before[index];
          if (descriptor) Object.defineProperty(target, "auth", descriptor);
          else Reflect.deleteProperty(target, "auth");
        }
      }
    },
  );
});

describe("live custom MCP configuration", () => {
  it("delivers legacy __proto__ aliases, revocations and rotations without requeue", async () => {
    const f = await setup();
    await connectTestRuntime(db, f.runtimeId);
    await db
      .update(accountIntegrations)
      .set({ alias: "__proto__", authType: "bearer" })
      .where(eq(accountIntegrations.id, f.integrationId));
    const headerNames = ["__proto__", "constructor", "prototype", "toString"];
    await seedMcpSecrets(db, {
      accountId: f.accountId,
      integrationId: f.integrationId,
      bearerToken: "first-bearer",
      staticHeaders: Object.fromEntries(headerNames.map((name) => [name, `header-${name}`])),
    });
    const revocable = ulid();
    await db.insert(accountIntegrations).values({
      id: revocable,
      accountId: f.accountId,
      provider: "mcp",
      mcpTransport: "http",
      alias: "revocable",
      displayName: "revocable",
      authType: "none",
      url: "https://revocable.example/mcp",
      accessMode: "selected_projects",
    });
    await db.insert(accountIntegrationProjects).values({
      accountId: f.accountId,
      accountIntegrationId: revocable,
      projectId: f.projectId,
    });
    await queueAgentMcpConfig(db, f.agentId, {
      runtimeId: f.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: f.incarnation,
    });
    const job = createMcpConfigDeliveryJob(db);
    let sends = 0;
    async function deliverOnce() {
      const [claim] = await job.claim(db, { limit: 1 });
      if (!claim) throw new Error("missing MCP claim");
      await job.complete(claim, await job.run(claim));
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(++sends);
      const settled = await pending(f.agentId);
      expect(settled.revision).toBe(claim.revision);
      expect(settled.dueAt).toBeNull();
      expect(settled.claimToken).toBeNull();
      expect(await job.claim(db, { limit: 1 })).toEqual([]);
      const call = vi.mocked(sendRuntimeCommand).mock.calls.at(-1);
      if (!call) throw new Error("missing MCP command");
      const frame = JSON.parse(
        serializeControlPlaneMessage(wireEnvelopeOf(call)),
      ) as ControlPlaneToRuntimeMessage;
      if (frame.command.type !== "UpdateMcpServers") throw new Error("wrong command");
      expect(Object.hasOwn(frame.command.servers, "__proto__")).toBe(true);
      const headers = httpAuth(frame.command.servers.__proto__)?.headers;
      if (!headers) throw new Error("missing MCP headers");
      expect(Object.keys(headers).sort()).toEqual([...headerNames].sort());
      return frame.command;
    }
    expect(Object.keys((await deliverOnce()).servers).sort()).toEqual(["__proto__", "revocable"]);
    await revoke(revocable);
    await fanOutMcpConfig(db, { accountId: f.accountId });
    expect(Object.keys((await deliverOnce()).servers)).toEqual(["__proto__"]);
    const rotated = await seedMcpSecrets(db, {
      accountId: f.accountId,
      integrationId: f.integrationId,
      bearerToken: "rotated-bearer",
    });
    await onMcpCredentialsChanged(db, f.integrationId);
    expect(httpAuth((await deliverOnce()).servers.__proto__)?.bearer).toEqual(
      rotated[secretsStore.SECRET_NAMES.mcpBearerToken]?.envelope,
    );
  });

  it("targets live executions in the account and respects immutable execution scope", async () => {
    const f = await setup();
    const foreign = await scaffoldTask(db, { withWorker: false });
    await db
      .update(agents)
      .set({ runtimeId: f.runtimeId, pid: 456, turnIncarnationId: randomUUID() })
      .where(eq(agents.id, foreign.coordinator.id));
    const scopedProjectId = ulid();
    await db
      .insert(projects)
      .values({ id: scopedProjectId, accountId: f.accountId, slug: "scope" });
    await db.insert(projectLinks).values({
      id: ulid(),
      accountId: f.accountId,
      sourceProjectId: f.projectId,
      targetProjectId: scopedProjectId,
    });
    await db
      .update(agents)
      .set({ executionRepo: { kind: "scratch", projectId: scopedProjectId, readOnly: true } })
      .where(eq(agents.id, f.agentId));
    await fanOutMcpConfig(db, { accountId: f.accountId });
    const rows = await db.select().from(mcpConfigDeliveries);
    expect(rows.map((row) => row.agentId)).toEqual([f.agentId]);
    expect(rows[0]?.servers).toEqual({});
    await db.insert(accountIntegrationProjects).values({
      accountId: f.accountId,
      accountIntegrationId: f.integrationId,
      projectId: scopedProjectId,
    });
    await fanOutMcpConfig(db, { accountId: f.accountId });
    expect((await pending(f.agentId)).servers.server?.integrationId).toBe(f.integrationId);
  });

  it("leaves a starting execution's revocation to its AgentSpawned preparation", async () => {
    const f = await setup();
    await connectTestRuntime(db, f.runtimeId);
    await db.update(agents).set({ pid: null }).where(eq(agents.id, f.agentId));
    await revoke(f.integrationId);
    await fanOutMcpConfig(db, { accountId: f.accountId });
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    expect(await db.select().from(mcpConfigDeliveries)).toEqual([]);
    await queueAgentMcpConfig(db, f.agentId, {
      runtimeId: f.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: randomUUID(),
    });
    expect(await db.select().from(mcpConfigDeliveries)).toEqual([]);
    await db.update(agents).set({ pid: 123 }).where(eq(agents.id, f.agentId));
    await queueAgentMcpConfig(db, f.agentId, {
      runtimeId: f.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: f.incarnation,
    });
    const desired = await pending(f.agentId);
    expect(desired.servers).toEqual({});
    await deliverMcpConfig(db, desired);
    expect(sendRuntimeCommand).toHaveBeenCalledWith(
      f.runtimeId,
      expect.objectContaining({ type: "UpdateMcpServers", servers: {} }),
      10_000,
      expect.objectContaining({ runtimeId: f.runtimeId }),
      desired.commandId,
      undefined,
      expect.any(Function),
    );
  });

  it.each(["ActiveAgents reconcile", "account fan-out"] as const)(
    "%s batches three live recipients independently of fifty dead executions",
    async (entry) => {
      const f = await setup();
      const queueLive = (connection: TestDb) =>
        entry === "account fan-out"
          ? fanOutMcpConfig(connection, { accountId: f.accountId })
          : reconcileRuntimeMcpConfig(connection, f.runtimeId);
      const addAgent = async (index: number, live: boolean) => {
        const [row] = await db
          .insert(agents)
          .values({
            taskId: f.taskId,
            state: live ? "working" : "unknown",
            roleId: f.coordinatorRoleId,
            agentConfig: { type: "claude", model: "opus" },
            wireName: `batch-${index}`,
            worktreePath: `/batch/${index}`,
            branchName: `batch-${index}`,
            instanceIndex: index + 2,
            runtimeId: f.runtimeId,
            turnIncarnationId: randomUUID(),
            pid: live ? 1000 + index : null,
          })
          .returning({ id: agents.id });
        if (!row) throw new Error("missing batch agent");
        return row.id;
      };
      const liveIds = [f.agentId, await addAgent(0, true), await addAgent(1, true)];
      await db
        .update(accountIntegrations)
        .set({ authType: "bearer", alias: "__proto__" })
        .where(eq(accountIntegrations.id, f.integrationId));
      await seedMcpSecrets(db, {
        accountId: f.accountId,
        integrationId: f.integrationId,
        bearerToken: "synthetic-bearer",
        staticHeaders: { "x-api-key": "synthetic-header" },
      });
      const expectedServers = await mcpServers.buildAgentMcpServers(db, f.agentId);
      expect(Object.hasOwn(expectedServers, "__proto__")).toBe(true);
      const observed = observeTestDatabase(pglite);
      await queueLive(observed.db);
      const baseline = observed.queries.length;
      expect(baseline).toBeLessThanOrEqual(20);
      expect(
        (await db.select().from(mcpConfigDeliveries)).map((row) => row.agentId).sort(),
      ).toEqual([...liveIds].sort());
      for (let index = 2; index < 52; index++) await addAgent(index, false);
      await db.delete(mcpConfigDeliveries);
      observed.queries.length = 0;
      await queueLive(observed.db);
      expect(observed.queries).toHaveLength(baseline);
      const deliveries = await db.select().from(mcpConfigDeliveries);
      expect(deliveries.map((row) => row.agentId).sort()).toEqual([...liveIds].sort());
      for (const row of deliveries) expect(row.servers).toEqual(expectedServers);
      expect(observed.queries.filter(({ sql }) => sql.includes('from "secrets"'))).toHaveLength(1);
      console.info(
        `${entry} MCP: ${baseline} statements for 3 live agents, with/without 50 dead agents`,
      );
    },
  );

  it("rechecks grants after the batch secret read and keeps a newer revocation revision", async () => {
    const f = await setup();
    const actual = secretsStore.listEnvelopesByScopeIds;
    let newerRevision = 0;
    const spy = vi
      .spyOn(secretsStore, "listEnvelopesByScopeIds")
      .mockImplementationOnce(async (...args) => {
        const result = await actual(...args);
        await revoke(f.integrationId);
        await fanOutMcpConfig(db, { accountId: f.accountId });
        newerRevision = (await pending(f.agentId)).revision;
        return result;
      });
    try {
      await reconcileRuntimeMcpConfig(db, f.runtimeId);
      expect((await pending(f.agentId)).servers).toEqual({});
      expect((await pending(f.agentId)).revision).toBe(newerRevision);
    } finally {
      spy.mockRestore();
    }
  });

  it("clears a projected set when its read grant disappears during the batch", async () => {
    const f = await setup();
    const targetId = ulid();
    await db.insert(projects).values({ id: targetId, accountId: f.accountId, slug: "target" });
    const linkId = ulid();
    await db.insert(projectLinks).values({
      id: linkId,
      accountId: f.accountId,
      sourceProjectId: f.projectId,
      targetProjectId: targetId,
    });
    await db
      .update(agents)
      .set({
        executionRepo: {
          kind: "scratch",
          projectId: targetId,
          readOnly: true,
        },
      })
      .where(eq(agents.id, f.agentId));
    await db.insert(accountIntegrationProjects).values({
      accountId: f.accountId,
      accountIntegrationId: f.integrationId,
      projectId: targetId,
    });
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    expect((await pending(f.agentId)).servers.server?.integrationId).toBe(f.integrationId);
    const actual = secretsStore.listEnvelopesByScopeIds;
    const spy = vi
      .spyOn(secretsStore, "listEnvelopesByScopeIds")
      .mockImplementationOnce(async (...args) => {
        const result = await actual(...args);
        await db.delete(projectLinks).where(eq(projectLinks.id, linkId));
        return result;
      });
    try {
      await reconcileRuntimeMcpConfig(db, f.runtimeId);
      expect((await pending(f.agentId)).servers).toEqual({});
    } finally {
      spy.mockRestore();
    }
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    expect((await pending(f.agentId)).servers).toEqual({});
  });

  it("rechecks lifecycle, access and OAuth revisions after batch credential loading", async () => {
    const f = await setup();
    await db
      .update(accountIntegrations)
      .set({ authType: "oauth" })
      .where(eq(accountIntegrations.id, f.integrationId));
    await db.insert(integrationOauthTokens).values({
      id: ulid(),
      accountId: f.accountId,
      provider: "mcp",
      accountIntegrationId: f.integrationId,
      credentialRevision: 1,
    });
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    expect(httpAuth((await pending(f.agentId)).servers.server)?.credentialRevision).toBe(1);
    const mutations = [
      () =>
        db
          .update(accountIntegrations)
          .set({ lifecycleRevision: 1 })
          .where(eq(accountIntegrations.id, f.integrationId)),
      () =>
        db
          .update(accountIntegrations)
          .set({ accessRevision: 1 })
          .where(eq(accountIntegrations.id, f.integrationId)),
      () =>
        db
          .update(integrationOauthTokens)
          .set({ credentialRevision: 2 })
          .where(eq(integrationOauthTokens.accountIntegrationId, f.integrationId)),
    ];
    const actual = secretsStore.listEnvelopesByScopeIds;
    for (const mutate of mutations) {
      const spy = vi
        .spyOn(secretsStore, "listEnvelopesByScopeIds")
        .mockImplementationOnce(async (...args) => {
          const result = await actual(...args);
          await mutate();
          return result;
        });
      try {
        await reconcileRuntimeMcpConfig(db, f.runtimeId);
        expect((await pending(f.agentId)).servers).toEqual({});
      } finally {
        spy.mockRestore();
      }
    }
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    expect(httpAuth((await pending(f.agentId)).servers.server)?.credentialRevision).toBe(2);
  });

  it("rejects lost PIDs and replacement executions at the batch upsert", async () => {
    const f = await setup();
    const actual = secretsStore.listEnvelopesByScopeIds;
    for (const replacement of [{ pid: null }, { pid: 123, turnIncarnationId: randomUUID() }]) {
      await db
        .update(agents)
        .set({ pid: 123, turnIncarnationId: f.incarnation })
        .where(eq(agents.id, f.agentId));
      const spy = vi
        .spyOn(secretsStore, "listEnvelopesByScopeIds")
        .mockImplementationOnce(async (...args) => {
          const result = await actual(...args);
          await db.update(agents).set(replacement).where(eq(agents.id, f.agentId));
          return result;
        });
      try {
        await reconcileRuntimeMcpConfig(db, f.runtimeId);
        expect(await db.select().from(mcpConfigDeliveries)).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("removes unhealthy, disabled and revoked integrations from complete sets", async () => {
    const f = await setup();
    await onMcpCredentialsChanged(db, f.integrationId);
    const initial = await pending(f.agentId);
    expect(initial.servers.server?.integrationId).toBe(f.integrationId);
    await db
      .update(accountIntegrations)
      .set({ healthError: "unavailable" })
      .where(eq(accountIntegrations.id, f.integrationId));
    await onMcpCredentialsChanged(db, f.integrationId);
    expect((await pending(f.agentId)).servers).toEqual({});
    await db
      .update(accountIntegrations)
      .set({ healthError: null, disabledAt: new Date(), disabledReason: "disconnected" })
      .where(eq(accountIntegrations.id, f.integrationId));
    await onMcpCredentialsChanged(db, f.integrationId);
    expect((await pending(f.agentId)).servers).toEqual({});
    await db
      .update(accountIntegrations)
      .set({ disabledAt: null, disabledReason: null })
      .where(eq(accountIntegrations.id, f.integrationId));
    await onMcpCredentialsChanged(db, f.integrationId);
    expect((await pending(f.agentId)).servers.server?.integrationId).toBe(f.integrationId);
    await revoke(f.integrationId);
    await onMcpCredentialsChanged(db, f.integrationId);
    const revoked = await pending(f.agentId);
    expect(revoked.servers).toEqual({});
    expect(revoked.revision).toBeGreaterThan(initial.revision);
  });

  it("keeps the revocation revision when an older full-set read finishes late", async () => {
    const f = await setup();
    const actual = await vi.importActual<typeof import("@/server/engine/mcp-servers")>(
      "@/server/engine/mcp-servers",
    );
    let release: (() => void) | undefined;
    let read: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const didRead = new Promise<void>((resolve) => {
      read = resolve;
    });
    vi.mocked(mcpServers.buildAgentMcpServers).mockImplementationOnce(
      async (connection, agentId) => {
        const set = await actual.buildAgentMcpServers(connection, agentId);
        read?.();
        await gate;
        return set;
      },
    );
    const stale = queueAgentMcpConfig(db, f.agentId);
    await didRead;
    await revoke(f.integrationId);
    await fanOutMcpConfig(db, { accountId: f.accountId });
    const revocation = await pending(f.agentId);
    release?.();
    await stale;
    expect((await pending(f.agentId)).revision).toBe(revocation.revision);
    expect((await pending(f.agentId)).servers).toEqual({});
  });

  it("reconciles a disconnected revocation without respawn", async () => {
    const f = await setup();
    await queueAgentMcpConfig(db, f.agentId);
    const before = await pending(f.agentId);
    await revoke(f.integrationId);
    await connectTestRuntime(db, f.runtimeId);
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    const after = await pending(f.agentId);
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(after.spawnIncarnationId).toBe(before.spawnIncarnationId);
    await deliverMcpConfig(db, after);
    expect(sendRuntimeCommand).toHaveBeenCalledWith(
      f.runtimeId,
      expect.objectContaining({
        type: "UpdateMcpServers",
        servers: {},
        spawnIncarnationId: f.incarnation,
      }),
      10_000,
      expect.objectContaining({ runtimeId: f.runtimeId }),
      after.commandId,
      undefined,
      expect.any(Function),
    );
  });

  it("retries missing ACKs with the same command id and stops after ACK", async () => {
    const f = await setup();
    await connectTestRuntime(db, f.runtimeId);
    await queueAgentMcpConfig(db, f.agentId);
    const job = createMcpConfigDeliveryJob(db);
    const [first] = await job.claim(db, { limit: 1 });
    if (!first) throw new Error("missing claim");
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("ACK timeout"));
    await expect(job.run(first)).rejects.toThrow("ACK timeout");
    await job.complete(first, { retryable: "ACK timeout" });
    expect((await pending(f.agentId)).dueAt).not.toBeNull();
    await db
      .update(mcpConfigDeliveries)
      .set({ dueAt: new Date(0), retryNotBefore: new Date(0) })
      .where(eq(mcpConfigDeliveries.agentId, f.agentId));
    const [second] = await job.claim(db, { limit: 1 });
    if (!second) throw new Error("missing retry claim");
    expect(second.commandId).toBe(first.commandId);
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    await job.complete(second, await job.run(second));
    expect((await pending(f.agentId)).dueAt).toBeNull();
  });

  it("preserves a newer set queued while an older delivery holds the lease", async () => {
    const f = await setup();
    await connectTestRuntime(db, f.runtimeId);
    await queueAgentMcpConfig(db, f.agentId);
    const job = createMcpConfigDeliveryJob(db);
    const [first] = await job.claim(db, { limit: 1 });
    if (!first) throw new Error("missing claim");
    await db
      .update(accountIntegrations)
      .set({ alias: "renamed" })
      .where(eq(accountIntegrations.id, f.integrationId));
    await fanOutMcpConfig(db, { accountId: f.accountId });
    await job.complete(first, await job.run(first));
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    const newer = await pending(f.agentId);
    expect(newer.revision).toBeGreaterThan(first.revision);
    expect(newer.dueAt).not.toBeNull();
    expect(newer.claimToken).toBeNull();
    const [next] = await job.claim(db, { limit: 1 });
    if (!next) throw new Error("newer set lost its due demand");
    await job.complete(next, await job.run(next));
    expect(sendRuntimeCommand).toHaveBeenCalledOnce();
    expect(next.servers.renamed?.integrationId).toBe(f.integrationId);
  });

  it("compares server objects independently of JSONB key ordering", async () => {
    const f = await setup();
    await connectTestRuntime(db, f.runtimeId);
    await db.insert(accountIntegrations).values({
      id: ulid(),
      accountId: f.accountId,
      provider: "mcp",
      mcpTransport: "http",
      accessMode: "all_projects",
      displayName: "a",
      alias: "a",
      url: "https://example.com/another",
      authType: "bearer",
    });
    await queueAgentMcpConfig(db, f.agentId);
    const before = await pending(f.agentId);
    await deliverMcpConfig(db, before);
    expect(sendRuntimeCommand).toHaveBeenCalledOnce();
    expect((await pending(f.agentId)).revision).toBe(before.revision);
  });

  it("rechecks grants before dispatch and drops replaced executions", async () => {
    const f = await setup();
    await connectTestRuntime(db, f.runtimeId);
    await queueAgentMcpConfig(db, f.agentId);
    const before = await pending(f.agentId);
    await revoke(f.integrationId);
    await deliverMcpConfig(db, before);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect((await pending(f.agentId)).servers).toEqual({});
    await db
      .update(agents)
      .set({ turnIncarnationId: randomUUID() })
      .where(eq(agents.id, f.agentId));
    await deliverMcpConfig(db, await pending(f.agentId));
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  /** U belongs to A and B; the runtime is Dedicated to U in B and hosts a live B agent. */
  async function setupDedicatedHostInTwoAccounts() {
    const task = await scaffoldTask(db, { withWorker: false });
    const otherAccount = await seedAccount(db, { slug: `other-${ulid().slice(-8).toLowerCase()}` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: otherAccount.id,
      userId: task.userId,
      role: "member",
      createdAt: new Date(),
    });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: task.accountId,
      assigneeUserId: task.userId,
    });
    const incarnation = randomUUID();
    await db
      .update(agents)
      .set({ runtimeId, pid: 123, turnIncarnationId: incarnation })
      .where(eq(agents.id, task.coordinator.id));
    const integrationId = ulid();
    await db.insert(accountIntegrations).values({
      id: integrationId,
      accountId: task.accountId,
      provider: "mcp",
      mcpTransport: "http",
      accessMode: "all_projects",
      displayName: "server",
      alias: "server",
      url: "https://example.com/mcp",
      authType: "bearer",
    });
    await seedMcpSecrets(db, {
      accountId: task.accountId,
      integrationId,
      bearerToken: "b-bearer",
    });
    await connectTestRuntime(db, runtimeId);
    return { ...task, runtimeId, incarnation, integrationId, agentId: task.coordinator.id };
  }

  function mcpUpdates() {
    return vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(([, command]) => command.type === "UpdateMcpServers");
  }

  it("withholds the account's MCP set from a retired Dedicated host", async () => {
    const f = await setupDedicatedHostInTwoAccounts();
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    const queued = await pending(f.agentId);
    expect(Object.keys(queued.servers)).toEqual(["server"]);
    await offboardRuntimeAssignee(db, f);

    // A set queued before offboarding settles without a send or a secret read.
    vi.mocked(mcpServers.buildAgentMcpServers).mockClear();
    await deliverMcpConfig(db, queued);
    expect(mcpUpdates()).toEqual([]);
    expect(mcpServers.buildAgentMcpServers).not.toHaveBeenCalled();

    // Reconnect reconciliation and bearer rotation queue nothing new for the host.
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    await seedMcpSecrets(db, {
      accountId: f.accountId,
      integrationId: f.integrationId,
      bearerToken: "rotated-b-bearer",
    });
    await onMcpCredentialsChanged(db, f.integrationId);
    expect((await pending(f.agentId)).revision).toBe(queued.revision);
    // The pre-offboarding row is still due; the job claims it and settles it unsent.
    const job = createMcpConfigDeliveryJob(db);
    const claims = await job.claim(db, { limit: 10 });
    expect(claims.map((claim) => claim.agentId)).toEqual([f.agentId]);
    for (const claim of claims) await job.complete(claim, await job.run(claim));
    const settled = await pending(f.agentId);
    expect(settled.revision).toBe(queued.revision);
    expect(settled.dueAt).toBeNull();
    expect(settled.claimToken).toBeNull();
    expect(await job.claim(db, { limit: 10 })).toEqual([]);
    expect(mcpUpdates()).toEqual([]);
  });

  it("refuses the send when offboarding commits between the precheck and the socket send", async () => {
    const f = await setupDedicatedHostInTwoAccounts();
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    const dispatched = vi.fn();
    let refusal: Error | undefined;
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(
      async (_runtimeId, _command, _timeout, _authority, _id, _before, fence) => {
        await offboardRuntimeAssignee(db, f);
        if (!fence) throw new Error("MCP delivery must carry a dispatch fence");
        refusal = await fence(dispatched).then(
          () => undefined,
          (error: Error) => error,
        );
        throw refusal ?? new Error("MCP fence dispatched");
      },
    );
    await expect(deliverMcpConfig(db, await pending(f.agentId))).rejects.toBeInstanceOf(
      CommandNotDispatchedError,
    );
    expect(refusal).toBeInstanceOf(CommandNotDispatchedError);
    expect(dispatched).not.toHaveBeenCalled();
    // The retried row settles at the precheck.
    vi.mocked(sendRuntimeCommand).mockClear();
    await deliverMcpConfig(db, await pending(f.agentId));
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("sends the set to a current member's Dedicated host through the fence", async () => {
    const f = await setupDedicatedHostInTwoAccounts();
    await reconcileRuntimeMcpConfig(db, f.runtimeId);
    const sent = vi.fn();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      await runSendBoundary(args, sent);
      return acceptRuntimeCommand(args[0], args[1]);
    });
    await deliverMcpConfig(db, await pending(f.agentId));
    expect(sent).toHaveBeenCalledTimes(1);
    const [update] = mcpUpdates();
    expect(update?.[6]).toBeTypeOf("function");
    const command = update?.[1];
    if (command?.type !== "UpdateMcpServers") throw new Error("missing MCP update");
    expect(httpAuth(command.servers.server)?.bearer).toBeDefined();
  });
});

it("journals ExternalMcpCall once and rejects wrong execution owners", async () => {
  const f = await setup();
  const signal = {
    type: "ExternalMcpCall",
    agentId: String(f.agentId),
    executionGeneration: 0,
    spawnIncarnationId: f.incarnation,
    alias: "server",
    integrationId: f.integrationId,
    invocationId: randomUUID(),
    method: "tools/call",
    tool: "query",
    status: "ok",
    httpStatus: 200,
    latencyMs: 17,
  } as const;
  expect(await ingestExternalMcpCall(db, "wrong-runtime", signal)).toBeNull();
  expect(await ingestExternalMcpCall(db, f.runtimeId, { ...signal, agentId: "999999" })).toBeNull();
  expect(
    await ingestExternalMcpCall(db, f.runtimeId, { ...signal, spawnIncarnationId: randomUUID() }),
  ).toBeNull();
  expect(
    await ingestExternalMcpCall(db, f.runtimeId, { ...signal, executionGeneration: 1 }),
  ).toBeNull();
  expect(await ingestExternalMcpCall(db, f.runtimeId, signal)).not.toBeNull();
  expect(await ingestExternalMcpCall(db, f.runtimeId, signal)).toBeNull();
  const rows = await db.select().from(events).where(eq(events.eventType, "ExternalMcpCall"));
  expect(rows).toHaveLength(1);
  if (rows[0]) expect(uiEventWireFromRow(rows[0]).payload.type).toBe("ExternalMcpCall");
  expect(rows[0]?.payload).toEqual({
    type: "ExternalMcpCall",
    server: "server",
    method: "tools/call",
    tool: "query",
    status: "ok",
    httpStatus: 200,
    latencyMs: 17,
  });
});

it("keeps HTTP transport semantics and strips resource credentials from event identifiers", async () => {
  const f = await setup();
  const signal = {
    type: "ExternalMcpCall",
    agentId: String(f.agentId),
    executionGeneration: 0,
    spawnIncarnationId: f.incarnation,
    alias: "server",
    integrationId: f.integrationId,
    invocationId: randomUUID(),
    method: "resources/read",
    tool: "https://user:password@resource.example/path?token=secret#fragment",
    status: "ok",
    httpStatus: 200,
    latencyMs: 10,
  } as const;
  const row = await ingestExternalMcpCall(db, f.runtimeId, signal);
  expect(row?.payload).toEqual({
    type: "ExternalMcpCall",
    server: "server",
    method: "resources/read",
    tool: "https://resource.example/path",
    status: "ok",
    httpStatus: 200,
    latencyMs: 10,
  });
  for (const method of ["tools/list", "initialize", "notifications/progress"]) {
    expect(
      await ingestExternalMcpCall(db, f.runtimeId, {
        ...signal,
        invocationId: randomUUID(),
        method,
      }),
    ).toBeNull();
  }
  const prompt = await ingestExternalMcpCall(db, f.runtimeId, {
    ...signal,
    invocationId: randomUUID(),
    method: "prompts/get",
    tool: "summary?token=secret#fragment",
  });
  expect(prompt?.payload).toMatchObject({ method: "prompts/get", tool: "summary" });
  const failed = await ingestExternalMcpCall(db, f.runtimeId, {
    ...signal,
    invocationId: randomUUID(),
    method: "tools/call",
    tool: "query",
    status: "error",
    httpStatus: 503,
    error: "upstream_unavailable",
  });
  expect(failed?.payload).toMatchObject({
    status: "error",
    httpStatus: 503,
    error: "upstream_unavailable",
  });
});

it("keeps delayed invocation observations after their integration is revoked", async () => {
  const f = await setup();
  await revoke(f.integrationId);
  await db.delete(accountIntegrations).where(eq(accountIntegrations.id, f.integrationId));
  const row = await ingestExternalMcpCall(db, f.runtimeId, {
    type: "ExternalMcpCall",
    agentId: String(f.agentId),
    executionGeneration: 0,
    spawnIncarnationId: f.incarnation,
    alias: "server",
    integrationId: f.integrationId,
    invocationId: randomUUID(),
    method: "tools/call",
    tool: "query",
    status: "ok",
    httpStatus: 200,
    latencyMs: 17,
  });
  expect(row?.eventType).toBe("ExternalMcpCall");
});

describe("MCP OAuth admission statement budgets", () => {
  it.each(["absent", "reset", "credential_revision"] as const)(
    "checks the healthy %s refresh policy and key generation without ledger writes",
    async (state) => {
      const f = await setup();
      await connectTestRuntime(db, f.runtimeId);
      await db
        .update(accountIntegrations)
        .set({ authType: "oauth", oauthClientId: "client" })
        .where(eq(accountIntegrations.id, f.integrationId));
      const credentialRevision = state === "credential_revision" ? 9 : 2;
      await db.insert(integrationOauthTokens).values({
        id: ulid(),
        accountId: f.accountId,
        provider: "mcp",
        accountIntegrationId: f.integrationId,
        credentialRevision,
      });
      const sealed = await seedMcpSecrets(db, {
        accountId: f.accountId,
        integrationId: f.integrationId,
        accessToken: "access",
        refreshToken: "refresh",
      });
      const accessToken = sealed[secretsStore.SECRET_NAMES.mcpOauthAccessToken]?.envelope;
      if (!accessToken) throw new Error("access token missing");
      const key = mcpRefreshFailureKey(f.accountId, f.integrationId);
      if (state === "reset") {
        const admission = await externalCauseGate(db, key);
        await recordExternalFailure(
          db,
          externalFailureReport(admission, { errorClass: "transient" }),
        );
        const observed = await externalCauseGate(db, key);
        if (!observed.causeId) throw new Error("cause missing");
        await clearExternalFailureCauses(
          db,
          { accountId: f.accountId, causeId: observed.causeId },
          "operator_retry",
        );
      }
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => ({
        ...(await acceptRuntimeCommand(...args)),
        result: { ok: true, value: { accessToken, refreshToken: null, expiresAt: null } },
      }));
      const { refreshMcpOAuth } = await vi.importActual<
        typeof import("@/server/engine/mcp-oauth-refresh")
      >("@/server/engine/mcp-oauth-refresh");
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      try {
        expect(
          await counter.run(
            { key: JSON.stringify(key), lease: `credential:${credentialRevision}` },
            () => refreshMcpOAuth(db, { integrationId: f.integrationId, projectId: f.projectId }),
          ),
        ).toBe(true);
        const gates = counter.queries.filter((q) => /WITH external_key AS/i.test(q.sql));
        expect(gates).toHaveLength(1);
        expect(gates.every((q) => !/FOR (UPDATE|SHARE)|INSERT|DELETE/i.test(q.sql))).toBe(true);
        expect(
          counter.queries.filter(
            (q) => /integration_oauth_tokens/i.test(q.sql) && /for update/i.test(q.sql),
          ),
        ).toHaveLength(1);
        expect(
          counter.queries.filter((q) =>
            /^\s*(INSERT|UPDATE|DELETE)[\s\S]*external_failure/i.test(q.sql),
          ),
        ).toHaveLength(0);
        // Policy admission and the generation-fenced status recheck perform reads only.
        expect(counter.counts()).toMatchObject({
          statements: 27,
          reads: 19,
          writes: 4,
          locks: 8,
          transactions: 2,
          commits: 2,
          savepoints: 0,
        });
      } finally {
        restore();
      }
    },
  );
});

it("a pending MCP owner link suppresses before runtime or credential selection", async () => {
  const f = await setup();
  await db
    .update(accountIntegrations)
    .set({ authType: "oauth", oauthClientId: "client" })
    .where(eq(accountIntegrations.id, f.integrationId));
  const id = ulid();
  await db.insert(integrationOauthTokens).values({
    id,
    accountId: f.accountId,
    provider: "mcp",
    accountIntegrationId: f.integrationId,
    credentialRevision: 2,
  });
  const key = mcpRefreshFailureKey(f.accountId, f.integrationId);
  const causeId = ulid();
  await db
    .insert(externalFailureCauses)
    .values({ id: causeId, ...key, episode: 2, resetAt: new Date() });
  await db.insert(externalFailureBlockedWork).values({
    blockedAt: new Date(),
    causeId,
    workKind: "integration_oauth_tokens",
    workId: id,
    unblockEpisode: 2,
    unblockPendingAt: new Date(),
  });
  const { refreshMcpOAuth } = await vi.importActual<
    typeof import("@/server/engine/mcp-oauth-refresh")
  >("@/server/engine/mcp-oauth-refresh");
  expect(
    await refreshMcpOAuth(db, { integrationId: f.integrationId, projectId: f.projectId }),
  ).toBe(false);
  expect(sendRuntimeCommand).not.toHaveBeenCalled();
  const [token] = await db
    .select()
    .from(integrationOauthTokens)
    .where(eq(integrationOauthTokens.id, id));
  expect(token?.refreshLeaseId).toBeNull();
});

describe("McpStdioExited ingestion", () => {
  async function fixture() {
    const f = await setup();
    return {
      f,
      signal: {
        type: "McpStdioExited" as const,
        agentId: String(f.agentId),
        executionGeneration: 0,
        spawnIncarnationId: f.incarnation,
        alias: "historical-alias",
        integrationId: f.integrationId,
        launchId: randomUUID(),
        command: "uvx" as const,
        package: "mcp-server-fetch==1.2.0",
        exitCode: 1,
        signal: null,
        error: null,
        stderrTail: "diagnostic",
      },
    };
  }

  it("fences exact runtime, agent, generation and incarnation before journaling", async () => {
    const { f, signal } = await fixture();
    expect(await ingestMcpStdioExited(db, "wrong-runtime", signal)).toBeNull();
    for (const patch of [
      { agentId: "999999" },
      { agentId: "not-a-number" },
      { agentId: "9007199254740992" },
      { executionGeneration: 1 },
      { spawnIncarnationId: randomUUID() },
    ]) {
      expect(await ingestMcpStdioExited(db, f.runtimeId, { ...signal, ...patch })).toBeNull();
    }
    expect(await db.select().from(events).where(eq(events.eventType, "McpStdioExited"))).toEqual(
      [],
    );
    expect(await ingestMcpStdioExited(db, f.runtimeId, signal)).not.toBeNull();
  });

  it("dedupes per launch and preserves historical diagnostics after integration deletion", async () => {
    const { f, signal } = await fixture();
    await revoke(f.integrationId);
    await db.delete(accountIntegrations).where(eq(accountIntegrations.id, f.integrationId));
    const first = await ingestMcpStdioExited(db, f.runtimeId, signal);
    expect(
      await ingestMcpStdioExited(db, f.runtimeId, { ...signal, stderrTail: "duplicate" }),
    ).toBeNull();
    const secondSignal = {
      ...signal,
      launchId: randomUUID(),
      command: "npx" as const,
      package: "@scope/pkg@1.2.3",
    };
    const second = await ingestMcpStdioExited(db, f.runtimeId, secondSignal);
    const rows = await db.select().from(events).where(eq(events.eventType, "McpStdioExited"));
    expect(rows).toHaveLength(2);
    for (const [row, expected] of [
      [first, signal],
      [second, secondSignal],
    ] as const) {
      expect(row).toMatchObject({
        source: "runtime",
        taskId: f.taskId,
        agentId: f.agentId,
        dedupeKey: `mcp-stdio-exit:${String(f.agentId)}:0:${f.incarnation}:${f.integrationId}:${expected.launchId}`,
        payload: expected,
      });
      if (!row) throw new Error("missing exit event");
      expect(uiEventWireFromRow(row).payload).toEqual(expected);
    }
  });

  it("publishes only after receipt commit and does not republish duplicate launches", async () => {
    const { f, signal } = await fixture();
    const connectionId = randomUUID();
    await db
      .update(runtimes)
      .set({ status: "connected", activeConnectionId: connectionId, activeConnectionSeq: 1 })
      .where(eq(runtimes.id, f.runtimeId));
    const publish = vi.spyOn(taskEvents, "publishInsertedTaskEvent").mockResolvedValue(true);
    const ctx = testSignalContext({
      runtimeId: f.runtimeId,
      connectionId,
      signalId: randomUUID(),
      sessionAuthority: sessionAuthority(f.runtimeId, connectionId, 1),
      deferReceiptEffects: true,
    });
    try {
      const outcome = await handleRuntimeSignal(signal, ctx);
      expect(outcome.ackAt).toBe("commit");
      expect(publish).not.toHaveBeenCalled();
      const rows = await db.select().from(events).where(eq(events.eventType, "McpStdioExited"));
      expect(rows).toHaveLength(1);
      await outcome.effects?.();
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls[0]?.[1]).toMatchObject({
        id: rows[0]?.id,
        source: "runtime",
        payload: signal,
      });
      const duplicate = await handleRuntimeSignal(signal, { ...ctx, signalId: randomUUID() });
      await duplicate.effects?.();
      expect(publish).toHaveBeenCalledTimes(1);
    } finally {
      publish.mockRestore();
    }
  });

  it.each(["a".repeat(4096), "😀".repeat(1024), "é".repeat(2048)])(
    "enforces a 4096 UTF-8 byte stderr tail without consuming rejected launch ids %#",
    async (stderrTail) => {
      const { f, signal } = await fixture();
      expect(
        await ingestMcpStdioExited(db, f.runtimeId, { ...signal, stderrTail: stderrTail + "a" }),
      ).toBeNull();
      expect(await ingestMcpStdioExited(db, f.runtimeId, { ...signal, stderrTail })).toMatchObject({
        payload: { stderrTail },
      });
    },
  );
});

describe("account-key reseal due job", () => {
  const owner = "reseal-account";
  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      const command = args[1];
      if (command.type !== "RewrapAccountSecrets") return ack;
      return {
        ...ack,
        result: {
          secrets: command.secrets.map((item) => ({
            id: item.id,
            envelope: { ...item.envelope, kid: command.targetKid },
          })),
          failures: [],
        },
      };
    });
  });
  afterEach(() => {
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  });
  async function setup(sizes = [32]) {
    await seedAccount(db, { id: owner, slug: owner });
    const { runtimeId } = await createTestRuntime(db, { accountId: owner });
    await connectTestRuntime(db, runtimeId);
    for (const [index, size] of sizes.entries()) {
      const name = `TOKEN_${String(index)}`;
      const sealed = await sealTestSecret(
        db,
        owner,
        "synthetic-reseal-token",
        runtimeEnvBinding(name),
      );
      await secretsStore.putSealedSecret(db, {
        accountId: owner,
        scope: "runtime",
        scopeId: runtimeId,
        name,
        envelope: { ...sealed.envelope, ct: Buffer.alloc(size, 3).toString("base64url") },
        last4: "last",
      });
    }
    for (const index of sizes.keys())
      await db
        .update(secrets)
        .set({ id: `reseal-secret-${String(index).padStart(3, "0")}` })
        .where(eq(secrets.name, `TOKEN_${String(index)}`));
    const original = await db.select().from(secrets).where(eq(secrets.accountId, owner));
    const active = await db.transaction(async (tx) => {
      const key = await new LocalKbsBroker(tx).rotateAccountKey(tx, owner);
      await armAccountKeyReseal(tx, owner);
      return key;
    });
    return { runtimeId, active, original, job: createAccountKeyResealJob(db) };
  }
  async function claim(job: ReturnType<typeof createAccountKeyResealJob>) {
    const [item] = await job.claim(db, { limit: 1 });
    if (!item?.resealClaimToken) throw new Error("Missing reseal claim");
    return item;
  }
  async function run(job: ReturnType<typeof createAccountKeyResealJob>) {
    const item = await claim(job);
    const outcome = await job.run(item);
    await job.complete(item, outcome);
    return { item, outcome };
  }
  it("leaves actionable reseal due until its sleeping host connects", async () => {
    const { job, runtimeId } = await setup();
    await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
    expect(await job.claim(db, { limit: 1 })).toHaveLength(0);
    expect(await hasRuntimeDueWork(db, runtimeId)).toBe(true);
    await connectTestRuntime(db, runtimeId);
    await claim(job);
    expect(await hasRuntimeDueWork(db, runtimeId)).toBe(false);
    expect(await isRuntimeQuiet(db, runtimeId)).toBe(false);
  });
  async function ackFor(args: Parameters<typeof sendRuntimeCommand>) {
    const ack = await acceptRuntimeCommand(...args);
    const command = args[1];
    if (command.type !== "RewrapAccountSecrets") throw new Error("Expected rewrap command");
    const [target] = await db
      .select()
      .from(accountKeys)
      .where(eq(accountKeys.id, command.targetKid));
    if (!target) throw new Error("Missing target key");
    return {
      ack,
      command,
      results: await Promise.all(
        command.secrets.map(async (item) => {
          return {
            id: item.id,
            envelope: await sealSecret(
              target.publicKey,
              command.targetKid,
              "synthetic-reseal-token",
              item.envelope.bind,
            ),
          };
        }),
      ),
    };
  }
  it("replaces only ciphertext/kid, preserves projections and newer producer demand", async () => {
    const { job, active, original } = await setup();
    let returnedEnvelope: SealedEnvelope | undefined;
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      const { ack, results } = await ackFor(args);
      returnedEnvelope = results[0]?.envelope;
      await db.transaction((tx) => armAccountKeyReseal(tx, owner));
      return { ...ack, result: { secrets: results, failures: [] } };
    });
    const { item, outcome } = await run(job);
    expect(outcome).toEqual({ next: null });
    const [updated] = await db.select().from(secrets).where(eq(secrets.accountId, owner));
    if (!updated || !returnedEnvelope || !original[0])
      throw new Error("Missing reseal fixture row or result");
    expect(updated.kid).toBe(active.kid);
    expect(updated.ciphertext).toBe(`${returnedEnvelope.enc}.${returnedEnvelope.ct}`);
    expect(updated.ciphertext).not.toBe(original[0].ciphertext);
    expect(updated.last4).toBe(original[0].last4);
    expect(updated.updatedAt).toEqual(original[0].updatedAt);
    const [key] = await db.select().from(accountKeys).where(eq(accountKeys.id, item.id));
    expect(key?.resealDueAt).toBeInstanceOf(Date);
    expect(key?.resealClaimToken).toBeNull();
    await run(job);
    const [settled] = await db.select().from(accountKeys).where(eq(accountKeys.id, item.id));
    expect(settled?.resealDueAt).toBeNull();
    expect(settled?.resealRetryAttempts).toBe(0);
  });
  it("CAS skips concurrent edits and deletes", async () => {
    const { job, runtimeId } = await setup([32, 32]);
    const changed = await sealTestSecret(
      db,
      owner,
      "changed-during-reseal",
      runtimeEnvBinding("TOKEN_0"),
    );
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      const { ack, results, command } = await ackFor(args);
      await secretsStore.putSealedSecret(db, {
        accountId: owner,
        scope: "runtime",
        scopeId: runtimeId,
        name: "TOKEN_0",
        ...changed,
      });
      const deleted = command.secrets.find((item) => item.envelope.bind.label === "TOKEN_1");
      if (!deleted) throw new Error("Missing deleted row");
      await db.delete(secrets).where(eq(secrets.id, deleted.id));
      return { ...ack, result: { secrets: results, failures: [] } };
    });
    await run(job);
    expect(
      await secretsStore.getEnvelope(db, { scope: "runtime", scopeId: runtimeId, name: "TOKEN_0" }),
    ).toEqual(changed.envelope);
    expect(await db.select().from(secrets).where(eq(secrets.accountId, owner))).toHaveLength(1);
  });
  it.each(["duplicate", "unrequested", "changed_bind"] as const)(
    "rejects whole ACK with %s outputs",
    async (mode) => {
      const { job, original } = await setup();
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        const { ack, results } = await ackFor(args);
        const first = results[0];
        if (!first) throw new Error("Missing result");
        const invalid =
          mode === "duplicate"
            ? [first, first]
            : mode === "unrequested"
              ? [{ ...first, id: "unrequested" }]
              : [
                  {
                    ...first,
                    envelope: {
                      ...first.envelope,
                      bind: { ...first.envelope.bind, label: "changed" },
                    },
                  },
                ];
        return { ...ack, result: { secrets: invalid, failures: [] } };
      });
      const { outcome } = await run(job);
      expect(outcome).toEqual({ retryable: "invalid_rewrap_ack" });
      expect(await db.select().from(secrets).where(eq(secrets.accountId, owner))).toEqual(original);
    },
  );
  it.each(["target_retired", "claim_replaced", "claim_expired", "retire_requested"] as const)(
    "drops post-I/O work when %s",
    async (mode) => {
      const { job, original, active } = await setup();
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        const { ack, results } = await ackFor(args);
        if (mode === "target_retired")
          await db
            .update(accountKeys)
            .set({ status: "retired" })
            .where(eq(accountKeys.id, active.kid));
        else
          await db
            .update(accountKeys)
            .set(
              mode === "claim_replaced"
                ? { resealClaimToken: "replacement" }
                : mode === "claim_expired"
                  ? { resealClaimUntil: new Date(0) }
                  : { retireRequestedAt: new Date() },
            )
            .where(eq(accountKeys.id, original[0]?.kid ?? "missing"));
        return { ...ack, result: { secrets: results, failures: [] } };
      });
      const { item } = await run(job);
      expect(await db.select().from(secrets).where(eq(secrets.accountId, owner))).toEqual(original);
      const [key] = await db.select().from(accountKeys).where(eq(accountKeys.id, item.id));
      if (mode === "claim_replaced") expect(key?.resealClaimToken).toBe("replacement");
      if (mode === "claim_expired") expect(key?.resealClaimToken).toBe(item.resealClaimToken);
      if (mode === "target_retired") expect(key?.resealLastError).toBe("target_unavailable");
    },
  );
  it("surfaces per-item failures and durably backs off", async () => {
    const { job } = await setup();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      const { ack, command } = await ackFor(args);
      return {
        ...ack,
        result: {
          secrets: [],
          failures: command.secrets.map((item) => ({ id: item.id, code: "secret_unavailable" })),
        },
      };
    });
    const { item } = await run(job);
    const status = await accountKeyRotationStatus(db, owner);
    expect(status.rotation?.resealError).toBe("old_secrets_remaining:1 failures:1");
    const [failed] = await db.select().from(accountKeys).where(eq(accountKeys.id, item.id));
    expect(failed?.resealRetryAttempts).toBe(1);
    expect(
      (failed?.resealRetryNotBefore?.getTime() ?? 0) -
        (item.resealClaimUntil?.getTime() ?? 0) +
        60_000,
    ).toBeGreaterThanOrEqual(5000);
  });
  it("packs several large envelopes into budgeted frames and permits the maximum alone", async () => {
    const { job } = await setup([262144, 262144, 262156]);
    await run(job);
    const batches = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.map(([, command]) => command)
      .filter((command) => command.type === "RewrapAccountSecrets");
    expect(batches.map((command) => command.secrets.length).sort()).toEqual([1, 2]);
  });
  it("splits a batch at 64 items", async () => {
    const { job } = await setup(Array.from({ length: 65 }, () => 16));
    await run(job);
    const sizes = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.map(([, command]) => command)
      .filter((command) => command.type === "RewrapAccountSecrets")
      .map((command) => command.secrets.length);
    expect(sizes).toEqual([64, 1]);
  });
  it("retries target_unavailable admission failures with a durable deadline", async () => {
    const { job } = await setup();
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("target_unavailable"));
    const { item, outcome } = await run(job);
    expect(outcome).toEqual({ retryable: "rewrap_command_failed" });
    const [key] = await db.select().from(accountKeys).where(eq(accountKeys.id, item.id));
    expect(key?.resealRetryAttempts).toBe(1);
    expect(key?.resealRetryNotBefore).toBeInstanceOf(Date);
  });
  it("retries without dispatch when there is no exact ready runtime", async () => {
    const { job, runtimeId } = await setup();
    await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, runtimeId));
    expect((await run(job)).outcome).toEqual({ retryable: "no_runtime_available" });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });
});
