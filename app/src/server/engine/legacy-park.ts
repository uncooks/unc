import { bindingMatches, gitTokenBinding, sealedEnvelopeSchema } from "@/lib/sealed-secret";
import { convertedPushOwner } from "./converted-push-owner";
import { lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import { RetiredParkSiblingError } from "@/server/runtime/command-errors";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import {
  agentLifecycleEventPayloadSchema,
  taskLifecycleEventPayloadSchema,
} from "@/lib/lifecycle-events";
import {
  agents,
  artifacts,
  events,
  gitPushRequests,
  projects,
  roles,
  spawnCredentialWitnesses,
  taskEffects,
  tasks,
  type AgentExecutionRepo,
} from "@/server/db/schema";
import {
  canonicalRepoUrl,
  effectiveGitRepoUrl,
  pullRequestBelongsToRepository,
} from "@/server/git/repo-url";
import { runtimeCommandBodySchema } from "@/server/runtime/protocol";
import { legacyParkSchema, type LegacyPark } from "@/server/git/verified-repository-owner";
import { forgeSourceSchema } from "@/server/git/source-authority-schema";
import { observeRemoteAutomationAnchor } from "@/server/git/remote-connection";
import {
  readTaskExecutionRepository,
  pinnedRepositoryMatchesSnapshot,
  type PinnedExecutionRepository,
} from "@/server/git/task-repository";
import { replayAgentLifecycleChain } from "@/server/lifecycle/reducer";
import { loadTaskLifecycleReplay } from "@/server/lifecycle/projector";
import { SessionSupersededError, type AppDbOrTx } from "@/server/runtime/session-authority";
import { gitOwnersMatch } from "./repo";
import { isRuntimeEligibleForTask } from "./runtime-pinning";
import { freezeCodeTargetLaunch } from "./code-target-launch";
import {
  EXECUTION_REPO_INVALIDATED,
  hasUnverifiedRemovedCheckout,
  removedCheckoutSnapshot,
} from "./agent-execution-repo";
import { runningReviewHeadShaForValidator } from "./validation-review-checkout";

type Agent = typeof agents.$inferSelect;
type Task = typeof tasks.$inferSelect;
type Effect = typeof taskEffects.$inferSelect;

// Only a provider-verified token send binds a historical commit to its
// destination. A cached request ID and a URL-only success are insufficient.
function publishedHead(row: typeof gitPushRequests.$inferSelect, pin: PinnedExecutionRepository) {
  const fence = row.credentialFence;
  if (
    row.state !== "succeeded" ||
    !row.completedAt ||
    !row.headSha ||
    !/^[0-9a-f]{40}$/.test(row.headSha) ||
    !row.command ||
    !row.sendAttempts ||
    !row.dispatchInstanceId ||
    row.renewalCommand ||
    row.renewalRequestId ||
    !fence ||
    !("checkout" in fence) ||
    row.gitProvider !== pin.verifiedOwner.provider ||
    row.forgeRepoId !== pin.verifiedOwner.repositoryId ||
    row.repoUrl !== pin.savedUrl ||
    row.projectId !== pin.ref.projectId
  )
    return null;
  const body = { ...row.command };
  delete body.probeAuthority;
  const result = runtimeCommandBodySchema.safeParse(body);
  if (!result.success || result.data.type !== "GitPush") return null;
  const cmd = result.data;
  const exact = cmd.pinned;
  return cmd.pushId === row.id &&
    cmd.agentId === String(row.coordinatorAgentId) &&
    cmd.branch === row.branch &&
    cmd.prePushHookTimeoutSecs === row.timeoutSeconds &&
    (cmd.expectedRemoteHeadSha ?? null) === row.expectedRemoteHeadSha &&
    (cmd.mergeCheckBase ?? null) === row.mergeCheckBase &&
    cmd.repoUrl === pin.repoUrl &&
    cmd.gitToken &&
    gitOwnersMatch(cmd.verifiedOwner, pin.verifiedOwner) &&
    exact?.taskId === row.taskId &&
    exact.worktreePath === fence.checkout.worktreePath &&
    exact.expectedExecutionGeneration === fence.checkout.expectedExecutionGeneration &&
    exact.expectedSpawnIncarnationId === fence.checkout.expectedSpawnIncarnationId &&
    gitOwnersMatch(fence.checkout.verifiedOwner, pin.verifiedOwner) &&
    exact.sourceSha === fence.sourceSha &&
    (!exact.sourceSha || exact.sourceSha === row.headSha)
    ? row.headSha
    : null;
}

// A confirmed scalar token command can corroborate its own coordinator's
// original pin. It cannot certify a published SHA for validator disk checks.
async function originalCheckoutPush(
  db: AppDbOrTx,
  row: typeof gitPushRequests.$inferSelect,
  agent: Agent,
  pin: PinnedExecutionRepository,
) {
  const cmd = row.command;
  if (
    cmd?.type !== "GitPush" ||
    Object.hasOwn(cmd, "pinned") ||
    Object.hasOwn(cmd, "verifiedOwner") ||
    row.coordinatorAgentId !== agent.id ||
    row.runtimeId !== agent.runtimeId ||
    row.branch !== agent.branchName ||
    row.codeTargetEpoch !== null ||
    !row.sendAttempts ||
    !row.dispatchInstanceId ||
    cmd.pushId !== row.id ||
    cmd.agentId !== String(agent.id) ||
    cmd.repoUrl !== row.repoUrl ||
    cmd.branch !== row.branch ||
    cmd.prePushHookTimeoutSecs !== row.timeoutSeconds ||
    (cmd.expectedRemoteHeadSha ?? null) !== row.expectedRemoteHeadSha ||
    (cmd.mergeCheckBase ?? null) !== row.mergeCheckBase ||
    (row.gitProvider === "github"
      ? cmd.authScheme !== "github_token"
      : cmd.authScheme !== "gitlab_private_token" && cmd.authScheme !== "gitlab_oauth")
  )
    return false;
  const token = sealedEnvelopeSchema.safeParse(cmd.gitToken);
  if (!token.success || !bindingMatches(token.data.bind, gitTokenBinding(pin.repoUrl)))
    return false;
  const owner = await convertedPushOwner(db, row, false, "park");
  return owner?.generation === agent.executionGeneration && owner.baseBranch === pin.baseBranch;
}

/** Called under task and agent locks before rotating the parked incarnation. */
export async function legacyParkedResume(
  tx: AppDbOrTx,
  task: typeof tasks.$inferSelect,
  agent: typeof agents.$inferSelect,
  runtimeId: string,
  wake = false,
  sibling = false,
): Promise<AgentExecutionRepo | undefined | null> {
  const old = agent.executionRepo;
  if (
    old?.kind !== "git" ||
    old.readOnly ||
    (old.verifiedOwner && old.effectiveRepoUrl) ||
    !agent.worktreePath
  )
    return;
  if (!task.remoteId) return null;
  const [role] = agent.roleId
    ? await tx
        .select({ validator: roles.isValidator })
        .from(roles)
        .where(
          and(
            eq(roles.id, agent.roleId),
            eq(roles.projectId, task.projectId),
            isNull(roles.deletedAt),
          ),
        )
    : [];
  const coordinator = agent.wireName === "coordinator";
  if (!role && !coordinator) return null;
  // An active Result pass still owns its checkout after a role edit.
  const validator =
    !coordinator &&
    (role?.validator === true || (await runningReviewHeadShaForValidator(tx, agent.id)) !== null);
  if (validator && (wake || sibling)) return null;
  if (coordinator && !preservesPark(task, agent.branchName)) return null;

  if (
    old.verifiedOwner !== undefined ||
    old.effectiveRepoUrl !== undefined ||
    old.legacyPark ||
    agent.source !== "runtime" ||
    agent.pid !== null ||
    !agent.turnIncarnationId ||
    agent.runtimeId !== runtimeId ||
    task.runtimeId !== runtimeId ||
    agent.taskId !== task.id ||
    agent.executionProjectId !== task.projectId ||
    old.projectId !== task.projectId ||
    agent.workspaceCleanedAt ||
    agent.workspaceCleanClaimId ||
    !agent.branchName ||
    agent.errorType === EXECUTION_REPO_INVALIDATED
  )
    return null;
  const pin = await readTaskExecutionRepository(tx, task);
  if (pin.kind !== "pinned" || pin.verifiedOwner.provider !== old.gitProvider) return null;
  // Remote insertion canonicalizes an explicit HTTPS default port. Keep the
  // literal execution URL for the volume while requiring the exact TLS route.
  try {
    if (
      (pin.savedUrl !== old.repoUrl && pin.savedUrl !== canonicalRepoUrl(old.repoUrl)) ||
      pin.repoUrl !== effectiveGitRepoUrl(old.repoUrl)
    )
      return null;
  } catch {
    return null;
  }
  const parent = agent.worktreePath.slice(0, agent.worktreePath.lastIndexOf("/") + 1);
  if (
    !parent.startsWith("/") ||
    !/\/worktrees\/[^/]+\/$/.test(parent) ||
    parent + String(agent.id) !== agent.worktreePath
  )
    return null;
  if (!sibling && !(await matchingBucket(tx, agent, pin, parent))) return null;
  const pushes = await tx
    .select()
    .from(gitPushRequests)
    .where(
      or(
        eq(gitPushRequests.taskId, task.id),
        and(
          eq(gitPushRequests.projectId, task.projectId),
          eq(gitPushRequests.forgeRepoId, pin.verifiedOwner.repositoryId),
          eq(gitPushRequests.state, "succeeded"),
        ),
      ),
    );
  let proven = task.codeTarget?.repository.forgeRepoId === pin.verifiedOwner.repositoryId;
  const heads = new Set<string>();
  for (const push of pushes) {
    if (
      push.taskId === task.id &&
      (push.projectId !== task.projectId ||
        (push.repoUrl !== old.repoUrl && push.repoUrl !== pin.savedUrl) ||
        push.gitProvider !== old.gitProvider ||
        (push.forgeRepoId !== null && push.forgeRepoId !== pin.verifiedOwner.repositoryId) ||
        (push.command?.verifiedOwner &&
          !gitOwnersMatch(push.command.verifiedOwner, pin.verifiedOwner)))
    )
      return null;
    if (
      !proven &&
      coordinator &&
      !task.codeTarget &&
      push.taskId === task.id &&
      push.state === "succeeded" &&
      (await originalCheckoutPush(tx, push, agent, pin))
    )
      proven = true;
    const head = publishedHead(push, pin);
    if (head) {
      heads.add(head);
      if (push.taskId === task.id) proven = true;
    }
  }
  if (!validator) {
    const prs = await tx
      .select({ projectId: artifacts.projectId, url: artifacts.prUrl, data: artifacts.refData })
      .from(artifacts)
      .where(and(eq(artifacts.taskId, task.id), eq(artifacts.type, "pr")));
    for (const pr of prs) {
      if (pr.data.repository === undefined) continue;
      const source = forgeSourceSchema.safeParse(pr.data.repository);
      if (
        !source.success ||
        (pr.projectId !== null && pr.projectId !== task.projectId) ||
        source.data.provider !== old.gitProvider ||
        source.data.host !== new URL(pin.verifiedOwner.forgeOrigin).host ||
        source.data.forgeRepoId !== pin.verifiedOwner.repositoryId ||
        !pullRequestBelongsToRepository(pr.url, old.repoUrl, old.gitProvider)
      )
        return null;
      proven = true;
    }
  }
  if (!proven) return null;
  const localBranch = validator ? undefined : await assignedTip(tx, agent);
  if (localBranch === null) return null;
  const park = legacyParkSchema.safeParse({
    frozenRepoUrl: old.repoUrl,
    runtimeId,
    executionGeneration: agent.executionGeneration,
    spawnIncarnationId: agent.turnIncarnationId,
    worktreePath: agent.worktreePath,
    publishedHeads: [...heads].sort(),
    ...(localBranch ? { localBranch } : {}),
    ...(wake ? { wakeGeneration: agent.executionGeneration + 1 } : {}),
  });
  if (!park.success) return null;
  return {
    ...old,
    effectiveRepoUrl: pin.repoUrl,
    verifiedOwner: pin.verifiedOwner,
    legacyPark: park.data,
  };
}

export function preservesPark(task: Task, branch: string, frozen = freezeCodeTargetLaunch(task)) {
  return (
    isDeepStrictEqual(frozen, freezeCodeTargetLaunch(task)) &&
    (!frozen || (frozen.mode === "preserve" && frozen.branch === branch))
  );
}

async function appliedFacts(db: AppDbOrTx, agent: Agent) {
  if (!agent.lastLifecycleEventId) return [];
  const rows = await db
    .select()
    .from(events)
    .where(
      and(
        eq(events.lifecycleTaskId, agent.taskId),
        eq(events.lifecycleSubjectKind, "agent"),
        eq(events.lifecycleAgentId, agent.id),
      ),
    );
  const replay = replayAgentLifecycleChain(
    rows,
    agent.taskId,
    agent.id,
    agent.lastLifecycleEventId,
  );
  return replay.orderedEvents
    .filter((row) => replay.appliedEventIds.has(row.id))
    .map((row) => ({
      ...row,
      payload: agentLifecycleEventPayloadSchema.parse(row.payload),
    }));
}

// A poll reports reachable commits before the assigned ref. Even the last
// commit in a merge batch need not be the checked-out tip.
async function assignedTip(db: AppDbOrTx, agent: Agent) {
  const branch = agent.branchName;
  let headSha: string | null | undefined;
  for (const { source, payload: f } of await appliedFacts(db, agent)) {
    if (
      source !== "runtime" ||
      (f.type !== "WorktreeChanged" && f.type !== "CommitDetected") ||
      f.streamObsoleteReason ||
      f.runtimeId !== agent.runtimeId ||
      f.executionGeneration !== agent.executionGeneration ||
      f.spawnIncarnationId !== agent.turnIncarnationId
    )
      continue;
    if (f.type === "WorktreeChanged" && f.assignedBranch === branch)
      headSha = f.assignedBranchHead?.toLowerCase() ?? null;
    if (
      f.type === "CommitDetected" &&
      f.branch === branch &&
      headSha &&
      f.sha.toLowerCase() !== headSha
    )
      headSha = null;
  }
  return headSha === null ? null : headSha ? { branch, headSha } : { branch };
}

async function bucketRows(
  db: AppDbOrTx,
  agentId: number,
  runtimeId: string,
  parent: string,
  dispatch = false,
) {
  return db
    .select({ agent: agents, task: tasks, accountId: projects.accountId })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(agents.runtimeId, runtimeId),
        ne(agents.id, agentId),
        dispatch ? undefined : isNull(agents.workspaceCleanedAt),
        sql`starts_with(${agents.worktreePath}, ${parent})`,
      ),
    )
    .orderBy(agents.id);
}

