import { automaticRestartBudget } from "@/server/engine/idle-agent-rest";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { loadAgentManagerAuthority } from "./manager-authority";
import { assertLinkedRepoWorkspaceOwners } from "./linked-repos";
import { isPatHost } from "@/lib/manager-task";
import { z } from "zod";
import { normalizeMcpToolError, typedRuntimeFailureSchema } from "@/server/mcp/tool-errors";
import {
  resolveCodeTargetExecutionTarget,
  assertCodeTargetRepository,
  codeTargetWorktree,
} from "./code-target-launch";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  agents,
  projects,
  projectLinks,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { durableSpawnLaunchSchema } from "@/server/task-state/durable-spawn-launch";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { RuntimeSpawnAttempt } from "@/server/task-state/effects/runtime-spawn-contract";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { managerAuthorityRole } from "@/lib/manager-authority";
import { authorityForRuntime } from "@/server/runtime/connection";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { newWireCommandId } from "@/server/runtime/command-id";
import { isRuntimeAsleep } from "@/server/runtime/presence";
import { executeSpawnWorker, type ExecuteSpawnWorkerOptions, type respawnAgent } from "./lifecycle";
import { signMcpJwt, getMcpJwtSecret } from "@/server/mcp/auth";
import { formatTaskSessionClaim } from "@/server/mcp/session-claim";
import { resolveGitCredential } from "@/server/git/credentials";
import { credentialRepoIdentity } from "./credential-expiry";
import {
  resolveStoredAgentExecutionTarget,
  verifySpawnExecutionGeneration,
} from "./agent-execution-repo";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
/**
 * A durable launch's inputs. `restartBudget` overrides the budget derived from
 * the row at arming time, for a caller whose live claim already cleared the
 * idle-rest marker that made its start free.
 */
export type DurableSpawnOptions = ExecuteSpawnWorkerOptions & {
  restartBudget?: "charge" | "none";
};

/**
 * Commit the complete launch before the common dispatcher can admit runtime work.
 *
 * Without a session the launch is armed only onto an `idle` runtime: the
 * effect is durable demand that wakes it, and the dispatcher sends it under
 * whichever session the next handshake installs.
 */
