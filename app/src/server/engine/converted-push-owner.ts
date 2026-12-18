import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { normalizeBranchName } from "@/lib/git-ref";
import { fullGitShaSchema } from "@/server/db/json-types";
import {
  agents,
  events,
  gitPushRequests,
  projectGitRemotes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { legacyOriginId } from "@/server/git/legacy-authority";
import { sameRepositoryUrl } from "@/server/git/repo-url";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { persistedPush } from "./persisted-push";

type GitPushRequestRow = typeof gitPushRequests.$inferSelect;

// A scalar git_push is not a runtime-owned effect. Generation is monotone,
// so a coordinator still at zero cannot have reset. Otherwise require a
// launch before the original reservation, not just before a retry. The
// runtime can corroborate that same incarnation after the reservation.
async function witnessedPushGeneration(
  db: AppDbOrTx,
  row: GitPushRequestRow,
  firstId: string,
  generation: number,
) {
  const identity = JSON.stringify({
    agentId: row.coordinatorAgentId,
    runtimeId: row.runtimeId,
    executionGeneration: generation,
  });
  const [proof] = await db
    .select({ id: events.id })
    .from(events)
    .innerJoin(gitPushRequests, eq(gitPushRequests.id, firstId))
    .where(
      and(
        eq(events.lifecycleTaskId, row.taskId),
        eq(events.lifecycleAgentId, row.coordinatorAgentId),
        eq(events.eventType, "AgentLifecycleSpawned"),
        eq(events.source, "runtime"),
        sql`${events.payload} @> ${identity}::jsonb AND NOT (${events.payload} ? 'streamObsoleteReason')`,
        sql`exists (select 1 from events launch
        where launch.lifecycle_task_id = ${events.lifecycleTaskId}
          and launch.lifecycle_agent_id = ${events.lifecycleAgentId}
          and launch.event_type = 'AgentLifecycleSpawnRequested'
          and launch.payload @> ${identity}::jsonb
          and launch.payload->>'spawnIncarnationId' = ${events.payload}->>'spawnIncarnationId'
          and launch.created_at < ${gitPushRequests.createdAt})`,
      ),
    )
    .limit(1);
  return !!proof;
}

/** Offline conversion permits terminal settlement and read-only park corroboration, never dispatch or renewal. */
export async function convertedPushOwner(
  db: AppDbOrTx,
  row: GitPushRequestRow,
  lock: boolean,
  purpose: "landing" | "unsent" | "park" = "landing",
) {
  if (
    (purpose !== "unsent"
      ? (row.origin !== "auto" && row.origin !== "manual") ||
        row.state !== "succeeded" ||
        !row.completedAt ||
        !fullGitShaSchema.safeParse(row.headSha).success
      : row.origin !== "auto" ||
        row.sendAttempts !== 0 ||
        (row.state !== "dispatching" && row.state !== "failed")) ||
    !row.forgeRepoId ||
    !row.ownerEffectId ||
    (row.credentialFence && "checkout" in row.credentialFence)
  )
    return null;
  const query = db
    .select({
      accountId: projectGitRemotes.accountId,
      remoteId: tasks.remoteId,
      runtimeId: tasks.runtimeId,
      target: tasks.codeTarget,
      targetEpoch: tasks.codeTargetEpoch,
      snap: agents.executionRepo,
      agentGeneration: agents.executionGeneration,
      effect: taskEffects,
      base: tasks.baseBranch,
    })
    .from(tasks)
    .innerJoin(projectGitRemotes, eq(projectGitRemotes.id, tasks.remoteId))
    .innerJoin(agents, eq(agents.taskId, tasks.id))
    .innerJoin(taskEffects, eq(taskEffects.taskId, tasks.id))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(tasks.id, row.taskId),
        eq(tasks.projectId, row.projectId),
        eq(projectGitRemotes.projectId, row.projectId),
        eq(projectGitRemotes.state, "attached"),
        sql`${projectGitRemotes.repositoryConflictRevision} is null`,
        eq(projectGitRemotes.repoUrl, row.repoUrl),
        eq(projectGitRemotes.gitProvider, row.gitProvider),
        eq(projectGitRemotes.forgeRepoId, row.forgeRepoId),
        eq(agents.id, row.coordinatorAgentId),
        eq(agents.wireName, "coordinator"),
        eq(agents.runtimeId, row.runtimeId),
        eq(agents.branchName, row.branch),
        eq(taskEffects.id, row.ownerEffectId),
        eq(taskEffects.effectKind, "git_push"),
        eq(taskEffects.originCycle, taskStates.cycle),
        inArray(
          taskEffects.state,
          purpose === "park" ? ["pending", "leased", "succeeded"] : ["pending", "leased"],
        ),
        sql`${taskEffects.retryGaveUpAt} is null`,
      ),
    );
  const [owner] = lock ? await query.for("share") : await query;
  if (!owner) return null;
  const { accountId, snap, effect, agentGeneration } = owner;
  const base = normalizeBranchName(owner.base);
  if (
    owner.remoteId !== legacyOriginId({ accountId, projectId: row.projectId }) ||
    (owner.runtimeId !== null && owner.runtimeId !== row.runtimeId) ||
    (owner.target ? owner.targetEpoch : null) !== row.codeTargetEpoch ||
    (effect.executionGeneration !== null && effect.executionGeneration !== agentGeneration) ||
    !base.ok ||
    !base.value ||
    base.value !== owner.base ||
    (owner.target && owner.target.baseBranch !== owner.base) ||
    (snap &&
      (snap.kind !== "git" ||
        snap.readOnly ||
        snap.projectId !== row.projectId ||
        snap.gitProvider !== row.gitProvider ||
        !sameRepositoryUrl(snap.repoUrl, row.repoUrl, row.gitProvider) ||
        (snap.verifiedOwner && snap.verifiedOwner.repositoryId !== row.forgeRepoId)))
  )
    return null;
  const chain = db
    .select()
    .from(gitPushRequests)
    .where(eq(gitPushRequests.ownerEffectId, row.ownerEffectId));
  const attempts = lock ? await chain.for("share") : await chain;
  const current = persistedPush(owner.effect, attempts)?.current;
  if (!current || !isDeepStrictEqual(current, row)) return null;
  // A later reservation supersedes write authority, not independent evidence
  // of the parked checkout from a confirmed push on the same generation.
  if (purpose !== "park" && !(await latestRequest(db, row))) return null;
  if (
    effect.executionGeneration === null &&
    agentGeneration !== 0 &&
    (!snap || !(await witnessedPushGeneration(db, row, effect.target, agentGeneration)))
  )
    return null;
  return { generation: agentGeneration, baseBranch: base.value };
}

export async function latestRequest(db: AppDbOrTx, row: GitPushRequestRow) {
  const [newer] = await db
    .select({ id: gitPushRequests.id })
    .from(gitPushRequests)
    .where(
      and(
        eq(gitPushRequests.taskId, row.taskId),
        sql`(${gitPushRequests.createdAt}, ${gitPushRequests.id}) >
          (select created_at, id from git_push_requests where id = ${row.id})`,
      ),
    )
    .orderBy(desc(gitPushRequests.createdAt))
    .limit(1);
  return !newer;
}