async function matchingBucket(
  db: AppDbOrTx,
  agent: Agent,
  pin: PinnedExecutionRepository,
  parent: string,
) {
  if (!agent.runtimeId || agent.executionRepo?.kind !== "git") return false;
  const rows = await bucketRows(db, agent.id, agent.runtimeId, parent);
  for (const row of rows) {
    const repo = row.agent.executionRepo;
    if (
      row.accountId !== pin.ref.accountId ||
      repo?.kind !== "git" ||
      repo.gitProvider !== pin.verifiedOwner.provider ||
      repo.projectId !== row.task.projectId
    )
      return false;
    const other =
      row.task.id === agent.taskId ? pin : await readTaskExecutionRepository(db, row.task);
    if (
      other.kind !== "pinned" ||
      other.repoUrl !== pin.repoUrl ||
      !gitOwnersMatch(other.verifiedOwner, pin.verifiedOwner)
    )
      return false;
    if (repo.verifiedOwner === undefined && repo.effectiveRepoUrl === undefined) {
      if (repo.repoUrl !== agent.executionRepo.repoUrl) return false;
    } else if (
      repo.effectiveRepoUrl !== pin.repoUrl ||
      !pinnedRepositoryMatchesSnapshot(other, repo)
    )
      return false;
  }
  return true;
}

