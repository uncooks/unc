import { legacyOriginId } from "@/server/git/legacy-authority";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { resultMemberMergeCommands, resultAttemptPublications } from "@/server/db/schema";
import { linkedRequestNumber } from "./linked-request";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { applicableForgeAutomation } from "@/lib/forge-automation";
import type { AppDb } from "@/server/db/client";
import { assertNormalProviderDispatch } from "@/server/db/provider-dispatch-lease";
import { assertHeldNormalDispatchAuthority } from "@/server/db/normal-work-authority";
import type { ProviderTerminalTaskLock } from "./provider-terminal";
import {
  agents,
  gitPushRequests,
  resultAttempts,
  resultItems,
  taskResults,
  tasks,
  taskStates,
  forgeSelfOperations,
  projectGitRemotes,
  credentialAccounts,
  gitReviewRequests,
  providerEventReceipts,
  resultReviews,
} from "@/server/db/schema";
import { effectiveGitRepoUrl } from "@/server/git/repo-url";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { holdSigningRules } from "@/server/git/remote-branch-rules";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import {
  currentRemoteSelection,
  finishRemoteFence,
  lockMemberPublicationRemote,
  lockProjectCoverage,
  lockRemoteCoverage,
  lockRemoteFenceTarget,
  requireRemoteSelection,
  type RemoteAnchor,
} from "@/server/git/remote-connection";
import { loadGoalPublicationOwner } from "@/server/task-state/effects/goal-publication-owner";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import {
  lockActiveEffectLeaseAtGrant,
  lockActiveEffectLeaseForCommit,
} from "@/server/task-state/effects/lease";
import type { Tx } from "@/server/task-state/tx";
import type { ProviderOperation } from "@/server/runtime/protocol";
import { pinnedKey, prMarker } from "./pinned-pr-key";
import {
  providerMergeReceiptSelection,
  providerReviewHasExactBinding,
} from "./provider-merge-checkpoint";
import { exactLockedMemberDesignation, hasCurrentResultPublicationOwner } from "./publication";
import { gitPushOwnerMatches, gitPushActor } from "../git-push-requests";
import { sharedOwner } from "./pr-cleanup";

const lease = z.strictObject({ id: z.string(), leaseToken: z.string() });
const source = z.strictObject({
  taskId: z.string(),
  projectId: z.string(),
  cycle: z.number().int(),
  baseBranch: z.string().min(1),
  headBranch: z.string().min(1),
});
const publication = source.extend({
  pushRequestId: z.string(),
  coordinatorAgentId: z.number().int(),
  executionGeneration: z.number().int(),
  headSha: z.string().regex(/^[0-9a-f]{40,64}$/),
  producer: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("push"), effect: lease.nullable() }),
    z.strictObject({ kind: z.literal("result"), effect: lease }),
  ]),
});
const pinnedOwnerSchema = z.union([
  publication,
  source.extend({
    terminal: z.literal(true),
    producer: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("archive"),
        actor: z.string(),
        effect: z.null(),
        journalId: z.uuid().nullable(),
        number: z.number().int().positive().nullable(),
      }),
      z.strictObject({
        kind: z.literal("member"),
        effect: lease,
        commandId: z.string(),
        claim: z.string().nullable(),
        number: z.number().int().positive(),
        sha: z.string(),
        requestId: z.string(),
      }),
    ]),
  }),
  source.extend({
    producer: z.strictObject({ kind: z.literal("cleanup"), effect: lease }),
    operationId: z.uuid(),
  }),
]);
export type PublicationSource = z.infer<typeof publication>;
export type PinnedOwner = z.infer<typeof pinnedOwnerSchema>;
export const pinnedCallSchema = z.strictObject({
  owner: pinnedOwnerSchema,
  operationId: z.uuid().optional(),
  number: z.number().int().positive().optional(),
  reviewLinkId: z.string().optional(),
});
export type PinnedCall = z.infer<typeof pinnedCallSchema>;
export interface PinnedFence {
  owner: PinnedOwner;
  anchor: RemoteAnchor;
  repository: { repoUrl: string; provider: "github" | "gitlab"; host: string; forgeRepoId: string };
}
function refuse(): never {
  throw new CoverageChangedError();
}

