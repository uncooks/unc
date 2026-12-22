import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import {
  filterMcpServersForRuntime,
  filterMcpServersForCapabilities,
  hasStdioMcpServers,
  isStdioCapabilityRefusal,
} from "@/server/engine/mcp-server-entry";
import { MCP_STDIO_CAPABILITY } from "@/server/runtime/protocol";
import { runtimeUnavailableMessage } from "@/server/runtime/presence";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  agents,
  mcpConfigDeliveries,
  projects,
  runtimes,
  tasks,
} from "@/server/db/schema";
import { buildProjectMcpServersBatch } from "@/server/engine/mcp-servers-batch";
import { buildAgentMcpServers, loadAgentMcpPreparation } from "@/server/engine/mcp-servers";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { authorityForRuntime } from "@/server/runtime/connection";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import {
  lockRuntimeReachabilityForProject,
  runtimeReachableByAccountSql,
} from "@/server/engine/runtime-pinning";
import { z } from "zod";
import { newWireCommandId, wireCommandId } from "@/server/runtime/command-id";
import {
  nextMcpConfigRevisions,
  nextMcpConfigRevision,
} from "@/server/runtime/mcp-config-revision";
import {
  claimDueRows,
  completeDueRow,
  releaseDueRow,
  defineDueClaim,
  type DueWorkJob,
} from "@/server/scheduler/due-work";

export const mcpConfigDeliveryColumns = {
  table: mcpConfigDeliveries,
  idColumn: mcpConfigDeliveries.agentId,
  dueColumn: mcpConfigDeliveries.dueAt,
  claimTokenColumn: mcpConfigDeliveries.claimToken,
  rowLock: "update" as const,
  claimUntilColumn: mcpConfigDeliveries.claimUntil,
  retryAttemptsColumn: mcpConfigDeliveries.retryAttempts,
  retryNotBeforeColumn: mcpConfigDeliveries.retryNotBefore,
  retryLastErrorColumn: mcpConfigDeliveries.retryLastError,
};

type Delivery = typeof mcpConfigDeliveries.$inferSelect;

async function execution(db: AppDb, agentId: number) {
  const [row] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  return row?.runtimeId && row.turnIncarnationId ? row : null;
}

function matches(
  row: NonNullable<Awaited<ReturnType<typeof execution>>>,
  delivery: Pick<Delivery, "runtimeId" | "executionGeneration" | "spawnIncarnationId">,
) {
  return (
    row.runtimeId === delivery.runtimeId &&
    row.executionGeneration === delivery.executionGeneration &&
    row.turnIncarnationId === delivery.spawnIncarnationId
  );
}

/** Allocate only after the triggering mutation commits, before reading its authorized set. */
export async function queueAgentMcpConfig(
  db: AppDb,
  agentId: number,
  expectedOwner?: Pick<Delivery, "runtimeId" | "executionGeneration" | "spawnIncarnationId">,
): Promise<void> {
  if (expectedOwner) {
    await db.transaction(async (tx) => {
      const revision = await nextMcpConfigRevision(tx);
      const prepared = await loadAgentMcpPreparation(tx, agentId);
      if (
        !prepared ||
        prepared.owner.runtimeId !== expectedOwner.runtimeId ||
        prepared.owner.executionGeneration !== expectedOwner.executionGeneration ||
        prepared.owner.spawnIncarnationId !== expectedOwner.spawnIncarnationId
      )
        return;
      const values = {
        ...prepared.owner,
        revision,
        servers: prepared.servers,
        commandId: newWireCommandId(),
        dueAt: new Date(),
        retryAttempts: 0,
        retryNotBefore: null,
        retryLastError: null,
      };
      await tx
        .insert(mcpConfigDeliveries)
        .values({ agentId, ...values })
        .onConflictDoUpdate({
          target: mcpConfigDeliveries.agentId,
          set: values,
          setWhere: sql`${mcpConfigDeliveries.revision} < ${revision}`,
        });
      wakeDueWorkJobs(["mcp-config-delivery"]);
    });
    return;
  }
  const owner = await execution(db, agentId);
  if (!owner?.runtimeId || !owner.turnIncarnationId) return;
  const revision = await nextMcpConfigRevision(db);
  const servers = await filterMcpServersForRuntime(
    db,
    owner.runtimeId,
    await buildAgentMcpServers(db, agentId),
  );
  const current = await execution(db, agentId);
  if (
    !current ||
    current.executionGeneration !== owner.executionGeneration ||
    current.turnIncarnationId !== owner.turnIncarnationId ||
    current.runtimeId !== owner.runtimeId
  )
    return;
  const values = {
    runtimeId: owner.runtimeId,
    executionGeneration: owner.executionGeneration,
    spawnIncarnationId: owner.turnIncarnationId,
    revision,
    servers,
    commandId: newWireCommandId(),
    dueAt: new Date(),
    retryAttempts: 0,
    retryNotBefore: null,
    retryLastError: null,
  };
  await db
    .insert(mcpConfigDeliveries)
    .values({ agentId, ...values })
    .onConflictDoUpdate({
      target: mcpConfigDeliveries.agentId,
      set: values,
      setWhere: sql`${mcpConfigDeliveries.revision} < ${revision}`,
    });
  wakeDueWorkJobs(["mcp-config-delivery"]);
}