type Sibling = NonNullable<LegacyPark["siblings"]>[number];

// Read-only corroboration: never prepare a credential or take ownership of
// another launch. A concurrent installation can retire the sibling park.
export function prepareParkSiblings(
  db: import("@/server/db/client").AppDb,
  id: number,
  park: LegacyPark,
  pin: PinnedExecutionRepository,
) {
  return db
    .transaction((tx) => parkSiblings(tx, id, park, pin), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    })
    .catch(() => {
      throw conflict();
    });
}
async function parkSiblings(
  db: AppDbOrTx,
  id: number,
  park: LegacyPark,
  pin: PinnedExecutionRepository,
  dispatch?: "mark" | "send",
) {
  const parent = park.worktreePath.slice(0, park.worktreePath.lastIndexOf("/") + 1);
  const rows = await bucketRows(db, id, park.runtimeId, parent, !!dispatch);
  const siblings: Sibling[] = [];
  const expected = new Set(park.siblings?.map((s) => s.agentId));
  for (const { agent, task, accountId } of rows) {
    if (agent.workspaceCleanedAt) {
      const witness = park.siblings?.find((s) => s.agentId === String(agent.id));
      if (witness) {
        if (witness.worktreePath !== agent.worktreePath || accountId !== pin.ref.accountId)
          throw conflict();
        if (dispatch === "send") throw new RetiredParkSiblingError();
        expected.delete(witness.agentId);
      }
      continue;
    }
    const repo = agent.executionRepo;
    if (
      accountId !== pin.ref.accountId ||
      repo?.kind !== "git" ||
      repo.projectId !== task.projectId ||
      repo.gitProvider !== pin.verifiedOwner.provider ||
      effectiveGitRepoUrl(repo.repoUrl) !== pin.repoUrl
    )
      throw conflict();
    const other = await readTaskExecutionRepository(db, task);
    if (
      other.kind !== "pinned" ||
      other.repoUrl !== pin.repoUrl ||
      !gitOwnersMatch(other.verifiedOwner, pin.verifiedOwner) ||
      ((repo.effectiveRepoUrl || repo.verifiedOwner) &&
        !pinnedRepositoryMatchesSnapshot(other, repo))
    )
      throw conflict();
    const agentId = String(agent.id);
    if (dispatch && !expected.has(agentId)) continue;
    if (
      repo.repoUrl !== park.frozenRepoUrl ||
      task.runtimeId !== park.runtimeId ||
      !(await isRuntimeEligibleForTask(db, park.runtimeId, task.id))
    )
      continue;
    const anchor = await observeRemoteAutomationAnchor(db, other.ref);
    if (
      !anchor ||
      anchor.forgeRepoId !== pin.verifiedOwner.repositoryId ||
      anchor.provider !== pin.verifiedOwner.provider
    )
      continue;
    if (dispatch) {
      expected.delete(agentId);
      continue;
    }
    if (
      agent.pid !== null ||
      agent.workspaceCleanClaimId ||
      agent.worktreePath !== parent + agentId ||
      repo.readOnly ||
      agent.errorType === EXECUTION_REPO_INVALIDATED
    )
      continue;
    let proof = repo.legacyPark;
    if (!proof && !repo.verifiedOwner) {
      const wake = await pendingPredecessor(db, agent);
      if (wake === null) continue;
      const snapshot = await legacyParkedResume(
        db,
        task,
        wake ?? agent,
        park.runtimeId,
        !!wake,
        true,
      );
      if (snapshot?.kind === "git") proof = snapshot.legacyPark;
    }
    const tip = proof?.localBranch;
    if (
      !proof ||
      !tip?.headSha ||
      proof.runtimeId !== park.runtimeId ||
      proof.worktreePath !== agent.worktreePath ||
      proof.frozenRepoUrl !== park.frozenRepoUrl ||
      tip.branch !== agent.branchName ||
      (proof.wakeGeneration ?? proof.executionGeneration) !== agent.executionGeneration
    )
      continue;
    siblings.push({
      agentId,
      executionGeneration: proof.executionGeneration,
      spawnIncarnationId: proof.spawnIncarnationId,
      worktreePath: proof.worktreePath,
      branch: tip.branch,
      headSha: tip.headSha,
    });
  }
  if (dispatch && expected.size) throw conflict();
  return siblings;
}

