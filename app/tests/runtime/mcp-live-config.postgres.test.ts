import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  accountIntegrationProjects,
  accountIntegrations,
  agents,
  mcpConfigDeliveries,
  runtimes,
} from "@/server/db/schema";
import * as mcpServers from "@/server/engine/mcp-servers";
import * as revisions from "@/server/runtime/mcp-config-revision";
import { MCP_STDIO_CAPABILITY } from "@/server/runtime/protocol";
import { fanOutMcpConfig, queueAgentMcpConfig } from "@/server/mcp/live-config";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
} from "../helpers/postgres";

vi.mock("@/server/engine/mcp-oauth-refresh", () => ({ refreshMcpOAuth: vi.fn() }));

vi.mock("@/server/engine/mcp-servers", { spy: true });
vi.mock("@/server/runtime/mcp-config-revision", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/mcp-config-revision")>();
  return { ...actual, nextMcpConfigRevisions: vi.fn(actual.nextMcpConfigRevisions) };
});

describePostgres("MCP configuration revocation ordering", () => {
  let env: PostgresTestEnv;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "mcp_live", schema: { kind: "app" } });
  }, 120_000);
  afterAll(async () => {
    await env.destroy();
  });

  it.each([false, true])(
    "reads capability after revision reservation so a paused batch cannot restore stale capability (%s)",
    async (initiallyCapable) => {
      const first = await env.session("paused-capability-batch");
      const second = await env.session("capability-reconnect");
      const reachedRevision = barrier();
      const release = barrier();
      const actual = await vi.importActual<typeof import("@/server/runtime/mcp-config-revision")>(
        "@/server/runtime/mcp-config-revision",
      );
      let drain: Promise<PromiseSettledResult<void>[]> | undefined;
      const allocate = vi.mocked(revisions.nextMcpConfigRevisions);
      try {
        const task = await scaffoldTask(first.db, { withWorker: false });
        const { runtimeId } = await createTestRuntime(first.db, {
          accountId: task.accountId,
        });
        await first.db
          .update(runtimes)
          .set({ capabilities: initiallyCapable ? [MCP_STDIO_CAPABILITY] : [] })
          .where(eq(runtimes.id, runtimeId));
        const agentId = task.coordinator.id;
        await first.db
          .update(agents)
          .set({ runtimeId, pid: 123, turnIncarnationId: randomUUID() })
          .where(eq(agents.id, agentId));
        const integrationId = randomUUID();
        await first.db.insert(accountIntegrations).values({
          id: integrationId,
          accountId: task.accountId,
          provider: "mcp",
          mcpTransport: "stdio",
          alias: "stdio",
          displayName: "Stdio",
          authType: "none",
          mcpStdioCommand: "uvx",
          mcpStdioPackage: "mcp-server-fetch",
          mcpStdioArgs: [],
          accessMode: "all_projects",
        });
        allocate.mockImplementationOnce(async (db, count) => {
          reachedRevision.release();
          await release.wait;
          return actual.nextMcpConfigRevisions(db, count);
        });
        const stale = fanOutMcpConfig(first.db, { accountId: task.accountId });
        drain = Promise.allSettled([stale]);
        await Promise.race([
          reachedRevision.wait,
          stale.then(() => {
            throw new Error("Missing revision barrier");
          }),
        ]);
        await second.db
          .update(runtimes)
          .set({ capabilities: initiallyCapable ? [] : [MCP_STDIO_CAPABILITY] })
          .where(eq(runtimes.id, runtimeId));
        await fanOutMcpConfig(second.db, { accountId: task.accountId });
        const [reconnected] = await second.db
          .select()
          .from(mcpConfigDeliveries)
          .where(eq(mcpConfigDeliveries.agentId, agentId));
        expect(reconnected).toBeDefined();
        release.release();
        await stale;
        const [final] = await env.readCommitted<{ revision: string; servers: object }>(
          "SELECT revision, servers FROM mcp_config_deliveries WHERE agent_id = $1",
          [agentId],
        );
        expect(Number(final?.revision)).toBeGreaterThan(reconnected?.revision ?? 0);
        expect(final?.servers).toEqual(
          initiallyCapable
            ? {}
            : {
                stdio: {
                  integrationId,
                  transport: "stdio",
                  command: "uvx",
                  package: "mcp-server-fetch",
                  args: [],
                  env: {},
                },
              },
        );
      } finally {
        release.release();
        await drain;
        allocate.mockReset();
        allocate.mockImplementation(actual.nextMcpConfigRevisions);
        await Promise.all([first.end(), second.end()]);
      }
    },
  );

  it("keeps a committed revocation above a stale fan-out on a separate backend", async () => {
    const first = await env.session("stale-fanout");
    const second = await env.session("revocation");
    const read = barrier();
    const release = barrier();
    const actual = await vi.importActual<typeof import("@/server/engine/mcp-servers")>(
      "@/server/engine/mcp-servers",
    );
    let drain: Promise<PromiseSettledResult<void>[]> | undefined;
    try {
      const task = await scaffoldTask(first.db, { withWorker: false });
      const { runtimeId } = await createTestRuntime(first.db, {
        accountId: task.accountId,
      });
      const agentId = task.coordinator.id;
      await first.db
        .update(agents)
        .set({ runtimeId, pid: 123, turnIncarnationId: randomUUID() })
        .where(eq(agents.id, agentId));
      const integrationId = randomUUID();
      await first.db.insert(accountIntegrations).values({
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
      await first.db.insert(accountIntegrationProjects).values({
        accountId: task.accountId,
        accountIntegrationId: integrationId,
        projectId: task.projectId,
      });
      vi.mocked(mcpServers.buildAgentMcpServers).mockImplementationOnce(async (db, id) => {
        const servers = await actual.buildAgentMcpServers(db, id);
        expect(servers.server?.integrationId).toBe(integrationId);
        read.release();
        await release.wait;
        return servers;
      });
      const stale = queueAgentMcpConfig(first.db, agentId);
      drain = Promise.allSettled([stale]);
      await Promise.race([
        read.wait,
        stale.then(() => {
          throw new Error("Missing server read");
        }),
      ]);
      await second.db.transaction(async (tx) => {
        await tx
          .delete(accountIntegrationProjects)
          .where(
            and(
              eq(accountIntegrationProjects.accountIntegrationId, integrationId),
              eq(accountIntegrationProjects.projectId, task.projectId),
            ),
          );
        await tx
          .update(accountIntegrations)
          .set({ accessRevision: 1 })
          .where(eq(accountIntegrations.id, integrationId));
      });
      await queueAgentMcpConfig(second.db, agentId);
      const [revoked] = await second.db
        .select()
        .from(mcpConfigDeliveries)
        .where(eq(mcpConfigDeliveries.agentId, agentId));
      expect(revoked?.servers).toEqual({});
      release.release();
      await stale;
      const [final] = await env.readCommitted<{ revision: string; servers: object }>(
        "SELECT revision, servers FROM mcp_config_deliveries WHERE agent_id = $1",
        [agentId],
      );
      expect(Number(final?.revision)).toBe(revoked?.revision);
      expect(final?.servers).toEqual({});
    } finally {
      release.release();
      await drain;
      await Promise.all([first.end(), second.end()]);
    }
  });
});
