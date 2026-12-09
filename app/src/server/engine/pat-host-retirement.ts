import { patHostSql } from "@/lib/manager-task";
import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { isPatHost } from "@/lib/manager-task";
import type { AppDb } from "@/server/db/client";
import { agents, events, tasks, taskStates } from "@/server/db/schema";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import type { DueWorkJob } from "@/server/scheduler/due-work";

const stopKey = (agentId: number, generation: number, incarnation: string | null) =>
  `pat-host-retirement:${String(agentId)}:${String(generation)}:${incarnation ?? "legacy"}`;

/** The journal is the durable one-shot marker; runtime effects own offline retry. */
export async function retirePatHostAgent(
  db: AppDb,
  taskId: string,
  agentId: number,
): Promise<void> {
  const [scope] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  if (!scope) return;
  await commitOptionalTaskCardMutation(
    db,
    {
      taskId,
      projectId: scope.projectId,
      writerKind: "agent",
      entitySources: ["agents", "task_effects"],
      signals: [{ tag: "agentChanged" }],
      retryTerminalLease: true,
    },
    async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
      if (!task || !isPatHost(task)) return { changed: false, value: null };
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId))
        .for("update");
      const [agent] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.taskId, taskId)))
        .for("update");
      if (
        !state ||
        agent?.source !== "runtime" ||
        !agent.runtimeId ||
        (agent.turnIncarnationId === null && agent.executionGeneration !== 0) ||
        !agent.lastLifecycleEventId
      )
        return { changed: false, value: null };
      const dedupeKey = stopKey(agent.id, agent.executionGeneration, agent.turnIncarnationId);
      const [recorded] = await tx
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, taskId), eq(events.dedupeKey, dedupeKey)))
        .limit(1);
      if (recorded) return { changed: false, value: null };
      const [intent] = preallocateEffectIntents([
        {
          kind: "runtime_stop" as const,
          target: String(agent.id),
          payload: { reason: "PAT host retirement", patHostRetirement: true },
          runtimeOwner: {
            runtimeId: agent.runtimeId,
            agentId: String(agent.id),
            executionGeneration: agent.executionGeneration,
            ...(agent.turnIncarnationId === null
              ? {}
              : { spawnIncarnationId: agent.turnIncarnationId }),
          },
        },
      ]);
      if (!intent) throw new Error("PAT host stop intent missing");
      const result = await appendAndProjectAgentLifecycle(tx, {
        taskId,
        agentId,
        dedupeKey,
        previousLifecycleEventId: agent.lastLifecycleEventId,
        source: "system",
        subjectAlreadyLocked: true,
        payload: {
          type: "AgentLifecycleStopRequested",
          agentId,
          runtimeId: agent.runtimeId,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: agent.turnIncarnationId,
          reason: "PAT host retirement",
        },
        lockOwners: () => Promise.resolve(),
        onApplied: async (ownerTx, event) => {
          await ownerTx
            .update(agents)
            .set({ intentionalStopAt: new Date(), stopReason: "pat_host_retired" })
            .where(eq(agents.id, agentId));
          await armLifecycleEffects(
            ownerTx,
            {
              taskId,
              lifecycleEventId: event.id,
              originCycle: state.cycle,
            },
            [intent],
          );
          return { value: null, taskViewsChanged: true };
        },
      });
      return { changed: result.applied, value: null };
    },
  );
}

/** Registered at startup on every replica; journal checks and owner locks converge replicas. */
function patHostRetirementCandidatesQuery(db: AppDb, limit: number) {
  return db
    .select({ taskId: agents.taskId, agentId: agents.id })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(
      and(
        patHostSql(tasks),
        sql`${agents.source} = 'runtime'`,
        isNotNull(agents.runtimeId),
        or(isNotNull(agents.turnIncarnationId), eq(agents.executionGeneration, 0)),
        isNotNull(agents.lastLifecycleEventId),
        sql`NOT EXISTS (SELECT 1 FROM ${events} WHERE ${events.taskId} = ${agents.taskId}
          AND ${events.dedupeKey} = 'pat-host-retirement:' || ${agents.id}::text || ':' ||
          ${agents.executionGeneration}::text || ':' || coalesce(${agents.turnIncarnationId}, 'legacy'))`,
      ),
    )
    .orderBy(agents.id)
    .limit(limit);
}

export function createPatHostRetirementJob(
  db: AppDb,
): DueWorkJob<{ taskId: string; agentId: number }> {
  return {
    planCases: () => [
      {
        key: "pat-host-retirement:claim",
        selectiveOn: ["kind", "task_id"],
        build: (db) => patHostRetirementCandidatesQuery(db, 4).getSQL(),
      },
    ],
    name: "pat-host-retirement",
    pollMs: 5000,
    concurrency: 1,
    drainBacklog: true,
    claim: (connection, { limit }) => patHostRetirementCandidatesQuery(connection, limit),
    run: async ({ taskId, agentId }) => {
      await retirePatHostAgent(db, taskId, agentId);
      return { next: null };
    },
    complete: async () => {
      /* The journal and effect commit together. */
    },
  };
}