function conflict() {
  return new SessionSupersededError("Parked repository evidence is unavailable");
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export function wakeIncarnation(key: string, runtimeId: string) {
  const digest = hash(`${key}:${runtimeId}`);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

// undefined: no outstanding owner; null: not provably an unsent dormant wake.
// The repair result commits with the child, independently of parent settlement.
async function pendingPredecessor(db: AppDbOrTx, agent: Agent, required?: Effect) {
  if (!agent.turnIncarnationId || !agent.runtimeId) return null;
  const target = String(agent.id);
  const [wake, duplicate] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        eq(taskEffects.agentId, target),
        eq(taskEffects.executionGeneration, agent.executionGeneration),
        eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId),
        inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    )
    .limit(2);
  if (!wake) return required ? null : undefined;
  if (
    duplicate ||
    wake.effectKind !== "runtime_wake" ||
    wake.target !== target ||
    wake.runtimeId !== agent.runtimeId ||
    (required && required.id !== wake.id) ||
    wake.state === "ambiguous" ||
    wake.ambiguousAt ||
    wake.ambiguityDetail ||
    wake.dispatchedAt ||
    wake.dispatchConnectionSeq !== null ||
    wake.dispatchInstanceId !== null ||
    (wake.attemptState !== null && wake.attemptState !== "claimed") ||
    !wake.originKey.startsWith("lifecycle:") ||
    agent.wireName !== "coordinator" ||
    agent.executionGeneration < 1
  )
    return null;
  const [witness] = await db
    .select({ id: spawnCredentialWitnesses.commandId })
    .from(spawnCredentialWitnesses)
    .where(eq(spawnCredentialWitnesses.effectId, wake.id))
    .limit(1);
  if (witness) return null;
  const replay = await loadTaskLifecycleReplay(db, agent.taskId);
  const resumed = replay.orderedEvents.find((e) => `lifecycle:${e.id}` === wake.originKey);
  if (!resumed || !replay.appliedEventIds.has(resumed.id)) return null;
  const resume = taskLifecycleEventPayloadSchema.parse(resumed.payload);
  if (
    resume.type !== "TaskResumed" ||
    !resume.dormantEventId ||
    !replay.appliedEventIds.has(resume.dormantEventId) ||
    !replay.orderedEvents.some(
      (e) => e.id === resume.dormantEventId && e.eventType === "TaskBecameDormant",
    )
  )
    return null;
  const prior = agent.executionGeneration - 1;
  const key = `conversation_wake:${target}:${prior}:${hash(resume.dormantEventId)}`;
  if (wakeIncarnation(key, agent.runtimeId) !== agent.turnIncarnationId) return null;
  const [repair] = await db
    .select({ result: taskEffects.result })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        eq(taskEffects.target, target),
        eq(taskEffects.effectKind, "db_repair"),
        eq(taskEffects.originKey, `conversation_wake:${key}`),
        sql`${taskEffects.payload}->>'repairKey'=${key}`,
      ),
    );
  if (
    !isDeepStrictEqual(repair?.result, {
      childEffectId: wake.id,
      spawnIncarnationId: agent.turnIncarnationId,
      executionGeneration: agent.executionGeneration,
    })
  )
    return null;
  const [stop] = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        eq(taskEffects.target, target),
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.originKey, `lifecycle:${resume.dormantEventId}`),
        eq(taskEffects.agentId, target),
        eq(taskEffects.executionGeneration, prior),
        eq(taskEffects.runtimeId, agent.runtimeId),
        sql`${taskEffects.payload}->>'reason'='dormancy park'`,
      ),
    );
  if (!stop?.spawnIncarnationId) return null;
  const facts = await appliedFacts(db, agent);
  const exit = facts.findIndex(
    ({ source, payload: f }) =>
      source === "runtime" &&
      f.type === "AgentLifecycleExited" &&
      !f.streamObsoleteReason &&
      f.runtimeId === agent.runtimeId &&
      f.executionGeneration === prior &&
      f.spawnIncarnationId === stop.spawnIncarnationId,
  );
  if (
    exit < 0 ||
    !facts
      .slice(exit + 1)
      .some(
        ({ source, payload: f }) =>
          source === "system" &&
          f.type === "AgentLifecycleSpawnRequested" &&
          f.runtimeId === agent.runtimeId &&
          f.executionGeneration === agent.executionGeneration &&
          f.spawnIncarnationId === agent.turnIncarnationId,
      )
  )
    return null;
  return { ...agent, executionGeneration: prior, turnIncarnationId: stop.spawnIncarnationId };
}

