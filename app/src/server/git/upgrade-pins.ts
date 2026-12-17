import { derivedWireCommandId } from "../runtime/derived-command-id";
import { and, eq, sql } from "drizzle-orm";
import { normalizeBranchName } from "@/lib/git-ref";
import { taskCodeTargetSchema } from "../db/json-types";
import {
  agents,
  forgeSelfOperations,
  gitPushRequests,
  projectGitRemotes,
  tasks,
  taskEffects,
  resultAttemptPublications,
} from "@/server/db/schema";
import { EFFECT_INTENT_SPECS } from "../task-state/effects/intents";
import {
  BackfillBlock,
  planPins,
  requireEvidence,
  validateRoot,
  type Root,
  type Tx,
} from "./backfill-evidence";
import { matchesClone } from "./legacy-authority";
import {
  effectiveGitRepoUrl,
  pullRequestBelongsToRepository,
  repositoryCoordinates,
} from "./repo-url";
import { executionGitRepository } from "./verified-repository-owner";

async function frozenSelection(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  accountId: string,
  current: Root | null,
) {
  const { id, projectId } = task;
  const bases = new Set<string>();
  const defaults = new Set<string>();
  const routes: { url: string; provider: string; repoId?: string | null }[] = [];
  if (task.baseBranch !== null) bases.add(task.baseBranch);
  if (task.codeTarget !== null) {
    const target = taskCodeTargetSchema.safeParse(task.codeTarget);
    if (!target.success) return;
    const { repoUrl, provider, forgeRepoId } = target.data.repository;
    routes.push({ url: repoUrl, provider, repoId: forgeRepoId });
    bases.add(target.data.baseBranch);
  }
  for (const p of await tx.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, id))) {
    if (p.projectId !== projectId) return;
    routes.push({ url: p.repoUrl, provider: p.gitProvider, repoId: p.forgeRepoId });
    defaults.add(p.defaultBranch);
  }
  for (const { snap } of await tx
    .select({ snap: agents.executionRepo })
    .from(agents)
    .where(eq(agents.taskId, id))) {
    if (snap?.kind !== "git" || snap.readOnly) continue;
    const frozen = executionGitRepository(snap);
    if (snap.verifiedOwner && (!frozen || frozen.repoUrl !== effectiveGitRepoUrl(snap.repoUrl)))
      return;
    routes.push({
      url: snap.repoUrl,
      provider: snap.gitProvider,
      repoId: frozen?.verifiedOwner.repositoryId,
    });
  }
  for (const op of await tx
    .select()
    .from(forgeSelfOperations)
    .where(eq(forgeSelfOperations.taskId, id))) {
    const pr = op.prEvidence;
    if (!pr) continue;
    if (
      op.accountId !== accountId ||
      pr.projectId !== projectId ||
      new URL(pr.repoUrl).host !== op.host ||
      (pr.request &&
        (pr.request.sourceRepositoryId !== op.repoId ||
          pr.request.targetRepositoryId !== op.repoId))
    )
      return;
    routes.push({ url: pr.repoUrl, provider: op.provider, repoId: op.repoId });
    bases.add(pr.baseBranch);
  }
  const publications = await tx
    .select()
    .from(resultAttemptPublications)
    .where(eq(resultAttemptPublications.taskId, id));
  for (const effect of await tx
    .select()
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, id), eq(taskEffects.effectKind, "result_publish")))) {
    const parsed = EFFECT_INTENT_SPECS.result_publish.payloadSchema.safeParse(effect.payload);
    if (!parsed.success) return;
    const p = parsed.data;
    if (
      p.taskId !== id ||
      p.projectId !== projectId ||
      effect.target !== p.attemptId ||
      p.publicationCommandId !== "result-publication:" + p.attemptId ||
      p.runtimeCommandId !== derivedWireCommandId("result-publish:" + p.attemptId)
    )
      return;
    const owner =
      await tx.execute(sql`select 1 from result_attempts a join result_items i on i.attempt_id=a.id
    join events e on e.task_id=a.task_id and 'lifecycle:'||e.id=${effect.originKey}
    where a.id=${p.attemptId} and a.result_id=${p.resultId} and a.project_id=${projectId} and a.task_id=${id}
    and a.coordinator_agent_id=${p.coordinatorAgentId} and a.cycle=${effect.originCycle}
    and i.id=${p.primaryItemId} and i.role='primary' and i.registered_type='repository_snapshot'
    and i.snapshot_provider=${p.provider} and i.snapshot_branch=${p.headBranch} and lower(i.snapshot_head_sha)=${p.submittedHeadSha}
    and i.project_id=a.project_id and e.payload->>'cycle'=a.cycle::text
    and e.event_type='ResultPublicationRequested' and e.payload->>'attemptId'=a.id and e.payload->>'resultId'=a.result_id and e.payload->>'itemId'=i.id`);
    if (
      !owner.rows.length ||
      publications.some(
        (r) =>
          r.attemptId === p.attemptId &&
          (r.publicationCommandId !== p.publicationCommandId ||
            r.primaryItemId !== p.primaryItemId ||
            r.headBranch !== p.headBranch ||
            r.submittedHeadSha !== p.submittedHeadSha),
      )
    )
      return;
    routes.push({ url: p.repoUrl, provider: p.provider });
    bases.add(p.baseBranch);
  }
  const proof = routes.find((r) => r.repoId);
  if (!proof?.repoId || !/^[1-9][0-9]{0,19}$/.test(proof.repoId)) return;
  const repo = repositoryCoordinates(proof.url);
  if (
    routes.some(
      (r) =>
        r.provider !== repo.gitProvider ||
        !matchesClone(repo, r.url, repo.gitProvider) ||
        (r.repoId != null && r.repoId !== proof.repoId),
    )
  )
    return;
  for (const r of publications) {
    if (
      r.publicationCommandId !== "result-publication:" + r.attemptId ||
      r.projectId !== projectId ||
      r.provider !== repo.gitProvider ||
      !pullRequestBelongsToRepository(r.providerPullRequestUrl, repo.repoUrl, r.provider)
    )
      return;
    const item = await tx.execute(sql`
      select 1 from result_items where id=${r.primaryItemId} and attempt_id=${r.attemptId}
        and project_id=${projectId} and snapshot_source_task_id=${id}
        and role='primary' and registered_type='repository_snapshot' and snapshot_provider=${r.provider}
        and snapshot_branch=${r.headBranch} and lower(snapshot_head_sha)=lower(${r.submittedHeadSha})`);
    if (!item.rows.length) return;
    bases.add(r.baseBranch);
  }
  const [base] = bases;
  if (!base || bases.size !== 1) return;
  const branch = normalizeBranchName(base);
  if (!branch.ok || branch.value !== base) return;
  const same =
    current &&
    current.forgeRepoId === proof.repoId &&
    matchesClone(current, repo.repoUrl, repo.gitProvider);
  const [historical] = defaults;
  const defaultBranch = same ? current.defaultBranch : defaults.size === 1 ? historical : null;
  if (!defaultBranch) return;
  const root = validateRoot(
    {
      repoUrl: repo.repoUrl,
      gitProvider: repo.gitProvider,
      origin: repo.origin,
      forgeRepoId: proof.repoId,
    },
    defaultBranch,
    id,
  );
  const result = await planPins(
    tx,
    { projectId, accountId, current: null, code: [{ ...root, taskId: id, settled: !same }] },
    current,
    id,
  );
  const remoteId = result.pins.get(id);
  if (remoteId) return { remoteId, base, history: result.history.get(remoteId) };
  return undefined;
}

