import { readFileSync } from "node:fs";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/**
 * Seeding helpers shared by the real-Postgres task-state concurrency specs.
 *
 * Not a `.test.ts` file, so vitest does not collect it as a suite. Everything
 * here writes through a `PostgresSession`, i.e. a real dedicated backend, so a
 * spec can seed on one connection and race on others.
 */
import { sql } from "drizzle-orm";
import { expect } from "vitest";
import type { AppDb } from "@/server/db/client";
import type { Pool, PoolClient } from "pg";
import { flushBackgroundWork } from "@/server/engine/background";
import { instrumentPostgresPool } from "./postgres";
import { randomUUID } from "node:crypto";
import { ulid } from "ulid";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import { agents, events, tasks } from "@/server/db/schema";
import { mintTaskEventId } from "@/server/engine/events";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import type { PostgresSession, PostgresTestEnv } from "./postgres";
import { provisionTestAccountKeysForPostgres } from "./secrets";

export interface ProjectFixture {
  accountId: string;
  userId: string;
  projectId: string;
  roleId: string;
  workflowId: string;
}

let fixtureSeq = 0;

/** Create the account/user/project/role/workflow every task row needs. */
export async function seedProjectFixture(session: PostgresSession): Promise<ProjectFixture> {
  fixtureSeq += 1;
  const suffix = `${String(process.pid)}-${String(fixtureSeq)}`;
  const fixture: ProjectFixture = {
    accountId: `acct-${suffix}`,
    userId: `user-${suffix}`,
    projectId: `project-${suffix}`,
    roleId: `role-${suffix}`,
    workflowId: `workflow-${suffix}`,
  };
  await session.query(`INSERT INTO accounts (id, slug, created_at) VALUES ($1, $1, now())`, [
    fixture.accountId,
  ]);
  await provisionTestAccountKeysForPostgres(session, fixture.accountId);
  await session.query(`INSERT INTO users (id, name, email) VALUES ($1, $1, $2)`, [
    fixture.userId,
    `${fixture.userId}@example.com`,
  ]);
  await session.query(`INSERT INTO projects (id, slug, account_id) VALUES ($1, $1, $2)`, [
    fixture.projectId,
    fixture.accountId,
  ]);
  await session.query(
    `INSERT INTO roles (id, project_id, name, description, system_prompt, agent)
     VALUES ($1, $2, 'Coordinator', '', '', '{"type":"claude","model":"sonnet"}'::jsonb)`,
    [fixture.roleId, fixture.projectId],
  );
  await session.query(
    `INSERT INTO workflows (id, project_id, name, coordinator_role_id) VALUES ($1, $2, $1, $3)`,
    [fixture.workflowId, fixture.projectId, fixture.roleId],
  );
  return fixture;
}

export interface TaskRowOptions {
  taskId?: string;
  number: number;
  slug?: string;
  /** Keep the creation protocol's journal row and task cursor. */
  preserveCreationCard?: boolean;
}

/** The `tasks.$inferInsert` shape `createTaskWithLifecycle` expects. */
export function buildTaskInsert(
  fixture: ProjectFixture,
  opts: TaskRowOptions,
): typeof tasks.$inferInsert & {
  deliveryCode: "required" | "not_required";
  resultRequirement: "required" | "optional";
} {
  const id = opts.taskId ?? ulid();
  return withTaskExecutionPolicy({
    id,
    projectId: fixture.projectId,
    number: opts.number,
    workflowId: fixture.workflowId,
    slug: opts.slug ?? `task-${String(opts.number)}`,
    title: `Task ${String(opts.number)}`,
    content: `Task ${String(opts.number)}`,
    createdBy: fixture.userId,
    deliveryCode: "required",
    resultRequirement: "required",
  });
}

/**
 * Insert a task through the lifecycle creation protocol. The baseline fact
 * exists before the state row points at it.
 */