// Caller holds task, agent and exact effect lease. A cleared dispatch stamp
// alone cannot exclude a previous send (e.g. cleanup rejection).
export async function preparePendingPark(
  tx: Parameters<typeof lockActiveEffectLeaseForCommit>[0],
  task: Task,
  agent: Agent,
  effect: Effect,
  commandId: string,
  frozen?: ReturnType<typeof freezeCodeTargetLaunch>,
) {
  const checkoutRemoved = hasUnverifiedRemovedCheckout(agent);
  if (
    !agent.turnIncarnationId ||
    !effect.runtimeId ||
    (!checkoutRemoved &&
      (!agent.worktreePath ||
        agent.executionRepo?.kind !== "git" ||
        agent.executionRepo.readOnly ||
        agent.executionRepo.verifiedOwner ||
        agent.workspaceCleanedAt ||
        agent.workspaceCleanClaimId))
  )
    return "lost";
  if (
    effect.attemptState !== "claimed" ||
    effect.dispatchedAt ||
    effect.dispatchConnectionSeq !== null ||
    effect.dispatchInstanceId !== null ||
    effect.ambiguousAt ||
    effect.ambiguityDetail ||
    effect.processAbsentAtSeq !== null ||
    effect.processAbsentInstanceId !== null
  )
    return "uncertain";
  const [receipt] = await tx
    .select({ id: spawnCredentialWitnesses.commandId })
    .from(spawnCredentialWitnesses)
    .where(
      or(
        eq(spawnCredentialWitnesses.effectId, effect.id),
        eq(spawnCredentialWitnesses.commandId, commandId),
        and(
          eq(spawnCredentialWitnesses.agentId, agent.id),
          eq(spawnCredentialWitnesses.generation, agent.executionGeneration),
          eq(spawnCredentialWitnesses.incarnation, agent.turnIncarnationId),
        ),
      ),
    )
    .limit(1);
  if (receipt) return "uncertain";
  let snapshot;
  if (checkoutRemoved) snapshot = await removedCheckoutSnapshot(tx, task, agent, true);
  else {
    if (
      effect.effectKind !== "runtime_wake" ||
      !task.remoteId ||
      (task.codeTarget && (!frozen || !preservesPark(task, frozen.branch, frozen)))
    )
      return "missing";
    const prior = await pendingPredecessor(tx, agent, effect);
    if (!prior) return "missing";
    snapshot = await legacyParkedResume(tx, task, prior, effect.runtimeId, true);
  }
  if (!snapshot) return "missing";
  // History replay can outlast the lease even while we hold its row lock.
  if (
    !effect.leaseToken ||
    (
      await lockActiveEffectLeaseForCommit(
        tx,
        {
          id: effect.id,
          leaseToken: effect.leaseToken,
          attemptState: "claimed",
        },
        effect,
      )
    ).outcome !== "applied"
  )
    return "lost";
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Locked task, exact stopped successor and unsent start lease.
  await tx.update(agents).set({ executionRepo: snapshot }).where(eq(agents.id, agent.id));
  return "prepared";
}

export async function assertParkDispatch(
  db: AppDbOrTx,
  task: Task,
  id: number,
  wireName: string,
  park: LegacyPark | undefined,
  frozen?: ReturnType<typeof freezeCodeTargetLaunch>,
  phase: "mark" | "send" = "send",
) {
  if (!park?.localBranch) return;
  if (
    wireName === "coordinator" &&
    (!!task.codeTarget !== !!frozen || !preservesPark(task, park.localBranch.branch, frozen))
  )
    throw conflict();
  const pin = await readTaskExecutionRepository(db, task);
  if (pin.kind !== "pinned") throw conflict();
  try {
    await parkSiblings(db, id, park, pin, phase);
  } catch (error) {
    if (error instanceof RetiredParkSiblingError) throw error;
    throw conflict();
  }
}
