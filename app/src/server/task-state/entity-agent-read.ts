import { agentExecutionPausedSql } from "./pause-policy";
import { agentSlotWaitSql } from "./agent-slot-wait";
import { asc, eq, sql, type SQL } from "drizzle-orm";
import { agents, events } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { agentStartOwnerCreatedAtSql } from "@/server/engine/spawn-owner-query";
import type { Tx } from "./tx";

/**
 * The per-agent fields a task-entity frame patches in place
 * (`agentPatch.agents`). `task.agentSlice` reads them through the same map, so
 * a patched cache row and a fetched one carry identical values.
 */
export const agentSliceStatusSelect = {
  state: agents.state,
  executionPaused: agentExecutionPausedSql(sql`${agents.id}`),
  slotWait: agentSlotWaitSql(),
  hasProcess: sql<boolean>`(${agents.pid} IS NOT NULL)`,
  resourceUsage: agents.resourceUsage,
  // A requested spawn incarnation that has neither a process nor a terminal
  // outcome: the agent is starting, though its state is `unknown`.
  startPending: sql<boolean>`(${agents.state} = 'unknown'
    AND ${agents.pid} IS NULL
    AND ${agents.runtimeId} IS NOT NULL
    AND ${agents.turnIncarnationId} IS NOT NULL
    AND ${agents.runtimeSpawnTerminalIncarnationId} IS DISTINCT FROM ${agents.turnIncarnationId})`,
  hasStartOwner: sql<boolean>`(${agentStartOwnerCreatedAtSql()} IS NOT NULL)`,
  startRequestedAt: agentStartOwnerCreatedAtSql().mapWith(agents.createdAt),
  spawnIncarnationId: agents.turnIncarnationId,
  spawnTerminal: sql<boolean>`(agents.turn_incarnation_id IS NOT NULL
    AND agents.runtime_spawn_terminal_incarnation_id IS NOT DISTINCT FROM agents.turn_incarnation_id)`.mapWith(
    Boolean,
  ),
  // With `state` and `hasProcess`, tells an idle-rested agent from a stopped one.
  stopReason: agents.stopReason,
  hasSession: sql<boolean>`(${agents.sessionId} IS NOT NULL)`,
  runtimeId: agents.runtimeId,
  branchName: agents.branchName,
  branchStatus: agents.branchStatus,
  errorType: agents.errorType,
  // The classified provider failure and its (already truncated) provider
  // message. `errorType` is control-plane-only by contract, so the sidebar has
  // to read these to say anything at all about a provider error.
  lastErrorKind: agents.lastErrorKind,
  lastErrorMessage: agents.lastErrorMessage,
  // The committed recovery decision: tells an armed retry from a spent budget.
  retryNotBefore: agents.retryNotBefore,
  devServerUrl: agents.devServerUrl,
  playwrightSessions: agents.playwrightSessions,
  runningMs: agents.runningMs,
  runningSince: agents.runningSince,
  // The witness a validation request carries for its coordinator and validator.
  executionGeneration: agents.executionGeneration,
} as const;

/** Indexed task-scoped status/usage read shared by the standalone and composed projections. */
export function agentStatusUsageRowsQuery(db: AppDb | Tx, taskId: string) {
  return db
    .select({ id: agents.id, tokenUsage: agents.tokenUsage, ...agentSliceStatusSelect })
    .from(agents)
    .where(eq(agents.taskId, taskId))
    .orderBy(asc(agents.id));
}

type AgentStatusUsageRow = Awaited<ReturnType<typeof agentStatusUsageRowsQuery>>[number];
export interface TaskEntityAgentReadRows {
  agents: AgentStatusUsageRow[];
  contexts: ReturnType<typeof contextLengthsFromRows>;
}