export async function insertTaskWithBaselineState(
  session: PostgresSession,
  fixture: ProjectFixture,
  opts: TaskRowOptions,
): Promise<string> {
  const insert = buildTaskInsert(fixture, opts);
  const taskId = await createTaskWithLifecycle(session.db, {
    task: withTaskExecutionPolicy(insert),
    commandId: `postgres-fixture-create:${insert.id}`,
    ingress: "scheduler",
    receipt: { scope: "project", scopeId: fixture.projectId },
  });
  if (opts.preserveCreationCard !== true) {
    await session.query(`DELETE FROM task_card_changes WHERE task_id=$1`, [taskId]);
    await session.query(`UPDATE tasks SET card_change_seq=NULL WHERE id=$1`, [taskId]);
  }
  return taskId;
}

/** Load the exact baseline lifecycle owner created with the task. */
export async function loadBaselineLifecycleEvent(
  session: PostgresSession,
  taskId: string,
): Promise<string> {
  const rows = await session.query<{ last_lifecycle_event_id: string | null }>(
    `SELECT last_lifecycle_event_id FROM task_states WHERE task_id=$1`,
    [taskId],
  );
  const id = rows[0]?.last_lifecycle_event_id;
  if (!id) throw new Error(`task ${taskId} has no lifecycle baseline`);
  return id;
}

export interface WorkingAgentLifecycleSeedOptions {
  taskId: string;
  runtimeId: string;
  roleId: string;
  count: number;
  pidBase: number;
  namePrefix: string;
  executionGeneration?: number;
  turnEpoch?: number;
}

export interface SeededWorkingAgent {
  id: number;
  taskId: string;
  runtimeId: string;
  pid: number;
  worktreePath: string;
  executionGeneration: number;
  spawnIncarnationId: string;
  turnEpoch: number;
}

const AGENT_INSERT_CHUNK_SIZE = 500;
const LIFECYCLE_INSERT_CHUNK_SIZE = 1_000;

/**
 * Bulk-insert working agents and their complete lifecycle projections.
 *
 * The four lifecycle rows for an agent stay in one chunk, so every predecessor
 * exists by the end of its INSERT statement. The final set-based UPDATE installs
 * each chain head only after all events exist.
 */