export async function armDurableSpawnLaunch(opts: DurableSpawnOptions): Promise<string> {
  const authority = opts.authority ?? authorityForRuntime(opts.coordinatorRuntimeId);
  const spawnIncarnationId =
    opts.preparedLaunch?.spawnIncarnationId ?? opts.spawnIncarnationId ?? crypto.randomUUID();
  const [identity] = await opts.db
    .select({
      wireName: agents.wireName,
      source: agents.source,
      taskKind: tasks.kind,
      workflowId: tasks.workflowId,
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(eq(agents.id, opts.workerAgentId));
  if (!identity) throw new Error("Spawn principal disappeared");
  const serializeRepo = <T extends { expiresAt?: Date | null }>(repo: T) => ({
    ...repo,
    expiresAt: repo.expiresAt?.toISOString() ?? null,
  });
  const launch = durableSpawnLaunchSchema.parse(
    JSON.parse(
      JSON.stringify({
        initialPrompt: opts.preparedLaunch?.initialPrompt ?? opts.initialPrompt,
        adapterType: opts.adapterType,
        model: opts.model,
        ...(opts.effort === undefined ? {} : { effort: opts.effort }),
        jwtRole: managerAuthorityRole(identity),
        gitConfig: opts.gitConfig ? serializeRepo(opts.gitConfig) : null,
        linkedRepos: (opts.linkedRepos ?? []).map(serializeRepo),
        codeTargetLaunch: opts.codeTargetLaunch ?? opts.spawnAttempt?.codeTargetLaunch,
      }),
    ),
  );
  const requestId = opts.runtimeCommandId ?? newWireCommandId();
  return opts.db.transaction(async (tx) => {
    if (authority) {
      await authority.assertHeld(tx);
    } else {
      const [runtime] = await tx
        .select({ status: runtimes.status })
        .from(runtimes)
        .where(eq(runtimes.id, opts.coordinatorRuntimeId))
        .for("share");
      if (!isRuntimeAsleep(runtime?.status)) {
        throw new Error("Spawn runtime session is unavailable");
      }
    }
    const [task] = await tx
      .select({ id: tasks.id, kind: tasks.kind, workflowId: tasks.workflowId })
      .from(tasks)
      .innerJoin(agents, eq(agents.taskId, tasks.id))
      .where(eq(agents.id, opts.workerAgentId))
      .for(TASK_ROW_LOCK, { of: tasks });
    if (!task) throw new Error("Spawn task disappeared");
    if (isPatHost(task)) throw new McpToolError("PAT hosts cannot run agents");
    const [state] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, task.id))
      .for("update");
    const [agent] = await tx
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.id, opts.workerAgentId),
          eq(agents.runtimeId, opts.coordinatorRuntimeId),
          eq(agents.executionGeneration, opts.executionGeneration),
          ...(opts.preparedLaunch ? [eq(agents.turnIncarnationId, spawnIncarnationId)] : []),
          isNull(agents.pid),
        ),
      )
      .for("update");
    if (!agent || !state || state.phase === "closed" || state.outcome !== null)
      throw new Error("Spawn owner changed before arming");
    const [competing] = await tx
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, task.id),
          eq(taskEffects.agentId, String(agent.id)),
          eq(taskEffects.executionGeneration, agent.executionGeneration),
          inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
          inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
        ),
      );
    if (competing) return competing.id;
    if (agent.turnIncarnationId !== spawnIncarnationId) {
      const requested = await appendAndProjectAgentLifecycle(tx, {
        taskId: task.id,
        agentId: agent.id,
        previousLifecycleEventId: agent.lastLifecycleEventId,
        dedupeKey: `durable-spawn:${requestId}`,
        source: "system",
        subjectAlreadyLocked: true,
        payload: {
          type: "AgentLifecycleSpawnRequested",
          agentId: agent.id,
          runtimeId: opts.coordinatorRuntimeId,
          executionGeneration: opts.executionGeneration,
          spawnIncarnationId,
          ...(agent.turnIncarnationId === null
            ? {}
            : { replacesStoppedIncarnationId: agent.turnIncarnationId }),
        },
      });
      if (!requested.applied) throw new Error("Durable spawn lost its lifecycle owner");
    }
    const intents = preallocateEffectIntents([
      {
        kind: "runtime_spawn",
        target: String(agent.id),
        payload: {
          requestId,
          restartBudget: opts.restartBudget ?? automaticRestartBudget(agent),
          autoResumeOnQuota: opts.autoResumeOnQuota,
          ...(opts.userCommandId === undefined ? {} : { userCommandId: opts.userCommandId }),
          launch,
          ...(launch.codeTargetLaunch === undefined
            ? {}
            : { codeTargetLaunch: launch.codeTargetLaunch }),
        },
        runtimeOwner: {
          runtimeId: opts.coordinatorRuntimeId,
          agentId: String(agent.id),
          executionGeneration: opts.executionGeneration,
          spawnIncarnationId,
        },
      },
    ]);
    const effectId = intents[0]?.id;
    if (!effectId) throw new Error("Spawn effect allocation failed");
    const armed = await armOriginKeyEffects(
      tx,
      {
        taskId: task.id,
        originCycle: state.cycle,
        originKey: stableTaskEffectOriginKey("durable_spawn", requestId),
      },
      intents,
    );
    const spawn = armed.find((effect) => effect.effectKind === "runtime_spawn");
    if (!spawn) throw new Error("Spawn effect is missing");
    return spawn.id;
  });
}