/** Query body shared by standalone usage reads and a commit's composed agent snapshot. */
export function latestContextLengthsSql(taskId: string | SQL) {
  return sql`
      WITH reset AS (
        SELECT coalesce(max(${events.id}), '') AS id
        FROM ${events}
        WHERE ${events.taskId} = ${taskId}
          AND ${events.eventType} = 'ConversationReset'
      ),
      newest AS (
        SELECT DISTINCT ON (${events.agentId})
          ${events.agentId}                                AS agent_id,
          (${events.payload}->>'compactions')::bigint      AS compactions
        FROM ${events}
        WHERE ${events.taskId} = ${taskId}
          AND ${events.eventType} = 'ContextLength'
          AND ${events.payload}->>'tokensUsed' IS NOT NULL
          AND ${events.id} >= (SELECT id FROM reset)
        ORDER BY ${events.agentId}, ${events.createdAt} DESC, ${events.id} DESC
      ),
      sized AS (
        SELECT DISTINCT ON (${events.agentId})
          ${events.agentId}                                AS agent_id,
          (${events.payload}->>'tokensUsed')::bigint       AS tokens_used,
          (${events.payload}->>'tokensMax')::bigint        AS tokens_max
        FROM ${events}
        WHERE ${events.taskId} = ${taskId}
          AND ${events.eventType} = 'ContextLength'
          AND ${events.payload}->>'tokensUsed' IS NOT NULL
          AND (${events.payload}->>'tokensMax')::bigint > 0
          AND ${events.id} >= (SELECT id FROM reset)
        ORDER BY ${events.agentId}, ${events.createdAt} DESC, ${events.id} DESC
      )
      SELECT
        newest.agent_id   AS agent_id,
        sized.tokens_used AS tokens_used,
        sized.tokens_max  AS tokens_max,
        newest.compactions AS compactions
      FROM newest
      LEFT JOIN sized ON sized.agent_id = newest.agent_id
    `;
}

export function contextLengthsFromRows(rows: readonly Record<string, number | string | null>[]) {
  return rows
    .filter(
      (r): r is Record<string, number | string | null> & { agent_id: number } =>
        typeof r.agent_id === "number",
    )
    .map((r) => ({
      agentId: r.agent_id,
      tokensUsed: Number(r.tokens_used ?? 0),
      tokensMax: Number(r.tokens_max ?? 0),
      compactions: Number(r.compactions ?? 0),
    }));
}

type JsonAgentRow = Omit<
  AgentStatusUsageRow,
  "hasStartOwner" | "retryNotBefore" | "runningSince" | "startRequestedAt"
> & {
  retryNotBefore: string | null;
  runningSince: string | null;
  startRequestedAt: string | null;
};

interface JsonAgentReadRows {
  agents: JsonAgentRow[];
  contexts: Record<string, number | string | null>[];
}

export function decodeTaskEntityAgentReadRows(value: JsonAgentReadRows): TaskEntityAgentReadRows {
  return {
    agents: value.agents.map((row) => ({
      ...row,
      hasStartOwner: row.startRequestedAt !== null,
      startRequestedAt: row.startRequestedAt === null ? null : new Date(row.startRequestedAt),
      retryNotBefore: row.retryNotBefore === null ? null : new Date(row.retryNotBefore),
      runningSince: row.runningSince === null ? null : new Date(row.runningSince),
    })),
    contexts: contextLengthsFromRows(value.contexts),
  };
}

/** Same-statement post-mutation rows; dates are decoded to match standalone Drizzle reads. */
export function taskEntityAgentReadRowsSql(taskId: string | SQL) {
  const fields = { id: agents.id, tokenUsage: agents.tokenUsage, ...agentSliceStatusSelect };
  // The JSON row carries the owner timestamp once; the decoder derives the flag.
  const entries = Object.entries(fields)
    .filter(([name]) => name !== "hasStartOwner")
    .flatMap(([name, field]) => [sql`${name}::text`, sql`${field}`]);
  return sql<{
    agents: JsonAgentRow[];
    contexts: Record<string, number | string | null>[];
  }>`jsonb_build_object(
    'agents', (SELECT coalesce(jsonb_agg(jsonb_build_object(${sql.join(entries, sql`, `)})
      ORDER BY agents.id), '[]'::jsonb) FROM agents WHERE agents.task_id = ${taskId}),
    'contexts', (SELECT coalesce(jsonb_agg(to_jsonb(contexts)), '[]'::jsonb)
      FROM (${latestContextLengthsSql(taskId)}) contexts))`.mapWith(decodeTaskEntityAgentReadRows);
}