export const pinnedFenceRemoteSelection = {
  remoteId: projectGitRemotes.id,
  accountId: projectGitRemotes.accountId,
  repoUrl: projectGitRemotes.repoUrl,
};
export interface MemberPinnedFenceRemote {
  taskId: string;
  projectId: string;
  remote: { remoteId: string; accountId: string; repoUrl: string } | null;
}

export async function preparePinnedFence(
  db: AppDb,
  input: PinnedOwner,
  memberScope?: MemberPinnedFenceRemote,
) {
  const owner = pinnedOwnerSchema.parse(input);
  const [remote] =
    memberScope &&
    "terminal" in owner &&
    owner.producer.kind === "member" &&
    memberScope.taskId === owner.taskId &&
    memberScope.projectId === owner.projectId
      ? [memberScope.remote]
      : await db
          .select(pinnedFenceRemoteSelection)
          .from(tasks)
          .innerJoin(projectGitRemotes, eq(tasks.remoteId, projectGitRemotes.id))
          .where(
            and(
              eq(tasks.id, owner.taskId),
              eq(tasks.projectId, owner.projectId),
              eq(projectGitRemotes.projectId, owner.projectId),
            ),
          );
  if (!remote) return refuse();
  const { anchor } = await requireRemoteSelection(
    db,
    { remoteId: remote.remoteId, accountId: remote.accountId, projectId: owner.projectId },
    "publication",
  );
  const { provider, forgeRepoId } = anchor;
  const { repoUrl } = remote;
  if (!forgeRepoId || effectiveGitRepoUrl(repoUrl) !== anchor.repoUrl) return refuse();
  return {
    owner,
    anchor,
    repository: { repoUrl, provider, forgeRepoId, host: new URL(anchor.repoUrl).host },
  };
}

/**
 * One forge branch at a time, across tasks and projects attached to the same
 * repository. With `nonWaiting` a held branch raises typed contention, so the
 * caller may take it in any lock order.
 */
