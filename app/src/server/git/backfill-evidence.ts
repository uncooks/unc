import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { normalizeBranchName } from "@/lib/git-ref";
import type { AppDb } from "@/server/db/client";
import { readCodeTargetRecoveryClosedOwner } from "@/server/engine/code-target-launch";
import { findSuccessfulFollowupClosedOwner } from "@/server/engine/task-owner-state";
import { loadTaskLifecycleReplay } from "@/server/lifecycle/projector";
import { taskCodeTargetSchema, gitPatConfigSchema } from "@/server/db/json-types";
import {
  agents,
  artifacts,
  gitPushRequests as pushes,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { digest, legacyOriginId, matchesClone } from "./legacy-authority";
import { repositoryCoordinates, pullRequestBelongsToRepository } from "./repo-url";
import { forgeSourceSchema } from "./source-authority-schema";
import {
  remoteHookCallbackSchema,
  remoteHookCredentialWitnessSchema,
} from "./remote-hook-contracts";

export type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
export class BackfillBlock extends Error {}
// oxlint-disable-next-line typescript/no-restricted-types -- Assertion narrows arbitrary optional values without exposing them.
export function requireEvidence(ok: unknown, reason: string, id: string): asserts ok {
  if (!ok) throw new BackfillBlock(JSON.stringify({ reason, id }));
}

const id = z.string().min(1);
const root = z.strictObject({
  repoUrl: id,
  origin: id,
  gitProvider: z.enum(["github", "gitlab"]),
  forgeRepoId: z.string().regex(/^[1-9][0-9]{0,19}$/),
});
const project = z.strictObject({
  projectId: id,
  accountId: id,
  current: root
    .extend({
      verifiedAt: z.iso.datetime(),
      webhookId: id.nullable(),
      /** Operator-verified on the exact immutable repository at verifiedAt. */
      webhook: z
        .strictObject({
          callback: remoteHookCallbackSchema.extend({ route: z.literal("legacy") }),
          registrar: z.discriminatedUnion("kind", [
            z.strictObject({ kind: z.literal("git_pat") }),
            remoteHookCredentialWitnessSchema.extend({ kind: z.literal("gitlab_bot") }),
          ]),
          administersHook: z.literal(true),
        })
        .optional(),
      pat: z
        .strictObject({
          slot: z.literal("project/git_token"),
          secretId: id,
          updatedAt: z.iso.datetime({ precision: 6 }),
          sealedDigest: z.string().regex(/^[a-f0-9]{64}$/),
          owner: gitPatConfigSchema.shape.owner,
          expiresAt: z.iso.datetime().nullable(),
          membershipExpiresAt: z.iso.datetime().nullable().optional(),
          tokenRepository: z.literal(true),
          tokenWrite: z.literal(true),
          principalPush: z.literal(true),
        })
        .nullable(),
    })
    .nullable(),
  code: z.array(root.extend({ taskId: id, defaultBranch: id, settled: z.boolean() })),
});
export const evidenceSchema = z.strictObject({
  snapshotId: id,
  snapshotAt: z.iso.datetime({ precision: 3 }),
  projects: z.array(project),
});
export type Evidence = z.infer<typeof project>;

export function validateRoot(input: z.infer<typeof root>, defaultBranch: string, subject: string) {
  let repo;
  try {
    repo = repositoryCoordinates(input.repoUrl);
  } catch {
    throw new BackfillBlock(JSON.stringify({ reason: "invalid clone URL", id: subject }));
  }
  const branch = normalizeBranchName(defaultBranch);
  requireEvidence(
    input.repoUrl === repo.repoUrl &&
      input.origin === repo.origin &&
      input.gitProvider === repo.gitProvider &&
      branch.ok &&
      branch.value === defaultBranch,
    "invalid clone or default",
    subject,
  );
  return { ...repo, forgeRepoId: input.forgeRepoId, defaultBranch };
}
export type Root = ReturnType<typeof validateRoot>;

export const outstandingTaskWork = sql<boolean>`exists(select from task_effects e where e.task_id = ${tasks.id} and e.state <> 'succeeded'
     -- task-pause.cancelUnsent terminates pending or leased starts without a send.
     and not (e.state='dead' and e.last_error is not distinct from 'Task paused by user.'
       and e.effect_kind in ('runtime_spawn','runtime_wake','agent_spawn_request','runtime_input')
       and e.dispatched_at is null and e.ambiguous_at is null and e.ambiguity_detail is null
       and e.lease_token is null and e.lease_expires_at is null
       and (e.attempt_state is null or e.attempt_state='claimed')))
   or exists(select from task_results r where r.task_id = ${tasks.id} and r.state='open')
   or exists(select from task_agent_resume_owners o where o.task_id = ${tasks.id})`;

export async function planPins(
  tx: Tx,
  evidence: Evidence,
  current: Root | null,
  onlyTask?: string,
) {
  const scope = and(
    eq(tasks.projectId, evidence.projectId),
    onlyTask !== undefined ? eq(tasks.id, onlyTask) : undefined,
  );
  const { accountId, projectId } = evidence;
  const rows = await tx
    .select({
      id: tasks.id,
      remoteId: tasks.remoteId,
      delivery: tasks.deliveryCode,
      codeTarget: tasks.codeTarget,
      codeTargetRemoteHeadSha: tasks.codeTargetRemoteHeadSha,
      codeTargetAdoptFromSha: tasks.codeTargetAdoptFromSha,
      codeTargetPushRefusedAt: sql<string | null>`${tasks.codeTargetPushRefusedAt}::text`,
      codeTargetEpoch: tasks.codeTargetEpoch,
      baseBranch: tasks.baseBranch,
      archived: tasks.errorArchivedAt,
      phase: taskStates.phase,
      outcome: taskStates.outcome,
      // Follow-up admission matches the close event against this projection.
      cycle: taskStates.cycle,
      closureCause: taskStates.closureCause,
      phaseChangedAt: taskStates.phaseChangedAt,
      phaseChangedAtExact: sql<string | null>`${taskStates.phaseChangedAt}::text`,
      lastLifecycleEventId: taskStates.lastLifecycleEventId,
      outstanding: outstandingTaskWork,
    })
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(scope)
    .orderBy(tasks.id);
  const executions = await tx
    .select({
      taskId: agents.taskId,
      id: agents.id,
      project: agents.executionProjectId,
      repo: agents.executionRepo,
      branch: agents.branchName,
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(scope)
    .orderBy(agents.id);
  const requests = await tx
    .select({
      taskId: pushes.taskId,
      id: pushes.id,
      project: pushes.projectId,
      url: pushes.repoUrl,
      provider: pushes.gitProvider,
      forgeId: pushes.forgeRepoId,
      branch: pushes.branch,
      defaultBranch: pushes.defaultBranch,
      state: pushes.state,
    })
    .from(pushes)
    .innerJoin(tasks, eq(tasks.id, pushes.taskId))
    .where(scope)
    .orderBy(pushes.id);
  const refs = await tx
    .select({
      taskId: artifacts.taskId,
      id: artifacts.id,
      project: artifacts.projectId,
      repository: sql<object | null>`${artifacts.refData}->'repository'`,
      prUrl: artifacts.prUrl,
      pending: sql<boolean>`${artifacts.ciNextCheckAt} is not null or ${artifacts.ciClaimToken} is not null
       or ${artifacts.mergeabilityNextCheckAt} is not null or ${artifacts.mergeabilityClaimToken} is not null`,
    })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .where(scope)
    .orderBy(artifacts.id);
  const proofs = new Map(evidence.code.map((p) => [p.taskId, p]));
  requireEvidence(proofs.size === evidence.code.length, "duplicate task", projectId);
  const history = new Map<string, Root>();
  const roots = new Map<string, Root>();
  const identities = new Map<string, string>();
  function reserve(repo: Root, subject: string) {
    const key = JSON.stringify([repo.origin, repo.gitProvider, repo.forgeRepoId]);
    const prior = roots.get(repo.repoUrlKey);
    requireEvidence(
      !prior ||
        (prior.forgeRepoId === repo.forgeRepoId &&
          matchesClone(prior, repo.repoUrl, repo.gitProvider)),
      "ambiguous or reused URL",
      subject,
    );
    requireEvidence(
      !identities.has(key) || identities.get(key) === repo.repoUrlKey,
      "conflicting repository paths",
      subject,
    );
    roots.set(repo.repoUrlKey, repo);
    identities.set(key, repo.repoUrlKey);
  }
  if (current) reserve(current, projectId);
  const pins = new Map<string, string>();
  const followupOwners = new Map<
    string,
    Awaited<ReturnType<typeof findSuccessfulFollowupClosedOwner>>
  >();
  const byAgent = Map.groupBy(executions, (x) => x.taskId);
  const byPush = Map.groupBy(requests, (x) => x.taskId);
  const byArtifact = Map.groupBy(refs, (x) => x.taskId);
  for (const task of rows) {
    const { id } = task;
    const proof = proofs.get(id);
    // A trigger-head checkout is Git work even when the deliverable is Other.
    const needsRepo = task.delivery === "required" || task.codeTarget !== null;
    requireEvidence(needsRepo === !!proof, "missing or unexpected task proof", id);
    proofs.delete(id);
    const repo = proof ? validateRoot(proof, proof.defaultBranch, id) : null;
    if (task.codeTarget !== null) {
      const target = taskCodeTargetSchema.safeParse(task.codeTarget);
      requireEvidence(repo && target.success, "invalid code target", id);
      const frozen = target.data.repository;
      requireEvidence(
        matchesClone(repo, frozen.repoUrl, frozen.provider) &&
          (frozen.forgeRepoId === null || frozen.forgeRepoId === repo.forgeRepoId),
        "code target mismatch",
        id,
      );
    }
    for (const a of byAgent.get(id) ?? []) {
      const snap = a.repo;
      if (snap === null) continue;
      requireEvidence(typeof snap.readOnly === "boolean", "invalid snapshot", id);
      if (snap.readOnly) continue;
      requireEvidence(
        snap.projectId === projectId &&
          (!a.project || a.project === projectId) &&
          (repo
            ? snap.kind === "git" && matchesClone(repo, snap.repoUrl, snap.gitProvider)
            : snap.kind === "scratch"),
        "writable execution mismatch",
        id,
      );
    }
    const taskPushes = byPush.get(id) ?? [];
    for (const p of taskPushes)
      requireEvidence(
        repo &&
          p.project === projectId &&
          matchesClone(repo, p.url, p.provider) &&
          (p.forgeId === null || p.forgeId === repo.forgeRepoId),
        "push mismatch",
        id,
      );
    const taskRefs = byArtifact.get(id) ?? [];
    for (const ref of taskRefs) {
      if (ref.prUrl !== null)
        requireEvidence(
          repo && pullRequestBelongsToRepository(ref.prUrl, repo.repoUrl, repo.gitProvider),
          "PR link mismatch",
          id,
        );
      if (ref.repository === null) continue;
      const source = forgeSourceSchema.safeParse(ref.repository);
      requireEvidence(
        repo &&
          source.success &&
          (ref.project === null || ref.project === projectId) &&
          source.data.provider === repo.gitProvider &&
          source.data.host === new URL(repo.origin).host &&
          source.data.forgeRepoId === repo.forgeRepoId,
        "artifact mismatch",
        id,
      );
    }
    if (!repo) continue;
    reserve(repo, id);
    const recovery =
      task.phase === "closed" && task.outcome === "abandoned" && task.codeTarget !== null
        ? await readCodeTargetRecoveryClosedOwner(tx, id)
        : null;
    if (recovery) followupOwners.set(id, recovery);
    if (
      task.codeTarget !== null &&
      task.phase === "closed" &&
      task.outcome === "success" &&
      task.cycle !== null &&
      task.closureCause !== null &&
      task.phaseChangedAt !== null
    ) {
      const completed = await findSuccessfulFollowupClosedOwner(tx, id, {
        cycle: task.cycle,
        closureCause: task.closureCause,
        phaseChangedAt: task.phaseChangedAt,
      });
      if (completed) {
        // Provider ordering can leave a cancellation in force despite a matching projection.
        const { terminalOwner } = (await loadTaskLifecycleReplay(tx, id)).state;
        if (
          terminalOwner?.type === "TaskCompleted" &&
          terminalOwner.eventId === completed.closedEventId
        )
          followupOwners.set(id, completed);
      }
    }
    if (current?.repoUrlKey === repo.repoUrlKey) {
      pins.set(id, legacyOriginId(evidence));
      continue;
    }
    requireEvidence(
      proof?.settled &&
        task.phase === "closed" &&
        (task.outcome === "abandoned" || (task.outcome === "error" && task.archived)) &&
        !task.outstanding &&
        !taskRefs.some((ref) => ref.pending) &&
        taskPushes.every((p) => p.state === "succeeded" || p.state === "failed"),
      "unsettled or reopenable old target",
      id,
    );
    requireEvidence(!recovery, "reopenable PR recovery on old target", id);
    const remoteId = digest([
      "legacy-history-v1",
      accountId,
      projectId,
      repo.origin,
      repo.gitProvider,
      repo.forgeRepoId,
      repo.repoUrlKey,
    ]);
    const prior = history.get(remoteId);
    requireEvidence(
      !prior || prior.defaultBranch === repo.defaultBranch,
      "conflicting historical default",
      id,
    );
    history.set(remoteId, repo);
    pins.set(id, remoteId);
  }
  requireEvidence(!proofs.size, "unknown task", projectId);
  const inventory = digest([
    rows.map((row) => ({
      ...row,
      remoteId: pins.get(row.id) ?? null,
      followupOwner: followupOwners.get(row.id) ?? null,
    })),
    executions,
    requests,
    refs,
  ]);
  return { inventory, history, pins, rows };
}
