import { schedulerAdmissionSchema } from "./admission-context";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { schedulerAdmissionFromWitness } from "./admission";
import { usageProbeCommandId } from "@/server/runtime/derived-command-id";
import { and, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, projects, runtimes, tasks } from "@/server/db/schema";
import { LIVE_AGENT_STATES } from "@/server/task-state/runtime-capacity";
import {
  listWorktreesCommand,
  queryClaudeUsageCommand,
  sendRuntimeCommand,
} from "@/server/runtime/commands";
import {
  LIST_WORKTREES_MAX_CHECK_PATHS,
  parseWorktreePathCheckResult,
  type CommandAckMessage,
} from "@/server/runtime/protocol";
import { runtimeAdmissionHooks, withSchedulerAdmission } from "./admission";
import type { RuntimeStageContext, RuntimeStageResult } from "./types";

/**
 * Prefer a live agent's cwd, with the manager role preferred within each tier.
 * Retained nonlive worktrees are a fallback. Both tiers are scoped to the same
 * project and runtime; newest agent id makes ties deterministic.
 */
async function resolveManagerWorktreeForTask(
  db: AppDb,
  taskId: string,
  runtimeId: string,
  check: (paths: string[]) => Promise<CommandAckMessage["result"]>,
): Promise<string | null> {
  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!task) return null;

  const liveRank = sql<number>`CASE WHEN ${inArray(agents.state, [...LIVE_AGENT_STATES])} THEN 0 ELSE 1 END`;
  const managerRank = sql<number>`CASE WHEN ${agents.roleId} = ${projects.managerRoleId} THEN 0 ELSE 1 END`;
  let after: { managerRank: number; id: number } | undefined;
  // A nonlive cwd can be known missing but still needed as a future cleanup
  // token. Check fallback paths on the owning runtime without modifying them.
  for (let page = 0; page < 10_000; page += 1) {
    const owners = await db
      .select({ worktreePath: agents.worktreePath, id: agents.id, liveRank, managerRank })
      .from(agents)
      .innerJoin(tasks, eq(tasks.id, agents.taskId))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(
        and(
          eq(tasks.projectId, task.projectId),
          eq(agents.runtimeId, runtimeId),
          ne(agents.worktreePath, ""),
          after
            ? and(
                eq(liveRank, 1),
                or(
                  gt(managerRank, after.managerRank),
                  and(eq(managerRank, after.managerRank), lt(agents.id, after.id)),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(liveRank, managerRank, desc(agents.id))
      .limit(LIST_WORKTREES_MAX_CHECK_PATHS);
    const first = owners[0];
    if (!first) return null;
    if (first.liveRank === 0) return first.worktreePath;

    const paths = [...new Set(owners.map((owner) => owner.worktreePath))];
    const result = parseWorktreePathCheckResult(await check(paths), paths);
    // Only explicit path-check evidence proves a path missing; an ordinary
    // listing supplies no absence evidence.
    const missing = new Set(result.missingPaths ?? []);
    const available = owners.find((owner) => !missing.has(owner.worktreePath));
    if (available) return available.worktreePath;
    if (owners.length < LIST_WORKTREES_MAX_CHECK_PATHS) return null;
    after = owners.at(-1);
  }
  return null;
}

/** One durable per-runtime usage intent; concurrent producers retain their seq and deadline. */
export async function runUsageProbeStage(
  context: RuntimeStageContext,
): Promise<RuntimeStageResult> {
  const admission = runtimeAdmissionHooks(context);
  const db = withSchedulerAdmission(context.db, admission);
  const [intent] = await db
    .select()
    .from(runtimes)
    .where(eq(runtimes.id, context.runtimeId))
    .limit(1);
  if (!intent?.usageProbeDueAt || intent.usageProbeBlockedAt)
    return { more: false, nextDueAt: null };
  const cooldown = intent.lastUsageProbeAt
    ? new Date(intent.lastUsageProbeAt.getTime() + 15 * 60_000)
    : context.now;
  const due = new Date(Math.max(cooldown.getTime(), intent.usageProbeDueAt.getTime()));
  if (due > context.now) return { more: false, nextDueAt: due };
  const dispatchFence = Object.assign(
    async (dispatch: () => void) => {
      await db.transaction(async (tx) => {
        const [runtime] = await tx
          .select()
          .from(runtimes)
          .where(eq(runtimes.id, context.runtimeId))
          .limit(1);
        if (!runtime?.usageProbeDueAt || runtime.usageProbeBlockedAt) return;
        await admission.beforeCommit?.(tx);
        dispatch();
      });
    },
    {
      policy: admission.witness
        ? usageProbeDispatchPolicy.descriptor(admission.witness)
        : undefined,
    },
  );
  const cwd = intent.usageProbeTaskId
    ? await resolveManagerWorktreeForTask(
        db,
        intent.usageProbeTaskId,
        context.runtimeId,
        async (checkPaths) => {
          const ack = await sendRuntimeCommand(
            context.runtimeId,
            listWorktreesCommand({ pageSize: 1, checkPaths }),
            undefined,
            context.authority,
            undefined,
            undefined,
            dispatchFence,
          );
          return ack.result;
        },
      )
    : null;
  if (!cwd) return { more: false, nextDueAt: new Date(context.now.getTime() + 60_000) };
  // Witness the probe before any frame can leave, in its own commit: only the
  // probe this session sent may block further probes with its result, and a
  // frame can reach the runtime even when the fence transaction rolls back.
  await db.transaction(async (tx) => {
    await tx
      .update(runtimes)
      .set({ usageProbeSentSeq: intent.usageProbeSeq })
      .where(and(eq(runtimes.id, context.runtimeId), isNull(runtimes.usageProbeBlockedAt)));
    await admission.beforeCommit?.(tx);
  });
  await sendRuntimeCommand(
    context.runtimeId,
    queryClaudeUsageCommand(cwd),
    undefined,
    context.authority,
    usageProbeCommandId(context.runtimeId, intent.usageProbeSeq),
    undefined,
    dispatchFence,
  );
  await db.transaction(async (tx) => {
    await tx
      .update(runtimes)
      .set({
        lastUsageProbeAt: context.now,
        eventsSinceLastUsageProbe: 0,
        usageProbeDueAt: null,
      })
      .where(
        and(eq(runtimes.id, context.runtimeId), eq(runtimes.usageProbeSeq, intent.usageProbeSeq)),
      );
  });
  const [current] = await db
    .select({ due: runtimes.usageProbeDueAt })
    .from(runtimes)
    .where(eq(runtimes.id, context.runtimeId))
    .limit(1);
  return { more: false, nextDueAt: current?.due ?? null };
}

const usageProbeDispatchPolicy = defineDispatchPolicy(
  "usage-probe",
  schedulerAdmissionSchema,
  async ({ db }, witness, dispatch) => {
    const admission = schedulerAdmissionFromWitness(db, witness);
    const admitted = withSchedulerAdmission(db, admission);
    await admitted.transaction(async (tx) => {
      const [runtime] = await tx
        .select()
        .from(runtimes)
        .where(eq(runtimes.id, witness.runtimeId))
        .limit(1);
      if (!runtime?.usageProbeDueAt || runtime.usageProbeBlockedAt) return;
      await admission.beforeCommit?.(tx);
      dispatch?.();
    });
  },
);