export async function lockPinnedBranch(
  tx: AppDbOrTx,
  anchor: Pick<RemoteAnchor, "provider" | "repoUrl" | "forgeRepoId">,
  branch: string,
  options: { nonWaiting?: true } = {},
) {
  const key = JSON.stringify([
    anchor.provider,
    new URL(anchor.repoUrl).host,
    anchor.forgeRepoId,
    branch,
  ]);
  if (!options.nonWaiting) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`);
    return;
  }
  const { rows } = await tx.execute<{ acquired: boolean }>(
    sql`select pg_try_advisory_xact_lock(hashtextextended(${key},0)) as acquired`,
  );
  if (!rows[0]?.acquired) throw new RowLockBusyError("forge.branch");
}

async function goalMode(
  tx: Tx,
  o: PublicationSource,
): Promise<"publish" | "skip_goal_owner" | "defer_goal_owner" | "inspect"> {
  const goal = await loadGoalPublicationOwner(tx, o.taskId, o.cycle);
  if (!goal) return "publish";
  if (o.producer.kind === "push")
    return goal.id === o.producer.effect?.id ? "publish" : "skip_goal_owner";
  return goal.state === "leased" || goal.state === "pending" ? "defer_goal_owner" : "inspect";
}

// A superseded landing has no credential requirement. This early check cannot
// authorize I/O: claim, dispatch and settlement repeat it under the owner locks.
export async function pinnedGoalMode(tx: Tx, o: PublicationSource) {
  const [goal] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, o.taskId), eq(tasks.projectId, o.projectId), eq(tasks.kind, "goal")))
    .for(TASK_ROW_LOCK);
  if (!goal) return "publish" as const;
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, o.taskId))
    .for("update");
  if (state?.phase !== "assess" || state.cycle !== o.cycle) return refuse();
  return goalMode(tx, o);
}

async function fencePinnedOwner(
  tx: Tx,
  anchor: RemoteAnchor,
  o: PinnedOwner,
  options: {
    usePostLockClock?: true;
    memberStatusRead?: "request" | "response";
    terminalTask?: { task: typeof tasks.$inferSelect; lock: ProviderTerminalTaskLock };
  } = {},
) {
  if (
    !anchor.remoteId ||
    !anchor.forgeRepoId ||
    anchor.projectId !== o.projectId ||
    anchor.purpose !== "publication"
  )
    return refuse();
  const remoteId = anchor.remoteId;
  const member = "terminal" in o && o.producer.kind === "member";
  const terminalTask =
    member &&
    options.terminalTask?.task.id === o.taskId &&
    options.terminalTask.lock.holds(tx, o.taskId)
      ? options.terminalTask.task
      : undefined;
  if (
    !terminalTask ||
    !(await assertHeldNormalDispatchAuthority(tx, anchor.accountId, o.projectId, {
      terminalProjectWriteLock: true,
    }))
  )
    await assertNormalProviderDispatch(tx, anchor.accountId, o.projectId);
  const remote = member
    ? await lockMemberPublicationRemote(tx, {
        accountId: anchor.accountId,
        projectId: o.projectId,
        remoteId,
      })
    : await (async () => {
        await lockRemoteFenceTarget(tx, anchor);
        const [row] = await tx
          .select()
          .from(projectGitRemotes)
          .where(eq(projectGitRemotes.id, remoteId));
        return row;
      })();
  const task =
    terminalTask ??
    (await tx.select().from(tasks).where(eq(tasks.id, o.taskId)).for(TASK_ROW_LOCK))[0];
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, o.taskId))
    .for("update");
  if (
    !remote ||
    remote.repositoryConflictRevision ||
    remote.state !== "attached" ||
    remote.forgeRepoId !== anchor.forgeRepoId ||
    effectiveGitRepoUrl(remote.repoUrl) !== anchor.repoUrl ||
    remote.gitProvider !== anchor.provider ||
    remote.projectId !== o.projectId ||
    remote.accountId !== anchor.accountId ||
    !task ||
    task.remoteId !== remote.id ||
    task.projectId !== o.projectId ||
    (task.codeTarget && !("terminal" in o) && o.producer.kind !== "result") ||
    (!("operationId" in o) && o.producer.kind !== "archive" && task.baseBranch !== o.baseBranch) ||
    task.deliveryCode !== "required" ||
    !state ||
    state.cycle !== o.cycle
  )
    return refuse();
  await lockPinnedBranch(tx, anchor, o.headBranch);
  const ref = o.producer.effect;
  const held = ref
    ? await (
        options.usePostLockClock && member
          ? lockActiveEffectLeaseAtGrant
          : lockActiveEffectLeaseForCommit
      )(tx, ref)
    : null;
  const effect = held?.outcome === "applied" ? held.effect : null;
  if (ref && (!effect || effect.taskId !== task.id || effect.originCycle !== o.cycle))
    return refuse();
  if ("terminal" in o) {
    const producer = o.producer;
    if (
      task.codeTarget &&
      (task.codeTarget.branch !== o.headBranch ||
        (await linkedRequestNumber(tx, task, anchor)) !== producer.number)
    )
      return refuse();
    if (producer.kind === "archive") {
      if (
        state.phase === "closed" ||
        (!producer.journalId && !task.codeTarget) ||
        (producer.journalId && task.codeTarget)
      )
        return refuse();
      const [visible] = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, o.taskId), taskVisibleToUserSql(producer.actor)));
      if (!visible) return refuse();
      if (producer.journalId) {
        const row = await operationForCall(tx, anchor, o, producer.journalId);
        if (
          (row.prEvidence?.request?.number ?? null) !== producer.number ||
          (!row.prEvidence?.request && row.ownerKey !== pinnedKey("possible", row.id))
        )
          return refuse();
      }
    } else {
      if (effect?.effectKind !== "result_member_merge" || effect.target !== producer.commandId)
        return refuse();
      const [owner] = await tx
        .select({ command: resultMemberMergeCommands, pub: resultAttemptPublications })
        .from(resultMemberMergeCommands)
        .innerJoin(
          resultAttemptPublications,
          eq(resultAttemptPublications.id, resultMemberMergeCommands.resultPublicationId),
        )
        .where(eq(resultMemberMergeCommands.id, producer.commandId))
        .for("share");
      if (!owner) return refuse();
      const { command: c, pub } = owner;
      if (
        c.taskId !== task.id ||
        c.cycle !== o.cycle ||
        c.projectId !== task.projectId ||
        c.attemptId !== pub.attemptId ||
        c.resultId !== pub.resultId ||
        pub.taskId !== task.id ||
        pub.provider !== anchor.provider ||
        pub.providerPullRequestId !== producer.requestId ||
        pub.providerPullRequestNumber !== producer.number ||
        pub.submittedHeadSha !== producer.sha ||
        pub.headBranch !== o.headBranch ||
        pub.baseBranch !== o.baseBranch ||
        c.provider !== anchor.provider ||
        c.branch !== o.headBranch ||
        c.submittedHeadSha !== producer.sha ||
        c.prNumber !== producer.number ||
        (producer.claim !== null
          ? c.claimToken !== producer.claim || c.state !== "pending"
          : c.state !== "reconciling" && c.providerMutationState === "not_started")
      )
        return refuse();
      if (state.phase !== "closed") {
        if (!(await exactLockedMemberDesignation(tx, task, pub))) return refuse();
      } else if (
        options.memberStatusRead &&
        producer.claim === null &&
        c.state === "pending" &&
        c.providerMutationDispatchedAt &&
        (c.providerMutationState === "dispatched" || c.providerMutationState === "ambiguous")
      ) {
        // A live reconciliation lease may finish checking its already sent
        // request. This proof grants neither a PUT nor terminal acceptance.
        if (!(await exactLockedMemberDesignation(tx, task, pub, "settled"))) return refuse();
      } else {
        // Only a read-only reconciliation of this committed merge can outlive
        // the live Result. This path can never establish a fresh PUT owner.
        // A completed handoff may consume a late response under the effect lease.
        const completed = options.memberStatusRead === "response" && c.state === "committed";
        if (producer.claim !== null || (c.state !== "reconciling" && !completed)) return refuse();
        const [proof] = await tx
          .select({ receipt: providerMergeReceiptSelection(), review: resultReviews })
          .from(resultReviews)
          .innerJoin(
            providerEventReceipts,
            eq(providerEventReceipts.id, resultReviews.providerEventReceiptId),
          )
          .where(
            and(
              eq(resultReviews.taskId, c.taskId),
              eq(resultReviews.projectId, c.projectId),
              eq(resultReviews.resultId, c.resultId),
              eq(resultReviews.attemptId, c.attemptId),
              eq(resultReviews.resultPublicationId, pub.id),
              eq(resultReviews.decision, "provider_merge"),
              eq(resultReviews.state, "committed"),
              eq(providerEventReceipts.resolution, "matched"),
            ),
          )
          .limit(1);
        if (
          !proof ||
          (completed &&
            (c.reviewId !== proof.review.id ||
              c.acceptedHeadSha !== c.submittedHeadSha ||
              c.acceptedHeadSha !== proof.review.acceptedHeadSha ||
              !c.mergeSha ||
              c.mergeSha !== proof.review.goalMergeSha)) ||
          !(await providerReviewHasExactBinding(tx, proof.receipt, proof.review)) ||
          !(await exactLockedMemberDesignation(tx, task, pub, "settled"))
        )
          return refuse();
      }
    }
    return { task, automation: false, mode: producer.kind, actor: null };
  }
  const automation = applicableForgeAutomation(remote.forgeAutomation, {
    provider: anchor.provider,
    repositoryId: anchor.forgeRepoId,
    host: new URL(anchor.repoUrl).host,
    connectionKey:
      anchor.kind === "pat"
        ? "pat:" + anchor.integrationId
        : anchor.kind + ":" + anchor.integrationId,
  });
  if ("operationId" in o) {
    if (effect?.effectKind !== "pr_close" || state.phase !== "closed") return refuse();
    const p = EFFECT_INTENT_SPECS.pr_close.payloadSchema.parse(effect.payload);
    const stamp =
      state.outcome === "abandoned" && p.closure.kind === "abandoned"
        ? state.phaseChangedAt
        : state.outcome === "error" && p.closure.kind === "error_archived"
          ? task.errorArchivedAt
          : null;
    if (
      stamp?.toISOString() !== p.closure.stamp ||
      p.request.kind !== "operation" ||
      p.request.id !== o.operationId ||
      effect.target !== "operation:" + o.operationId ||
      p.repository.repoUrl !== remote.repoUrl ||
      p.repository.provider !== anchor.provider ||
      p.repository.host !== new URL(anchor.repoUrl).host ||
      p.repository.forgeRepoId !== anchor.forgeRepoId
    )
      return refuse();
    return { task, automation: false, mode: "cleanup" as const, actor: null };
  }
  if (state.phase === "closed" || (task.kind === "goal" && state.phase !== "assess"))
    return refuse();
  const mode = task.kind === "goal" ? await goalMode(tx, o) : "publish";
  if (mode === "skip_goal_owner" || mode === "defer_goal_owner")
    return { task, automation: false, mode, actor: null };
  const [agent] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, task.id), eq(agents.wireName, "coordinator")))
    .for("share");
  const [push] = await tx
    .select()
    .from(gitPushRequests)
    .where(
      and(
        eq(gitPushRequests.taskId, task.id),
        eq(gitPushRequests.branch, o.headBranch),
        eq(gitPushRequests.state, "succeeded"),
      ),
    )
    .orderBy(
      desc(gitPushRequests.completedAt),
      desc(gitPushRequests.createdAt),
      desc(gitPushRequests.id),
    )
    .limit(1)
    .for("share");
  if (
    !agent ||
    agent.id !== o.coordinatorAgentId ||
    agent.branchName !== o.headBranch ||
    agent.executionGeneration !== o.executionGeneration ||
    !push ||
    push.id !== o.pushRequestId ||
    !push.completedAt ||
    push.coordinatorAgentId !== agent.id ||
    (push.runtimeId !== agent.runtimeId &&
      !(
        push.origin === "publication" &&
        push.credentialFence &&
        "checkout" in push.credentialFence
      )) ||
    push.projectId !== task.projectId ||
    push.headSha?.toLowerCase() !== o.headSha ||
    push.repoUrl !== remote.repoUrl ||
    push.gitProvider !== anchor.provider ||
    push.forgeRepoId !== anchor.forgeRepoId
  )
    return refuse();
  const converted =
    o.producer.kind === "push" &&
    (push.origin === "auto" || push.origin === "manual") &&
    !(push.credentialFence && "checkout" in push.credentialFence) &&
    remote.id === legacyOriginId(remote);
  if (!converted && push.defaultBranch !== o.baseBranch) return refuse();
  if (
    (converted || (push.credentialFence && "checkout" in push.credentialFence)) &&
    !(await gitPushOwnerMatches(tx, push, true, { historical: true }))
  )
    return refuse();
  if (o.producer.kind === "push") {
    if (
      push.origin === "publication" ||
      (push.origin === "ssh" &&
        !(await gitPushOwnerMatches(tx, push, true, { historical: true }))) ||
      push.ownerEffectId !== (effect?.id ?? null) ||
      (push.origin === "goal"
        ? effect?.effectKind !== "goal_reached_publish"
        : effect
          ? effect.effectKind !== "git_push"
          : push.origin === "auto")
    )
      return refuse();
  } else {
    if (effect?.effectKind !== "result_publish" || task.goalTaskId) return refuse();
    if (push.credentialFence && "checkout" in push.credentialFence) {
      if (!(await hasCurrentResultPublicationOwner(tx, effect, "wait"))) return refuse();
      if (
        mode === "inspect" &&
        push.ownerEffectId !== (await loadGoalPublicationOwner(tx, task.id, o.cycle))?.id
      )
        return refuse();
    }
    const p = EFFECT_INTENT_SPECS.result_publish.payloadSchema.parse(effect.payload);
    if (
      effect.target !== p.attemptId ||
      p.projectId !== task.projectId ||
      p.taskId !== task.id ||
      p.provider !== anchor.provider ||
      p.repoUrl !== remote.repoUrl ||
      p.baseBranch !== o.baseBranch ||
      p.headBranch !== o.headBranch ||
      p.submittedHeadSha !== o.headSha ||
      p.coordinatorAgentId !== agent.id ||
      p.executionGeneration !== agent.executionGeneration ||
      // Same-generation resume may reserve a fresh command. Its exact checkout
      // incarnation is fenced above by gitPushOwnerMatches, not by submission.
      (!(push.credentialFence && "checkout" in push.credentialFence) &&
        p.spawnIncarnationId !== agent.turnIncarnationId)
    )
      return refuse();
    const [exact] = await tx
      .select({ id: resultItems.id })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .innerJoin(resultItems, eq(resultItems.attemptId, resultAttempts.id))
      .where(
        and(
          eq(resultAttempts.id, p.attemptId),
          eq(taskResults.id, p.resultId),
          eq(taskResults.taskId, task.id),
          eq(taskResults.cycle, o.cycle),
          eq(resultItems.snapshotSourceTaskId, task.id),
          sql`${resultAttempts.validationStanding} is distinct from 'failed' and ${resultAttempts.validationStanding} is distinct from 'running'`,
          eq(taskResults.currentAttemptId, p.attemptId),
          eq(taskResults.state, "open"),
          eq(resultAttempts.state, "submitted"),
          eq(resultAttempts.cycle, o.cycle),
          eq(resultAttempts.coordinatorAgentId, agent.id),
          eq(resultAttempts.taskId, task.id),
          eq(resultAttempts.projectId, task.projectId),
          eq(resultItems.id, p.primaryItemId),
          eq(resultItems.role, "primary"),
          eq(resultItems.registeredType, "repository_snapshot"),
          eq(resultItems.snapshotProvider, p.provider),
          eq(resultItems.snapshotBranch, o.headBranch),
          eq(resultItems.snapshotHeadSha, o.headSha),
        ),
      )
      .for("share");
    if (!exact) return refuse();
  }
  const linkedNumber = task.codeTarget ? await linkedRequestNumber(tx, task, anchor) : null;
  if (
    task.codeTarget &&
    (!linkedNumber ||
      o.headBranch !== task.codeTarget.branch ||
      task.codeTargetRemoteHeadSha?.toLowerCase() !== o.headSha)
  )
    return refuse();
  const signed = await holdSigningRules(tx, {
    anchor: {
      projectId: o.projectId,
      remoteId: remote.id,
      repoUrl: anchor.repoUrl,
      provider: anchor.provider,
    },
    branches: [o.baseBranch, o.headBranch],
  });
  if (signed.some((r) => r.gitProvider !== anchor.provider || r.requiresSignedCommits))
    return refuse();
  const review =
    push.credentialFence && "review" in push.credentialFence ? push.credentialFence.review : null;
  return {
    task,
    mode,
    linkedNumber,
    review:
      automation &&
      review?.pushId === push.id &&
      review.connectionKey === remote.forgeAutomation?.connectionKey
        ? review
        : null,
    automation,
    actor: gitPushActor(push, task)?.userId ?? null,
  };
}

/**
 * A browser archive closes its task under the exclusive account lock, so its other fences
 * take that lock too. Every other publication owner acts on one project.
 */
export async function lockPublicationCoverage(
  tx: Tx,
  anchor: RemoteAnchor,
  owner: PinnedOwner,
  options?: Parameters<typeof lockProjectCoverage>[3],
) {
  if (owner.producer.kind === "archive") await lockRemoteCoverage(tx, anchor.accountId, options);
  else await lockProjectCoverage(tx, anchor.accountId, [owner.projectId], options);
}

export async function lockPinnedPublication(
  tx: Tx,
  f: PinnedFence,
  options: NonNullable<Parameters<typeof fencePinnedOwner>[3]> = {},
) {
  const member = "terminal" in f.owner && f.owner.producer.kind === "member";
  await lockPublicationCoverage(tx, f.anchor, f.owner);
  const live = await fencePinnedOwner(tx, f.anchor, f.owner, options);
  if (member) {
    // The exact project and remote remain share-locked; the credential winner is still fresh.
    await currentRemoteSelection(tx, f.anchor, { branchIndependent: true });
  } else {
    await finishRemoteFence(tx, f.anchor, undefined, "read", { branchIndependent: true });
  }
  return live;
}

export async function operationForCall(tx: Tx, anchor: RemoteAnchor, o: PinnedOwner, id: string) {
  const [row] = await tx
    .select()
    .from(forgeSelfOperations)
    .where(eq(forgeSelfOperations.id, id))
    .for("update");
  if (
    !row?.prEvidence ||
    row.prEvidence.knownUnsent ||
    (row.kind !== "pr_open" && row.kind !== "pr_adopt") ||
    row.taskId !== o.taskId ||
    row.accountId !== anchor.accountId ||
    row.repoId !== anchor.forgeRepoId ||
    row.host !== new URL(anchor.repoUrl).host ||
    row.provider !== anchor.provider ||
    row.target !== o.headBranch ||
    row.prEvidence.projectId !== o.projectId ||
    effectiveGitRepoUrl(row.prEvidence.repoUrl) !== anchor.repoUrl ||
    row.prEvidence.headBranch !== o.headBranch ||
    row.prEvidence.baseBranch !== o.baseBranch
  )
    return refuse();
  return row;
}

/** Called under the same landing and operation locks at claim and socket dispatch. */
export function pinnedReviewClaim(
  live: Awaited<ReturnType<typeof fencePinnedOwner>>,
  owner: PinnedOwner,
  row: Awaited<ReturnType<typeof operationForCall>>,
  number: number,
) {
  const ev = row.prEvidence;
  const request = ev?.request;
  if (
    live.mode !== "publish" ||
    !live.actor ||
    !live.review ||
    !("pushRequestId" in owner) ||
    row.kind !== "pr_open" ||
    row.ownerKey !== pinnedKey("possible", row.id) ||
    row.sha !== owner.headSha ||
    ev?.cycle !== owner.cycle ||
    ev.firstPushId !== owner.pushRequestId ||
    !ev.completedAt ||
    !request?.id ||
    request.number !== number ||
    request.sourceRepositoryId !== row.repoId ||
    request.targetRepositoryId !== row.repoId
  )
    return null;
  return {
    projectId: owner.projectId,
    repoUrl: JSON.stringify([
      "pinned-review",
      row.provider,
      row.host,
      row.repoId,
      request.id,
      row.id,
    ]),
    prNumber: number,
    linkId: live.review.linkId,
  };
}

// The socket owner can observe a new reached owner after reservation.
// Preserve its arbitration across the replica boundary, not as a forge failure.
export class PinnedGoalOwnerRefusal extends Error {
  constructor(readonly outcome: "skip_goal_owner" | "defer_goal_owner") {
    super("The reached goal owner controls publication");
  }
}
registerRuntimePolicyError("PinnedGoalOwnerRefusal", PinnedGoalOwnerRefusal.prototype);

export async function validatePinnedCall(
  tx: Tx,
  anchor: RemoteAnchor,
  call: PinnedCall,
  op: ProviderOperation,
  promote: boolean,
) {
  const o = call.owner;
  const live = await fencePinnedOwner(tx, anchor, o, {
    memberStatusRead: op.type === "getPullRequest" ? "request" : undefined,
  });
  if (live.mode === "defer_goal_owner" || live.mode === "skip_goal_owner")
    throw new PinnedGoalOwnerRefusal(live.mode);
  if (live.mode === "inspect" && op.type === "createPullRequest")
    throw new PinnedGoalOwnerRefusal("defer_goal_owner");
  if (!("expectedRepositoryId" in op) || op.expectedRepositoryId !== anchor.forgeRepoId)
    return refuse();
  if ("terminal" in o) {
    const p = o.producer;
    if (p.kind === "member") {
      if (
        call.operationId ||
        call.number !== p.number ||
        !(
          op.type === "getPullRequest" ||
          (op.type === "mergePullRequest" &&
            p.claim !== null &&
            op.expectedHeadSha === p.sha &&
            op.expectedBaseBranch === o.baseBranch)
        ) ||
        op.number !== p.number
      )
        return refuse();
      return;
    }
    if (call.operationId !== (p.journalId ?? undefined)) return refuse();
    if (!p.journalId) {
      if (op.type !== "getPullRequest" || op.number !== p.number || call.number !== p.number)
        return refuse();
      return;
    }
    if (!["getPullRequest", "readForgeItem", "listForgeItems"].includes(op.type)) return refuse();
  }
  if (live.task.codeTarget) {
    if (
      !("linkedNumber" in live) ||
      op.type !== "getPullRequest" ||
      op.number !== live.linkedNumber ||
      op.number !== call.number ||
      call.operationId ||
      call.reviewLinkId
    )
      return refuse();
    return;
  }
  if ("operationId" in o && call.operationId !== o.operationId) return refuse();
  const row = call.operationId ? await operationForCall(tx, anchor, o, call.operationId) : null;
  const possible = row?.ownerKey === pinnedKey("possible", row?.id ?? "");
  const request = row?.prEvidence?.request;
  switch (op.type) {
    case "findPullRequests":
      if (
        live.mode === "cleanup" ||
        op.headBranch !== o.headBranch ||
        op.baseBranch !== o.baseBranch
      )
        return refuse();
      return;
    case "createPullRequest":
      if (
        !row?.prEvidence ||
        request ||
        row.ownerKey !== pinnedKey(promote ? "reserved" : "possible", row.id) ||
        live.mode !== "publish" ||
        !("headSha" in o) ||
        row.sha !== o.headSha ||
        row.prEvidence.cycle !== o.cycle ||
        op.expectedHeadSha !== o.headSha ||
        !op.body?.startsWith(prMarker(row.id)) ||
        op.headBranch !== o.headBranch ||
        op.baseBranch !== o.baseBranch ||
        Date.parse(row.prEvidence.deadlineAt) <= Date.now()
      )
        return refuse();
      if (promote) {
        const update = await tx
          .update(forgeSelfOperations)
          .set({ ownerKey: pinnedKey("possible", row.id) })
          .where(
            and(eq(forgeSelfOperations.id, row.id), eq(forgeSelfOperations.ownerKey, row.ownerKey)),
          )
          .returning();
        if (!update.length) return refuse();
      }
      return;
    case "listForgeItems":
      if (
        !possible ||
        request ||
        op.targetKind !== "pr" ||
        op.state !== "all" ||
        op.page ||
        op.query ||
        op.recoveryBranch !== o.headBranch
      )
        return refuse();
      return;
    case "readForgeItem":
      if (
        !possible ||
        request ||
        op.number !== call.number ||
        op.targetKind !== "pr" ||
        op.includeConversation ||
        op.allowConfidential
      )
        return refuse();
      return;
    case "getPullRequest":
      if (
        op.number !== call.number ||
        (request && request.number !== op.number) ||
        (live.mode === "cleanup" &&
          !possible &&
          (!request || row.ownerKey !== pinnedKey("adopt", row.id)))
      )
        return refuse();
      return;
    case "updatePullRequest": {
      if (
        !("operationId" in o) ||
        live.mode !== "cleanup" ||
        !request ||
        op.state !== "closed" ||
        op.title !== undefined ||
        op.body !== undefined ||
        op.number !== request.number ||
        op.number !== call.number ||
        request.sourceRepositoryId !== anchor.forgeRepoId ||
        request.targetRepositoryId !== anchor.forgeRepoId ||
        !row.prEvidence?.completedAt
      )
        return refuse();
      const effect = o.producer.effect;
      const [close] = await tx
        .select()
        .from(forgeSelfOperations)
        .where(
          and(
            eq(forgeSelfOperations.taskId, o.taskId),
            eq(forgeSelfOperations.kind, "pr_close"),
            eq(forgeSelfOperations.ownerKey, effect.id + ":" + effect.leaseToken),
          ),
        )
        .for("share");
      const ev = close?.prEvidence;
      if (
        !close ||
        !ev ||
        ev.completedAt ||
        ev.knownUnsent ||
        Date.parse(ev.deadlineAt) <= Date.now() ||
        close.accountId !== row.accountId ||
        close.provider !== row.provider ||
        close.repoId !== row.repoId ||
        close.host !== row.host ||
        ev.cycle !== o.cycle ||
        ev.projectId !== o.projectId ||
        ev.headBranch !== o.headBranch ||
        ev.request?.id !== request.id ||
        ev.request.number !== request.number ||
        ev.request.url !== request.url
      )
        return refuse();
      if (
        await sharedOwner(
          tx,
          o.taskId,
          { provider: row.provider, repoUrl: ev.repoUrl, host: row.host, forgeRepoId: row.repoId },
          {
            id: request.id,
            number: request.number,
            webUrl: request.url,
            headBranch: ev.headBranch,
            targetBranch: ev.baseBranch,
          },
        )
      )
        return refuse();
      return;
    }
    case "request_reviewers": {
      const key = row && pinnedReviewClaim(live, o, row, op.number);
      if (
        !key ||
        !live.actor ||
        !live.review ||
        call.number !== op.number ||
        call.reviewLinkId !== key.linkId ||
        op.userId !== live.review.accountId
      )
        return refuse();
      const [claim] = await tx
        .select()
        .from(gitReviewRequests)
        .innerJoin(credentialAccounts, eq(credentialAccounts.id, gitReviewRequests.linkId))
        .where(
          and(
            eq(gitReviewRequests.projectId, o.projectId),
            eq(gitReviewRequests.repoUrl, key.repoUrl),
            eq(gitReviewRequests.prNumber, op.number),
            eq(gitReviewRequests.linkId, key.linkId),
            eq(credentialAccounts.providerId, live.review.providerId),
            eq(credentialAccounts.userId, live.actor),
            eq(credentialAccounts.accountId, op.userId),
            eq(credentialAccounts.forgeLogin, op.login),
          ),
        )
        .for("share");
      if (!claim) return refuse();
      return;
    }
    default:
      return refuse();
  }
}
