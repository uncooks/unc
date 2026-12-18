import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { and, eq, sql } from "drizzle-orm";
import { normalizeBranchName } from "@/lib/git-ref";
import { taskCodeTargetSchema } from "@/server/db/json-types";
import {
  agents,
  forgeSelfOperations,
  gitPushRequests,
  projectGitRemotes,
  tasks,
  taskEffects,
  resultAttemptPublications,
} from "@/server/db/schema";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import type { AppDb } from "@/server/db/client";
import { z } from "zod";
import { artifacts } from "@/server/db/schema";
import { forgeSourceSchema } from "@/server/git/source-authority-schema";
import { digest, legacyOriginId } from "@/server/git/legacy-authority";
import { matchesClone } from "@/server/git/legacy-authority";
import {
  effectiveGitRepoUrl,
  pullRequestBelongsToRepository,
  repositoryCoordinates,
} from "@/server/git/repo-url";
import { executionGitRepository } from "@/server/git/verified-repository-owner";

export type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
export class InconsistentRepository extends Error {}
// oxlint-disable-next-line typescript/no-restricted-types -- Assertion narrows arbitrary optional values without exposing them.
export function requireEvidence(ok: unknown, reason: string, id: string): asserts ok {
  if (!ok) throw new InconsistentRepository(JSON.stringify({ reason, id }));
}