/** Inline dispatch is optional. The effect and its expiry budget survive the caller. */
export async function executeDurableSpawn(opts: DurableSpawnOptions): Promise<void> {
  const effectId = await armDurableSpawnLaunch(opts);

  // A failure signal can rearm the same row while the first ACK is in flight.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const dispatch: { refusal?: McpToolError; runtimeError?: Error } = {};
    await runEffectSweep(opts.db, {
      kinds: NORMAL_RUNTIME_EFFECT_KINDS,
      effectIds: [effectId],
      limit: 1,
      handlers: {
        ...EFFECT_HANDLERS,
        runtime_spawn: async (effect, context) => {
          const outcome = await EFFECT_HANDLERS.runtime_spawn(effect, context);
          // Only a typed marker from this dispatch supplies public refusal copy.
          // Persisted lastError text can include historical diagnostic exceptions.
          if (outcome.outcome === "compensated") {
            if (outcome.marker) dispatch.refusal = new McpToolError(outcome.marker.message);
            dispatch.runtimeError = outcome.typedRuntimeFailure?.error;
          }
          return outcome;
        },
      },
    });
    const [effect] = await opts.db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
    if (effect?.state === "dead") {
      if (dispatch.runtimeError) throw normalizeMcpToolError(dispatch.runtimeError);
      const result = z
        .object({ typedRuntimeFailure: typedRuntimeFailureSchema.optional() })
        .safeParse(effect.result);
      const publicFailure = result.success ? result.data.typedRuntimeFailure : undefined;
      if (publicFailure) {
        throw new McpToolError(publicFailure.message, {
          failure: true,
          safePublicMessage: publicFailure.message,
        });
      }
      throw dispatch.refusal ?? new Error(effect.lastError ?? "Spawn failed");
    }
    if (effect?.state !== "pending") return;
  }
}

export async function dispatchDurableSpawnLaunch(
  db: AppDb,
  attempt: RuntimeSpawnAttempt,
  authority: SessionAuthority,
  dispatchOptions: NonNullable<Parameters<typeof respawnAgent>[2]>,
): Promise<undefined | "stale"> {
  const launch = durableSpawnLaunchSchema.parse(attempt.launch);
  const [agent] = await db
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.id, attempt.agentId),
        eq(agents.runtimeId, attempt.runtimeId),
        eq(agents.executionGeneration, attempt.executionGeneration),
        eq(agents.turnIncarnationId, attempt.spawnIncarnationId),
        isNull(agents.pid),
      ),
    );
  const [task] = await db.select().from(tasks).where(eq(tasks.id, attempt.taskId));
  if (!agent || !task || isPatHost(task)) return "stale";
  const executionTarget = await resolveCodeTargetExecutionTarget(task, () =>
    resolveStoredAgentExecutionTarget(db, agent),
  );
  if (
    (await verifySpawnExecutionGeneration(db, {
      agentId: agent.id,
      runtimeId: attempt.runtimeId,
      generation: attempt.executionGeneration,
      snapshot: executionTarget.snapshot,
      worktreePath: agent.worktreePath,
      authority,
    })) === "stale"
  )
    return "stale";
  const restoreRepo = <T extends { expiresAt?: string | null }>(repo: T) => ({
    ...repo,
    expiresAt: repo.expiresAt ? new Date(repo.expiresAt) : null,
  });
  let gitConfig = launch.gitConfig ? restoreRepo(launch.gitConfig) : null;
  let linkedRepos = launch.linkedRepos.map(restoreRepo);
  const codeTargetLaunch = attempt.codeTargetLaunch ?? launch.codeTargetLaunch;
  if (task.codeTarget && agent.wireName === "coordinator") {
    if (!codeTargetLaunch || !gitConfig) throw new Error("Code target launch owner is missing");

    assertCodeTargetRepository(task, executionTarget, codeTargetLaunch);
    gitConfig = {
      ...gitConfig,
      worktree: codeTargetWorktree(codeTargetLaunch, task.codeTarget.baseBranch),
    };
  }
  if (attempt.credentialReissueRoot !== undefined) {
    const identity = attempt.credentialReissueRepo;
    const matches = [...(gitConfig ? [gitConfig] : []), ...linkedRepos].filter(
      (repo) => credentialRepoIdentity(repo.repoUrl) === identity,
    );
    const failedRepo = matches[0];
    if (matches.length !== 1 || !failedRepo?.credentialProjectId)
      throw new Error("Expired spawn repository owner is absent");
    const [project] = await db
      .select({ repoUrl: projects.repoUrl })
      .from(projects)
      .where(eq(projects.id, failedRepo.credentialProjectId));
    if (!project?.repoUrl || credentialRepoIdentity(project.repoUrl) !== identity)
      throw new Error("Expired spawn repository changed");
    const credential = await resolveGitCredential(db, {
      projectId: failedRepo.credentialProjectId,
      op: "fetch",
      actor: null,
      fresh: true,
    });

    const replace = <T extends { repoUrl: string }>(repo: T): T =>
      credentialRepoIdentity(repo.repoUrl) === identity
        ? {
            ...repo,
            gitToken: credential.envelope,
            authScheme: credential.authScheme,
            coverageFence: credential.coverageFence,
            expiresAt: credential.expiresAt,
          }
        : repo;
    gitConfig = gitConfig ? replace(gitConfig) : null;
    linkedRepos = linkedRepos.map(replace);
  }
  const mcpSessionToken = await signMcpJwt(
    {
      sub: agent.wireName,
      task: formatTaskSessionClaim(task.number),
      projectId: task.projectId,
      role: managerAuthorityRole({ ...agent, taskKind: task.kind, workflowId: task.workflowId }),
      executionGeneration: attempt.executionGeneration,
    },
    getMcpJwtSecret(),
  );
  await executeSpawnWorker({
    db,
    coordinatorRuntimeId: attempt.runtimeId,
    workerAgentId: attempt.agentId,
    executionGeneration: attempt.executionGeneration,
    initialPrompt: launch.initialPrompt,
    mcpSessionToken,
    adapterType: launch.adapterType,
    model: launch.model,
    effort: launch.effort,
    gitConfig,
    codeTargetLaunch,
    linkedRepos,
    autoResumeOnQuota: attempt.autoResumeOnQuota ?? false,
    authority,
    spawnAttempt: attempt,
    spawnIncarnationId: attempt.spawnIncarnationId,
    beforeSpawnDispatch: dispatchOptions.beforeSpawnDispatch,
    spawnDispatchFenceForLaunch: dispatchOptions.spawnDispatchFenceForLaunch,
    spawnDispatchPolicyForLaunch: dispatchOptions.spawnDispatchPolicyForLaunch,
  });
  return undefined;
}