/**
 * Recompute complete sets for live executions of the account, including empty sets for
 * executions losing their last grant. Executions without a PID get theirs on spawn: the
 * AgentSpawned hook prepares after the PID commits, hence after this mutation committed.
 */
export async function fanOutMcpConfig(db: AppDb, input: { accountId: string }): Promise<void> {
  await queueLiveMcpConfigs(db, { accountId: input.accountId });
}

export async function onMcpCredentialsChanged(db: AppDb, integrationId: string): Promise<void> {
  const [row] = await db
    .select({ accountId: accountIntegrations.accountId })
    .from(accountIntegrations)
    .where(and(eq(accountIntegrations.id, integrationId), eq(accountIntegrations.provider, "mcp")))
    .limit(1);
  if (row) await fanOutMcpConfig(db, row);
}

/** Host and projected projects must share an account and a directed read grant. */
function reconciledMcpProjectId() {
  return sql<string | null>`CASE
    WHEN NOT coalesce((${agents.executionRepo}->>'readOnly')::boolean, false)
      THEN ${tasks.projectId}
    WHEN EXISTS (SELECT 1 FROM projects target
      WHERE target.id = ${agents.executionRepo}->>'projectId'
        AND target.account_id = ${projects.accountId}
        AND (target.id = ${tasks.projectId} OR EXISTS (
          SELECT 1 FROM project_links link
          WHERE link.account_id = ${projects.accountId}
            AND link.source_project_id = ${tasks.projectId}
            AND link.target_project_id = target.id)))
      THEN ${agents.executionRepo}->>'projectId'
    ELSE NULL END`;
}

/** Called after the ActiveAgents receipt commits and the connection becomes ready. */
export async function reconcileRuntimeMcpConfig(db: AppDb, runtimeId: string): Promise<void> {
  await queueLiveMcpConfigs(db, { runtimeId });
}

type LiveMcpScope = { runtimeId: string } | { accountId: string };