export async function seedWorkingAgentsWithLifecycle(
  session: PostgresSession,
  opts: WorkingAgentLifecycleSeedOptions,
): Promise<SeededWorkingAgent[]> {
  const executionGeneration = opts.executionGeneration ?? 1;
  const turnEpoch = opts.turnEpoch ?? 1;
  const seededAt = new Date();

  return session.db.transaction(async (tx) => {
    const inserted: SeededWorkingAgent[] = [];
    for (let start = 0; start < opts.count; start += AGENT_INSERT_CHUNK_SIZE) {
      const chunkCount = Math.min(AGENT_INSERT_CHUNK_SIZE, opts.count - start);
      const rows = Array.from({ length: chunkCount }, (_, offset) => {
        const ordinal = start + offset + 1;
        const spawnIncarnationId = randomUUID();
        return {
          taskId: opts.taskId,
          runtimeId: opts.runtimeId,
          roleId: opts.roleId,
          state: "working" as const,
          agentConfig: { type: "claude" as const, model: "sonnet" },
          pid: opts.pidBase + ordinal,
          worktreePath: `/tmp/${opts.namePrefix}-${String(ordinal)}`,
          branchName: `${opts.namePrefix}-${String(ordinal)}`,
          wireName: `${opts.namePrefix}-${String(ordinal)}`,
          executionGeneration,
          turnIncarnationId: spawnIncarnationId,
          turnEpoch,
          runtimeObservedState: "working" as const,
          runtimeObservedAt: seededAt,
          runtimeObservedSpawnIncarnationId: spawnIncarnationId,
          runtimeObservedTurnEpoch: turnEpoch,
          stoppedAt: null,
          lastSpawnAt: seededAt,
          runningMs: 0,
          runningSince: seededAt,
        };
      });
      const created = await tx.insert(agents).values(rows).returning({
        id: agents.id,
        taskId: agents.taskId,
        runtimeId: agents.runtimeId,
        pid: agents.pid,
        worktreePath: agents.worktreePath,
        executionGeneration: agents.executionGeneration,
        spawnIncarnationId: agents.turnIncarnationId,
        turnEpoch: agents.turnEpoch,
      });
      for (const row of created) {
        if (row.runtimeId === null || row.pid === null || row.spawnIncarnationId === null) {
          throw new Error(`bulk lifecycle seed produced an incomplete agent ${String(row.id)}`);
        }
        inserted.push({
          ...row,
          runtimeId: row.runtimeId,
          pid: row.pid,
          spawnIncarnationId: row.spawnIncarnationId,
        });
      }
    }

    const lifecycleRows: (typeof events.$inferInsert)[] = [];
    for (const agent of inserted) {
      const createdId = mintTaskEventId();
      const spawnRequestedId = mintTaskEventId();
      const spawnedId = mintTaskEventId();
      const stateId = mintTaskEventId();
      const base = {
        taskId: agent.taskId,
        agentId: agent.id,
        source: "system" as const,
        lifecycleSubjectKind: "agent" as const,
        lifecycleTaskId: agent.taskId,
        lifecycleAgentId: agent.id,
        createdAt: seededAt,
      };
      lifecycleRows.push(
        {
          ...base,
          id: createdId,
          eventType: "AgentLifecycleCreated",
          payload: {
            type: "AgentLifecycleCreated",
            agentId: agent.id,
            executionGeneration: agent.executionGeneration,
          },
          dedupeKey: `postgres-bulk-agent-lifecycle:${String(agent.id)}:created`,
          previousLifecycleEventId: null,
        },
        {
          ...base,
          id: spawnRequestedId,
          eventType: "AgentLifecycleSpawnRequested",
          payload: {
            type: "AgentLifecycleSpawnRequested",
            agentId: agent.id,
            runtimeId: agent.runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.spawnIncarnationId,
          },
          dedupeKey: `postgres-bulk-agent-lifecycle:${String(agent.id)}:spawn-requested`,
          previousLifecycleEventId: createdId,
        },
        {
          ...base,
          id: spawnedId,
          eventType: "AgentLifecycleSpawned",
          payload: {
            type: "AgentLifecycleSpawned",
            agentId: agent.id,
            runtimeId: agent.runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.spawnIncarnationId,
            pid: agent.pid,
            turnEpoch: agent.turnEpoch,
          },
          dedupeKey: `postgres-bulk-agent-lifecycle:${String(agent.id)}:spawned`,
          previousLifecycleEventId: spawnRequestedId,
        },
        {
          ...base,
          id: stateId,
          eventType: "AgentLifecycleStateChanged",
          payload: {
            type: "AgentLifecycleStateChanged",
            agentId: agent.id,
            runtimeId: agent.runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.spawnIncarnationId,
            turnEpoch: agent.turnEpoch,
            state: "working",
          },
          dedupeKey: `postgres-bulk-agent-lifecycle:${String(agent.id)}:state`,
          previousLifecycleEventId: spawnedId,
        },
      );
    }
    for (let start = 0; start < lifecycleRows.length; start += LIFECYCLE_INSERT_CHUNK_SIZE) {
      await tx
        .insert(events)
        .values(lifecycleRows.slice(start, start + LIFECYCLE_INSERT_CHUNK_SIZE));
    }

    await tx.execute(sql`
      UPDATE agents AS agent
         SET last_lifecycle_event_id = head.id,
             projection_updated_at = head.created_at
        FROM events AS head
       WHERE agent.task_id = ${opts.taskId}
         AND agent.runtime_id = ${opts.runtimeId}
         AND head.lifecycle_subject_kind = 'agent'
         AND head.lifecycle_task_id = agent.task_id
         AND head.lifecycle_agent_id = agent.id
         AND head.event_type = 'AgentLifecycleStateChanged'
         AND head.dedupe_key = 'postgres-bulk-agent-lifecycle:' || agent.id::text || ':state'
    `);

    return inserted;
  });
}

export interface EffectRowOptions {
  lifecycleEventId: string;
  taskId: string;
  kind: TaskEffectKind;
  target: string;
  /** Offset from the DATABASE clock, never the process clock. */
  availableInSeconds?: number;
  runtimeId?: string;
  agentId?: string;
  executionGeneration?: number;
}

/**
 * Insert a pending `task_effects` row directly.
 *
 * Uses `now() + interval` rather than a JS `Date` so availability is anchored to
 * the database clock — the property spec 9 exists to prove.
 */