/** Check repository/link ownership under the common dispatch transaction. */
export async function assertDurableSpawnRepositories(
  tx: Tx,
  attempt: RuntimeSpawnAttempt,
): Promise<void> {
  const launch = attempt.launch;
  if (!launch && attempt.firstStartLinkedRepos === undefined) return;
  const [task] = await tx
    .select({ projectId: tasks.projectId, kind: tasks.kind, workflowId: tasks.workflowId })
    .from(tasks)
    .where(eq(tasks.id, attempt.taskId));
  if (!task) throw new Error("Spawn task disappeared");
  if (isPatHost(task)) throw new McpToolError("PAT hosts cannot run agents");
  const linkedRepos = launch?.linkedRepos ?? attempt.firstStartLinkedRepos ?? [];
  if (linkedRepos.length > 0 && !(await loadAgentManagerAuthority(tx, attempt.agentId))) {
    throw new McpToolError("Linked repository spawn authority changed");
  }
  await assertLinkedRepoWorkspaceOwners(tx, {
    taskId: attempt.taskId,
    runtimeId: attempt.runtimeId,
    repos: linkedRepos,
  });
  const repos = launch?.gitConfig ? [launch.gitConfig] : [];
  for (const repo of repos.sort((a, b) =>
    (a.credentialProjectId ?? "").localeCompare(b.credentialProjectId ?? ""),
  )) {
    if (!repo.credentialProjectId) continue;
    const [project] = await tx
      .select({ repoUrl: projects.repoUrl })
      .from(projects)
      .where(eq(projects.id, repo.credentialProjectId))
      .for("share");
    if (
      !project?.repoUrl ||
      credentialRepoIdentity(project.repoUrl) !== credentialRepoIdentity(repo.repoUrl)
    ) {
      throw new Error("Durable spawn repository changed");
    }
    if (repo.credentialProjectId !== task.projectId) {
      const [link] = await tx
        .select({ id: projectLinks.id })
        .from(projectLinks)
        .where(
          and(
            eq(projectLinks.sourceProjectId, task.projectId),
            eq(projectLinks.targetProjectId, repo.credentialProjectId),
          ),
        )
        .for("share");
      if (!link) throw new Error("Durable spawn repository link changed");
    }
  }
}