/** Batched full-set preparation for executions with a recorded PID; statement count is independent of recipient count. */
async function queueLiveMcpConfigs(db: AppDb, scope: LiveMcpScope): Promise<void> {
  const recipients = await db
    .select({
      id: agents.id,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      spawnIncarnationId: agents.turnIncarnationId,
      executionRepo: agents.executionRepo,
      hostProjectId: tasks.projectId,
      projectId: reconciledMcpProjectId(),
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(runtimes, eq(runtimes.id, agents.runtimeId))
    .where(
      and(
        // A personal host whose owner left the task's account receives no set.
        runtimeReachableByAccountSql(projects.accountId),
        "runtimeId" in scope
          ? eq(agents.runtimeId, scope.runtimeId)
          : and(eq(projects.accountId, scope.accountId), isNotNull(agents.runtimeId)),
        isNotNull(agents.turnIncarnationId),
        isNotNull(agents.pid),
      ),
    );
  if (recipients.length === 0) return;
  const revisions = await nextMcpConfigRevisions(db, recipients.length);
  const configurations = await buildProjectMcpServersBatch(db, [
    ...new Set(recipients.flatMap(({ projectId }) => (projectId ? [projectId] : []))),
  ]);
  // Read handshake features after allocating revisions, like the authorized set.
  // A stale recipient read must not supersede a newer reconnect configuration.
  const runtimeRows = [...configurations.values()].some(hasStdioMcpServers)
    ? await db
        .select({ id: runtimes.id, capabilities: runtimes.capabilities })
        .from(runtimes)
        .where(
          inArray(runtimes.id, [
            ...new Set(recipients.flatMap(({ runtimeId }) => (runtimeId ? [runtimeId] : []))),
          ]),
        )
    : [];
  const capabilitiesByRuntime = new Map(
    runtimeRows.map((runtime) => [runtime.id, runtime.capabilities]),
  );
  const desired = recipients.map((owner, index) => ({
    ...owner,
    revision: revisions[index],
    commandId: newWireCommandId(),
    servers: filterMcpServersForCapabilities(
      owner.projectId ? (configurations.get(owner.projectId) ?? {}) : {},
      owner.runtimeId ? (capabilitiesByRuntime.get(owner.runtimeId) ?? []) : [],
    ),
  }));
  // Exact owner/PID matching happens in the insertion statement, not a preceding read.
  // A disappearing project grant clears the set even if it changes after secret loading.
  await db.execute(sql`
    INSERT INTO ${mcpConfigDeliveries} (
      agent_id, runtime_id, execution_generation, spawn_incarnation_id,
      revision, command_id, servers, due_at, retry_attempts,
      retry_not_before, retry_last_error
    )
    SELECT desired.id, desired."runtimeId", desired."executionGeneration",
      desired."spawnIncarnationId", desired.revision, desired."commandId",
      CASE WHEN ${reconciledMcpProjectId()} IS NOT DISTINCT FROM desired."projectId"
        THEN desired.servers ELSE '{}'::jsonb END,
      now(), 0, NULL, NULL
    FROM jsonb_to_recordset(${JSON.stringify(desired)}::jsonb) AS desired(
      id integer, "runtimeId" text, "executionGeneration" integer,
      "spawnIncarnationId" text, "executionRepo" jsonb, "hostProjectId" text,
      "projectId" text, revision bigint, "commandId" text, servers jsonb
    )
    JOIN ${agents} ON ${agents.id} = desired.id
    JOIN ${tasks} ON ${tasks.id} = ${agents.taskId}
    JOIN ${projects} ON ${projects.id} = ${tasks.projectId}
    WHERE ${agents.runtimeId} = desired."runtimeId"
      AND ${agents.executionGeneration} = desired."executionGeneration"
      AND ${agents.turnIncarnationId} = desired."spawnIncarnationId"
      AND ${agents.pid} IS NOT NULL
      AND ${agents.executionRepo} IS NOT DISTINCT FROM desired."executionRepo"
      AND ${tasks.projectId} = desired."hostProjectId"
    ON CONFLICT (agent_id) DO UPDATE SET
      runtime_id = excluded.runtime_id,
      execution_generation = excluded.execution_generation,
      spawn_incarnation_id = excluded.spawn_incarnation_id,
      revision = excluded.revision,
      command_id = excluded.command_id,
      servers = excluded.servers,
      due_at = excluded.due_at,
      retry_attempts = 0,
      retry_not_before = NULL,
      retry_last_error = NULL
    WHERE ${mcpConfigDeliveries.revision} < excluded.revision
  `);
  wakeDueWorkJobs(["mcp-config-delivery"]);
}

async function executionWithDelivery(db: AppDb, agentId: number) {
  const [row] = await db
    .select({ owner: agents, revision: mcpConfigDeliveries.revision })
    .from(agents)
    .leftJoin(mcpConfigDeliveries, eq(mcpConfigDeliveries.agentId, agents.id))
    .where(eq(agents.id, agentId))
    .limit(1);
  return row?.owner.runtimeId && row.owner.turnIncarnationId ? row : null;
}

export async function deliverMcpConfig(db: AppDb, delivery: Delivery): Promise<void> {
  const pending = await executionWithDelivery(db, delivery.agentId);
  // AgentSpawned re-arms the desired set once the runtime has registered this incarnation.
  if (
    !pending ||
    pending.owner.pid === null ||
    !matches(pending.owner, delivery) ||
    pending.revision !== delivery.revision
  )
    return;
  const { owner } = pending;
  // Settle without reading secrets when the host no longer reaches the task's account.
  const [host] = await db
    .select({ projectId: tasks.projectId, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(runtimes, eq(runtimes.id, delivery.runtimeId))
    .where(and(eq(tasks.id, owner.taskId), runtimeReachableByAccountSql(projects.accountId)))
    .limit(1);
  if (!host) return;
  // Recheck grants, lifecycle, token revisions and execution scope immediately before dispatch.
  const current = await filterMcpServersForRuntime(
    db,
    delivery.runtimeId,
    await buildAgentMcpServers(db, delivery.agentId),
  );
  const comparable = JSON.parse(JSON.stringify(current)) as typeof current;
  if (!isDeepStrictEqual(comparable, delivery.servers)) {
    await queueAgentMcpConfig(db, delivery.agentId);
    return;
  }
  const ready = await executionWithDelivery(db, delivery.agentId);
  if (
    !ready ||
    ready.owner.pid === null ||
    !matches(ready.owner, delivery) ||
    ready.revision !== delivery.revision
  )
    return;
  const authority = authorityForRuntime(delivery.runtimeId);
  if (!authority) {
    throw new Error(
      await runtimeUnavailableMessage(db, delivery.runtimeId, "MCP runtime disconnected"),
    );
  }
  const fence = mcpDeliveryPolicy.fence(
    { db, authority },
    {
      agentId: delivery.agentId,
      projectId: host.projectId,
      accountId: host.accountId,
      executionGeneration: delivery.executionGeneration,
      spawnIncarnationId: delivery.spawnIncarnationId,
    },
  );
  const command = {
    type: "UpdateMcpServers" as const,
    agentId: String(delivery.agentId),
    executionGeneration: delivery.executionGeneration,
    spawnIncarnationId: delivery.spawnIncarnationId,
    mcpConfigRevision: delivery.revision,
    servers: delivery.servers,
  };
  try {
    if (hasStdioMcpServers(delivery.servers))
      await sendRuntimeCommand(
        delivery.runtimeId,
        command,
        10_000,
        authority,
        wireCommandId(delivery.commandId),
        undefined,
        fence,
        MCP_STDIO_CAPABILITY,
      );
    else
      await sendRuntimeCommand(
        delivery.runtimeId,
        command,
        10_000,
        authority,
        wireCommandId(delivery.commandId),
        undefined,
        fence,
      );
  } catch (error) {
    if (error instanceof Error && isStdioCapabilityRefusal(error))
      await queueAgentMcpConfig(db, delivery.agentId);
    throw error;
  }
}

/**
 * Holds host reachability by the task's project and the exact execution across the
 * synchronous socket send, so offboarding commits either before (no send) or after it.
 */
const mcpDeliveryPolicy = defineDispatchPolicy(
  "mcp-config-delivery",
  z.object({
    agentId: z.number().int(),
    projectId: z.string(),
    accountId: z.string(),
    executionGeneration: z.number().int(),
    spawnIncarnationId: z.string(),
  }),
  async ({ db, authority }, input, dispatch) => {
    if (!dispatch) return;
    const sent = await authority.runFenced(db, async (tx) => {
      if (
        !(await lockRuntimeReachabilityForProject(tx, authority.runtimeId, input.projectId, {
          accountId: input.accountId,
        }))
      )
        throw new CommandNotDispatchedError("MCP runtime is unreachable by the task project");
      const [current] = await tx
        .select({
          runtimeId: agents.runtimeId,
          executionGeneration: agents.executionGeneration,
          turnIncarnationId: agents.turnIncarnationId,
          pid: agents.pid,
          projectId: tasks.projectId,
        })
        .from(agents)
        .innerJoin(tasks, eq(tasks.id, agents.taskId))
        .where(eq(agents.id, input.agentId))
        .for("share", { of: agents })
        .limit(1);
      if (
        current?.runtimeId !== authority.runtimeId ||
        current.executionGeneration !== input.executionGeneration ||
        current.turnIncarnationId !== input.spawnIncarnationId ||
        current.pid === null ||
        current.projectId !== input.projectId
      )
        throw new CommandNotDispatchedError("MCP delivery execution changed");
      dispatch();
      return true;
    });
    if (sent !== true) throw new CommandNotDispatchedError("MCP delivery session changed");
  },
);

export function createMcpConfigDeliveryJob(db: AppDb): DueWorkJob<Delivery> {
  const claim = defineDueClaim({ ...mcpConfigDeliveryColumns, name: "mcp-config-delivery" });
  return {
    planCases: () => claim.planCases(),
    name: "mcp-config-delivery",
    pollMs: 1000,
    concurrency: 4,
    claim: (connection, options, signal) => claimDueRows(connection, claim, { ...options, signal }),
    release: (row) => releaseDueRow(mcpConfigDeliveryColumns, row.agentId, row.claimToken),
    run: async (delivery) => {
      await deliverMcpConfig(db, delivery);
      return { next: null };
    },
    complete: async (delivery, outcome) => {
      if (!delivery.claimToken) return;
      await completeDueRow(db, {
        ...mcpConfigDeliveryColumns,
        id: delivery.agentId,
        token: delivery.claimToken,
        outcome,
      });
    },
  };
}