export async function insertPendingEffect(
  session: PostgresSession,
  opts: EffectRowOptions,
): Promise<string> {
  const id = ulid();
  const runtimeOwned =
    opts.kind === "runtime_spawn" ||
    opts.kind === "runtime_stop" ||
    opts.kind === "runtime_wake" ||
    opts.kind === "runtime_input";
  await session.query(
    `INSERT INTO task_effect_origins(task_id,origin_key,semantic_hash,effect_count)
     VALUES($1,'lifecycle:'||$2,repeat('a',64),1)
     ON CONFLICT(task_id,origin_key) DO UPDATE SET effect_count=task_effect_origins.effect_count+1`,
    [opts.taskId, opts.lifecycleEventId],
  );
  await session.query(
    `INSERT INTO task_effects
       (id, origin_key, task_id, effect_kind, target, state, available_at,
        runtime_id, agent_id, execution_generation, origin_cycle, payload)
     VALUES ($1, 'lifecycle:'||$2, $3, $4, $5, 'pending', now() + ($6 * interval '1 second'),
             $7, $8, $9, 1, '{}'::jsonb)`,
    [
      id,
      opts.lifecycleEventId,
      opts.taskId,
      opts.kind,
      opts.target,
      opts.availableInSeconds ?? 0,
      runtimeOwned ? (opts.runtimeId ?? "runtime-1") : null,
      runtimeOwned ? (opts.agentId ?? "7") : null,
      runtimeOwned ? (opts.executionGeneration ?? 0) : null,
    ],
  );
  return id;
}

/**
 * Push a lease's expiry into the past using the DATABASE clock.
 *
 * Deliberately not a sleep and not a process-clock trick: `claimEffects` pins a
 * 30s TTL, and the recovery sweep compares `lease_expires_at < now()` in SQL, so
 * the only honest way to make a lease expired without waiting 30 real seconds is
 * to move the stored timestamp relative to `now()` on the server.
 */