const id = z.string().min(1);
const root = z.strictObject({
  repoUrl: id,
  origin: id,
  gitProvider: z.enum(["github", "gitlab"]),
  forgeRepoId: z.string().regex(/^[1-9][0-9]{0,19}$/),
});
export function validateRoot(input: z.infer<typeof root>, defaultBranch: string, subject: string) {
  let repo;
  try {
    repo = repositoryCoordinates(input.repoUrl);
  } catch {
    throw new InconsistentRepository(JSON.stringify({ reason: "invalid clone URL", id: subject }));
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
  const pushes = await tx.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, id));
  for (const p of pushes) {
    if (p.projectId !== projectId) return;
    routes.push({ url: p.repoUrl, provider: p.gitProvider, repoId: p.forgeRepoId });
    defaults.add(p.defaultBranch);
  }
  const participants = await tx
    .select({
      id: agents.id,
      generation: agents.executionGeneration,
      wire: agents.wireName,
      snap: agents.executionRepo,
      project: agents.executionProjectId,
    })
    .from(agents)
    .where(eq(agents.taskId, id));
  let inherited: string | undefined;
  for (const { snap, project, generation, wire } of participants) {
    if (snap?.kind !== "git" || snap.readOnly) continue;
    if (snap.projectId !== projectId || (project && project !== projectId)) return;
    // Only the original writable coordinator captured the inherited checkout default.
    // Later generations and pushes can observe a different project default.
    if (
      wire === "coordinator" &&
      generation === 0 &&
      !bases.size &&
      !task.goalTaskId &&
      !task.replacementSourceAttemptId &&
      !task.startPointRequestSha
    )
      inherited = snap.defaultBranch;
    defaults.add(snap.defaultBranch);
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
      new URL(effectiveGitRepoUrl(pr.repoUrl)).host !== op.host ||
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
  const effects = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, id),
        sql`(${taskEffects.effectKind}='result_publish' or ${taskEffects.state} <> 'succeeded')`,
      ),
    );
  const remoteIds = new Set<string>();
  const pendingProviders = new Set<string>();
  for (const effect of effects) {
    // Follow the frozen operation, never infer authority from its current project.
    if (effect.effectKind === "conversation_branch_rollover") {
      const result = EFFECT_INTENT_SPECS.conversation_branch_rollover.payloadSchema.safeParse(
        effect.payload,
      );
      if (!result.success) return;
      const p = result.data;
      if (
        p.runtimeId !== task.runtimeId ||
        p.participants.some((person) => !participants.some((a) => a.id === person.agentId))
      )
        return;
      if (p.pinned) {
        if (
          p.pinned.accountId !== accountId ||
          p.pinned.projectId !== projectId ||
          p.gitProvider !== p.pinned.verifiedOwner.provider ||
          new URL(effectiveGitRepoUrl(p.repoUrl)).origin !== p.pinned.verifiedOwner.forgeOrigin
        )
          return;
        remoteIds.add(p.pinned.remoteId);
      }
      routes.push({
        url: p.repoUrl,
        provider: p.gitProvider,
        repoId: p.pinned?.verifiedOwner.repositoryId,
      });
      bases.add(p.baseBranch);
    }
    if (effect.effectKind === "pr_close") {
      const result = EFFECT_INTENT_SPECS.pr_close.payloadSchema.safeParse(effect.payload);
      if (!result.success) return;
      const r = result.data.repository;
      if (r.host !== new URL(effectiveGitRepoUrl(r.repoUrl)).host) return;
      routes.push({ url: r.repoUrl, provider: r.provider, repoId: r.forgeRepoId });
    }
    if (effect.effectKind === "git_push") {
      const result = EFFECT_INTENT_SPECS.git_push.payloadSchema.safeParse(effect.payload);
      if (
        !result.success ||
        !pushes.some(
          (p) => p.id === result.data.pushId && (!p.ownerEffectId || p.ownerEffectId === effect.id),
        )
      )
        return;
    }
    if (effect.effectKind === "base_branch_provision") {
      const result = EFFECT_INTENT_SPECS.base_branch_provision.payloadSchema.safeParse(
        effect.payload,
      );
      if (!result.success || result.data.projectId !== projectId) return;
      const p = result.data;
      if (p.bound) remoteIds.add(p.bound.remoteId);
      const repo = repositoryCoordinates(p.repoUrl);
      if (
        p.bound &&
        (p.bound.repositoryOwner.provider !== repo.gitProvider ||
          p.bound.repositoryOwner.forgeOrigin !== repo.origin)
      )
        return;
      routes.push({
        url: p.repoUrl,
        provider: repo.gitProvider,
        repoId: p.bound?.repositoryOwner.repositoryId,
      });
      bases.add(p.branch);
      defaults.add(p.defaultBranch);
    }
    if (effect.effectKind === "commit_artifact_reconcile") {
      const result = EFFECT_INTENT_SPECS.commit_artifact_reconcile.payloadSchema.safeParse(
        effect.payload,
      );
      if (!result.success) return;
      const p = result.data;
      const agent = participants.find((a) => a.id === p.agentId);
      if (!agent || (p.pinned && p.pinned.executionGeneration !== agent.generation)) return;
      if (p.repository) {
        const { repoUrl, verifiedOwner } = p.repository;
        routes.push({
          url: repoUrl,
          provider: verifiedOwner.provider,
          repoId: verifiedOwner.repositoryId,
        });
      }
    }
    if (
      effect.effectKind === "result_member_merge" ||
      effect.effectKind === "provider_merge_reconcile"
    ) {
      const parsed = EFFECT_INTENT_SPECS[effect.effectKind].payloadSchema.safeParse(effect.payload);
      if (!parsed.success) return;
      const p = parsed.data;
      const match = await tx.execute<{ provider: string }>(
        "commandRowId" in p
          ? sql`select provider from result_member_merge_commands where id=${p.commandRowId} and task_id=${id} and project_id=${projectId}`
          : sql`select provider from provider_event_receipts where id=${p.receiptId} and task_id=${id} and project_id=${projectId}`,
      );
      if (!match.rows[0]) return;
      pendingProviders.add(match.rows[0].provider);
    }
    if (effect.effectKind !== "result_publish") continue;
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
  for (const a of await tx
    .select({
      project: artifacts.projectId,
      repository: sql<object | null>`${artifacts.refData}->'repository'`,
      prUrl: artifacts.prUrl,
    })
    .from(artifacts)
    .where(eq(artifacts.taskId, id))) {
    if (a.project && a.project !== projectId) return;
    if (a.repository) {
      const src = forgeSourceSchema.safeParse(a.repository);
      if (!src.success) return;
      const match = routes.find(
        (r) =>
          new URL(effectiveGitRepoUrl(r.url)).host === src.data.host &&
          r.provider === src.data.provider,
      );
      if (!match) return;
      routes.push({ ...match, repoId: src.data.forgeRepoId });
    }
    if (
      a.prUrl &&
      !routes.some(
        (r) =>
          (r.provider === "github" || r.provider === "gitlab") &&
          pullRequestBelongsToRepository(a.prUrl ?? "", effectiveGitRepoUrl(r.url), r.provider),
      )
    )
      return;
  }
  const proof = routes.find((r) => r.repoId);
  if (!proof?.repoId || !/^[1-9][0-9]{0,19}$/.test(proof.repoId)) return;
  const repo = repositoryCoordinates(proof.url);
  if (
    [...pendingProviders].some((provider) => provider !== repo.gitProvider) ||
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
      !pullRequestBelongsToRepository(
        r.providerPullRequestUrl,
        effectiveGitRepoUrl(repo.repoUrl),
        r.provider,
      )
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
  if (inherited !== undefined) bases.add(inherited);
  const [base] = bases;
  if (!base || bases.size !== 1) return;
  const branch = normalizeBranchName(base);
  if (!branch.ok || branch.value !== base) return;
  const same =
    current &&
    current.forgeRepoId === proof.repoId &&
    matchesClone(current, repo.repoUrl, repo.gitProvider);
  const [historical] = defaults;
  const defaultBranch = same ? current.defaultBranch : defaults.size === 1 ? historical : inherited;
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
  const owner = { accountId, projectId };
  const remoteId = same
    ? legacyOriginId(owner)
    : digest([
        "legacy-history-v1",
        accountId,
        projectId,
        root.origin,
        root.gitProvider,
        root.forgeRepoId,
        root.repoUrlKey,
      ]);
  if (remoteIds.size && (remoteIds.size !== 1 || !remoteIds.has(remoteId))) return;
  return { remoteId, base, history: same ? undefined : root };
}

export async function convertPins(
  tx: Tx,
  accountId: string,
  projectId: string,
  current: Root | null,
) {
  const history = new Set<string>();
  for (const task of await tx
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .orderBy(tasks.id)) {
    if (task.remoteId || (task.deliveryCode !== "required" && task.codeTarget === null)) continue;
    // oxlint-disable-next-line unc/no-swallowed-tx-catch -- Only non-SQL evidence validation is converted to an unbound task; database failures propagate.
    const pin = await frozenSelection(tx, task, accountId, current).catch((error: Error) => {
      if (
        error instanceof InconsistentRepository ||
        error.name === "GitProviderError" ||
        (error instanceof TypeError && "code" in error && error.code === "ERR_INVALID_URL")
      )
        return;
      throw error;
    });
    if (!pin || (!current && !pin.history)) {
      continue;
    }
    const { remoteId, history: old } = pin;
    // The retired row's display default is not the task's frozen base.
    if (old && !history.has(remoteId)) {
      await tx.insert(projectGitRemotes).values({
        ...old,
        id: remoteId,
        accountId,
        projectId,
        name: "history-" + remoteId,
        state: "retired",
        forgeAutomationEpoch: remoteId,
      });
      history.add(remoteId);
    }
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Stopped migration holds the task table and writes only the exact frozen selection.
    const [written] = await tx
      .update(tasks)
      .set({ remoteId, baseBranch: pin.base })
      .where(eq(tasks.id, task.id))
      .returning({ id: tasks.id });
    requireEvidence(written, "task pin", task.id);
  }
}