export async function upgradePins(
  tx: Tx,
  accountId: string,
  projectId: string,
  current: Root | null,
) {
  const held: string[] = [];
  const history = new Map<string, Root>();
  for (const task of await tx
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .orderBy(tasks.id)) {
    if (task.remoteId || (task.deliveryCode !== "required" && task.codeTarget === null)) continue;
    // oxlint-disable-next-line unc/no-swallowed-tx-catch -- Only non-SQL evidence validation is converted to a hold; database failures propagate.
    const pin = await frozenSelection(tx, task, accountId, current).catch((error: Error) => {
      if (
        error instanceof BackfillBlock ||
        error.name === "GitProviderError" ||
        (error instanceof TypeError && "code" in error && error.code === "ERR_INVALID_URL")
      )
        return;
      throw error;
    });
    if (!pin || (!current && !pin.history)) {
      held.push(task.id);
      continue;
    }
    const { remoteId, history: old } = pin;
    if (old) {
      const prior = history.get(remoteId);
      if (prior && prior.defaultBranch !== old.defaultBranch) {
        held.push(task.id);
        continue;
      }
      if (!prior) {
        await tx.insert(projectGitRemotes).values({
          ...old,
          id: remoteId,
          accountId,
          projectId,
          name: "history-" + remoteId,
          state: "retired",
          forgeAutomationEpoch: remoteId,
        });
        history.set(remoteId, old);
      }
    }
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Stopped migration holds the task table and writes only the exact frozen selection.
    const [written] = await tx
      .update(tasks)
      .set({ remoteId, baseBranch: pin.base })
      .where(eq(tasks.id, task.id))
      .returning({ id: tasks.id });
    requireEvidence(written, "task pin", task.id);
  }
  return held;
}