export async function expireLease(session: PostgresSession, effectId: string): Promise<void> {
  await session.query(
    `UPDATE task_effects SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
    [effectId],
  );
}

/** Count rows through a connection that took part in no transaction. */
export async function countCommitted(
  env: PostgresTestEnv,
  table: string,
  where: string,
  params: (string | number)[],
): Promise<number> {
  const rows = await env.readCommitted<{ n: string }>(
    `SELECT count(*)::text AS n FROM ${table} WHERE ${where}`,
    params,
  );
  return Number(rows[0]?.n ?? "0");
}

/**
 * Clear a re-armed effect's exponential backoff using the DATABASE clock.
 *
 * `failEffect` sets `available_at = now() + 2^attempts seconds` when it re-arms,
 * so a swept row is deliberately not immediately claimable. Tests that want to
 * observe the NEXT claim pull availability forward rather than sleeping.
 */
export async function makeAvailable(session: PostgresSession, effectId: string): Promise<void> {
  await session.query(`UPDATE task_effects SET available_at = now() WHERE id = $1`, [effectId]);
}

/** Apply the same short server-side wait to present and replacement backends. */
export async function observeShortLockTimeout(pool: Pool) {
  const startup = pool.options.options;
  const initial =
    (await pool.query<{ value: string }>("SELECT current_setting('lock_timeout') AS value")).rows[0]
      ?.value ?? "0";
  pool.options.options = `${startup ?? ""} -c lock_timeout=250ms`.trim();
  const observation = instrumentPostgresPool(pool);
  observation.start();
  await pool.query("SET lock_timeout = '250ms'");
  return {
    timeouts: () => observation.queries.filter((query) => query.errorCode === "55P03"),
    async restore() {
      pool.options.options = startup;
      const clients = Reflect.get(pool, "_clients") as PoolClient[] | undefined;
      if (clients)
        await Promise.all(
          clients.map((client) =>
            client.query("SELECT set_config('lock_timeout', $1, false)", [initial]),
          ),
        );
      observation.restore();
    },
  };
}

/** Audit committed transient error states as well as the final state. */
export async function installAgentErrorAudit(
  session: PostgresSession,
  taskId: string,
  agentId: number,
) {
  const name = `contention_audit_${randomUUID().replaceAll("-", "")}`;
  await session.query(`
    CREATE TABLE ${name} (agent_id integer NOT NULL);
    CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.id = ${String(agentId)} AND NEW.state = 'errored'
         AND OLD.state IS DISTINCT FROM NEW.state THEN
        INSERT INTO ${name} VALUES (NEW.id);
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER ${name} AFTER UPDATE ON agents
      FOR EACH ROW EXECUTE FUNCTION ${name}();
  `);
  return {
    async assertClean(env: PostgresTestEnv) {
      await flushBackgroundWork();
      expect(await env.readCommitted(`SELECT * FROM ${name}`)).toEqual([]);
      expect(
        await env.readCommitted(
          "SELECT id FROM user_notifications WHERE task_id=$1 AND category='taskErrored'",
          [taskId],
        ),
      ).toEqual([]);
      expect(
        await env.readCommitted("SELECT red_notified_at FROM tasks WHERE id=$1", [taskId]),
      ).toEqual([{ red_notified_at: null }]);
      expect(
        await env.readCommitted("SELECT id FROM agents WHERE id=$1 AND state='errored'", [agentId]),
      ).toEqual([]);
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id=$1 AND event_type IN ('SpawnFailed','TaskFailed','ResultPublicationFailed')",
          [taskId],
        ),
      ).toEqual([]);
    },
    async drop() {
      await session.query(`
        DROP TRIGGER ${name} ON agents;
        DROP FUNCTION ${name}();
        DROP TABLE ${name};
      `);
    },
  };
}

/** Freeze accounting without conflating scheduling gates with failure episodes. */
export async function contentionAccounting(
  session: PostgresSession,
  effectId: string,
  agentId: number,
) {
  const [row] = await session.query(
    `
    SELECT e.attempts, e.retry_attempts, e.retry_first_failed_at, e.retry_gave_up_at, e.retry_last_error,
      e.auto_start_charged_at,
      a.restart_attempts, a.auto_start_count
    FROM task_effects e JOIN agents a ON a.id=$2 WHERE e.id=$1
  `,
    [effectId, agentId],
  );
  if (!row) throw new Error("missing contention accounting");
  return row;
}

/** Both persisted scheduling gates participate in exact-id claims. */
export async function contentionRetryTime(session: PostgresSession, effectId: string) {
  const [row] = await session.query<{ due: Date }>(
    `
    SELECT greatest(clock_timestamp(), available_at, retry_not_before) AS due
    FROM task_effects WHERE id=$1
  `,
    [effectId],
  );
  if (!row) throw new Error("missing contention retry gate");
  return row.due;
}

export async function attachTestRemote(
  session: { db: AppDb },
  { accountId, projectId }: { accountId: string; projectId: string },
  name = "origin",
  defaultBranch = "trunk",
) {
  const { insertProjectRemote } = await import("@/server/git/project-remotes");
  return session.db.transaction((tx) =>
    insertProjectRemote(tx, {
      accountId,
      projectId,
      name,
      defaultBranch,
      state: "attached",
      origin: "https://github.com",
      gitProvider: "github",
      repoUrl: "https://github.com/test/" + name,
      forgeRepoId: name === "origin" ? "42" : "43",
    }),
  );
}

export async function repositoryPreflight(session: PostgresSession) {
  const [counts] = await session.query<{
    routing: number;
    pending_roots: number;
    expiring_holders: number;
    fork_attempts: number;
    fork_batches: number;
    missing_bases: number;
    execution_continuations: number;
    execution_blockers: Array<{
      reason: string;
      task_id: string;
      owner_id: string;
      launch_effect_id: string | null;
      original_launch_effect_id: string | null;
      provision_effect_id: string | null;
      provision_state: string | null;
      credential_root_id: string | null;
      witness_command_id: string | null;
      assignment_input_id: string | null;
    }>;
  }>(readFileSync("scripts/task-repository-preflight.sql", "utf8"));
  if (!counts) throw new Error("Missing preflight counts");
  return counts;
}
