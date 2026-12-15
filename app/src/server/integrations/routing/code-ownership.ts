import { and, asc, eq, inArray } from "drizzle-orm";
import { readCiRun } from "@/lib/ci-status";
import type { AppDb } from "@/server/db/client";
import {
  artifacts,
  codeOwnershipRecords,
  gitPushRequests,
  projects,
  tasks,
  type GitProvider,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  canonicalRepoUrl,
  pullRequestBelongsToRepository,
  repositoryIdentityKey,
} from "@/server/git/repo-url";
import type { ForgeLivePullRequestHead } from "../forge/contracts";
import { RoutingRetry } from "./settlement-errors";

/** Re-observe the provider outside the transaction when its artifact witness changes. */
export class CodeOwnershipObservationChanged extends RoutingRetry {
  constructor() {
    super("stale_head");
  }
}

/** All coordinates come from authenticated, frozen occurrence evidence. */
export interface CodeOwnershipInput {
  accountId: string;
  provider: GitProvider;
  host: string;
  repoId: string;
  repoUrl: string;
  headSha?: string;
  /**
   * A release/tag ref accepts only tag records of that exact name. Merge records never
   * own a tag: release tags land on whichever merge commit is base head at the time.
   */
  tagName?: string;
  branch?: string;
  pullRequestNumber?: number;
  runId?: string;
  jobId?: string;
  codeTargetEpoch?: number;
  /** Provider lookup evidence frozen by occurrence enrichment, never webhook head data. */
  livePullRequestHead?: ForgeLivePullRequestHead;
  requireConfirmedPush?: boolean;
}
export type CodeOwnershipStaleReason =
  | "stale_head"
  | "stale_epoch"
  | "stale_run"
  | "owner_repository_unverified"
  | "stale_repository";
export type CodeOwnershipResult =
  | { kind: "owner"; taskId: string }
  | { kind: "none" }
  | { kind: "ambiguous"; reason: "ambiguous_owner" }
  | { kind: "stale"; reason: CodeOwnershipStaleReason };

function repositoryHost(url: string): string | null {
  try {
    return new URL(canonicalRepoUrl(url)).host;
  } catch {
    return null;
  }
}

/** Read-only, including when called under an owner task lock; never picks a newest task. */
export async function resolveCodeOwnership(
  tx: AppDb | Tx,
  input: CodeOwnershipInput,
): Promise<CodeOwnershipResult> {
  const repository = repositoryIdentityKey(input.repoUrl, input.provider);
  if (
    !repository ||
    !input.repoId ||
    new URL(input.repoUrl).host !== input.host ||
    (!input.branch && !input.headSha && !input.pullRequestNumber)
  )
    return { kind: "none" };
  const pushRows = await tx
    .select({ push: gitPushRequests, task: tasks })
    .from(gitPushRequests)
    .innerJoin(tasks, eq(tasks.id, gitPushRequests.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, input.accountId),
        eq(gitPushRequests.gitProvider, input.provider),
        eq(gitPushRequests.state, "succeeded"),
      ),
    )
    .orderBy(asc(gitPushRequests.createdAt), asc(gitPushRequests.id));
  const pushes = pushRows.filter(
    ({ push }) =>
      repositoryHost(push.repoUrl) === input.host &&
      (push.forgeRepoId === input.repoId ||
        repositoryIdentityKey(push.repoUrl, input.provider) === repository) &&
      push.headSha,
  );
  const repositoryUrlsByTask = new Map<string, Set<string>>();
  for (const { push } of pushes) {
    if (push.forgeRepoId !== input.repoId) continue;
    const urls = repositoryUrlsByTask.get(push.taskId) ?? new Set<string>();
    urls.add(push.repoUrl);
    repositoryUrlsByTask.set(push.taskId, urls);
  }
  const artifactRows = await tx
    .select({ artifact: artifacts, task: tasks, project: projects })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, input.accountId),
        inArray(artifacts.type, ["pr", "branch-pushed"]),
      ),
    );
  const relevantArtifacts = artifactRows.filter(({ artifact, task, project }) => {
    const repo = task.codeTarget?.repository;
    if (
      repo &&
      (repo.provider !== input.provider ||
        (repo.forgeRepoId !== null && repo.forgeRepoId !== input.repoId) ||
        repositoryHost(repo.repoUrl) !== input.host ||
        (repo.forgeRepoId === null &&
          repositoryIdentityKey(repo.repoUrl, input.provider) !== repository))
    )
      return false;
    if (
      !repo &&
      (project.gitProvider !== input.provider ||
        (project.forgeRepoId !== null && project.forgeRepoId !== input.repoId) ||
        repositoryHost(project.repoUrl ?? "") !== input.host ||
        (project.forgeRepoId === null &&
          repositoryIdentityKey(project.repoUrl ?? "", input.provider) !== repository))
    )
      return false;
    if (artifact.type !== "pr") return true;
    const repositoryUrls = [
      input.repoUrl,
      repo?.repoUrl,
      project.repoUrl,
      ...(repositoryUrlsByTask.get(task.id) ?? []),
    ];
    return repositoryUrls.some(
      (url) =>
        url !== null &&
        url !== undefined &&
        pullRequestBelongsToRepository(artifact.prUrl, url, input.provider),
    );
  });
  const latestByOwnerBranch = new Map<string, typeof gitPushRequests.$inferSelect>();
  for (const { push, task } of pushes)
    latestByOwnerBranch.set(JSON.stringify([task.id, push.branch]), push);
  const candidates = new Map<
    string,
    { stale?: CodeOwnershipStaleReason; observationChanged?: boolean }
  >();
  const sha = input.headSha?.toLowerCase();
  const liveHeadMismatch =
    input.livePullRequestHead !== undefined &&
    input.livePullRequestHead.headSha.toLowerCase() !== sha;
  for (const { push, task } of pushes) {
    if (
      (input.branch && push.branch !== input.branch) ||
      (!input.branch && sha && push.headSha?.toLowerCase() !== sha)
    )
      continue;
    if (
      input.pullRequestNumber &&
      !input.branch &&
      !sha &&
      !relevantArtifacts.some(
        ({ artifact }) =>
          artifact.taskId === task.id && artifact.prNumber === input.pullRequestNumber,
      )
    )
      continue;
    const latest = latestByOwnerBranch.get(JSON.stringify([task.id, push.branch]));
    if (!latest) continue;
    if (latest.forgeRepoId !== input.repoId) {
      candidates.set(task.id, {
        stale: latest.forgeRepoId === null ? "owner_repository_unverified" : "stale_repository",
      });
      continue;
    }
    const staleEpoch =
      (latest.codeTargetEpoch !== null && latest.codeTargetEpoch !== task.codeTargetEpoch) ||
      (input.codeTargetEpoch !== undefined && input.codeTargetEpoch !== task.codeTargetEpoch);
    const staleHead = liveHeadMismatch || Boolean(sha && latest.headSha?.toLowerCase() !== sha);
    candidates.set(task.id, {
      ...(staleEpoch ? { stale: "stale_epoch" } : staleHead ? { stale: "stale_head" } : {}),
    });
  }
  for (const { artifact, task } of relevantArtifacts) {
    if (artifact.type !== "pr") continue;
    const branch = artifact.refData.headBranch;
    const head = artifact.refData.headSha;
    if (
      input.pullRequestNumber
        ? artifact.prNumber !== input.pullRequestNumber
        : input.branch
          ? branch !== input.branch
          : typeof head !== "string" || head.toLowerCase() !== sha
    )
      continue;
    const staleEpoch =
      input.codeTargetEpoch !== undefined && input.codeTargetEpoch !== task.codeTargetEpoch;
    const previous = candidates.get(task.id);
    const latest = latestByOwnerBranch.get(JSON.stringify([task.id, branch]));
    const live = input.livePullRequestHead;
    const observed = live?.artifactHeads?.find((entry) => entry.artifactId === artifact.id);
    const artifactHead = typeof head === "string" ? head.toLowerCase() : null;
    const observationChanged =
      live?.prNumber === artifact.prNumber &&
      artifactHead !== live.headSha.toLowerCase() &&
      (!observed || artifactHead !== (observed.headSha?.toLowerCase() ?? null));
    // Frozen provider evidence can corroborate heads absent from unc's push history.
    const liveArtifactHead =
      sha !== undefined &&
      input.livePullRequestHead?.prNumber === artifact.prNumber &&
      input.livePullRequestHead.headSha.toLowerCase() === sha &&
      (!input.requireConfirmedPush ||
        (previous !== undefined && !previous.stale && latest?.headSha?.toLowerCase() === sha));
    // Without live evidence, only an earlier confirmed push proves a lagging projection.
    const historicalArtifactHead =
      previous !== undefined &&
      !previous.stale &&
      sha !== undefined &&
      latest?.headSha?.toLowerCase() === sha &&
      typeof head === "string" &&
      pushes.some(
        ({ push }) =>
          push.taskId === task.id &&
          push.branch === branch &&
          push.forgeRepoId === input.repoId &&
          push.id !== latest.id &&
          push.headSha?.toLowerCase() === head.toLowerCase(),
      );
    const staleHead =
      liveHeadMismatch ||
      (sha !== undefined &&
        (typeof head !== "string" || head.toLowerCase() !== sha) &&
        !liveArtifactHead &&
        !historicalArtifactHead) ||
      (input.branch !== undefined && branch !== input.branch);

    const immutableRepository =
      previous !== undefined || task.codeTarget?.repository.forgeRepoId === input.repoId;
    candidates.set(task.id, {
      ...(previous?.stale
        ? previous
        : !immutableRepository
          ? { stale: "owner_repository_unverified" }
          : staleEpoch
            ? { stale: "stale_epoch" }
            : staleHead
              ? { stale: "stale_head" }
              : {}),
      observationChanged: previous?.observationChanged === true || observationChanged,
    });
  }
  const recordOwners = input.headSha
    ? await tx
        .selectDistinct({ taskId: codeOwnershipRecords.taskId, epoch: tasks.codeTargetEpoch })
        .from(codeOwnershipRecords)
        .innerJoin(tasks, eq(tasks.id, codeOwnershipRecords.taskId))
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(
          and(
            eq(codeOwnershipRecords.accountId, input.accountId),
            eq(projects.accountId, input.accountId),
            eq(codeOwnershipRecords.host, input.host),
            eq(codeOwnershipRecords.forgeRepoId, input.repoId),
            eq(codeOwnershipRecords.commitSha, input.headSha.toLowerCase()),
            input.tagName
              ? and(
                  eq(codeOwnershipRecords.kind, "tag"),
                  eq(codeOwnershipRecords.refName, input.tagName),
                )
              : undefined,
          ),
        )
    : [];
  const recordTaskIds = new Set(recordOwners.map((owner) => owner.taskId));
  for (const owner of recordOwners)
    candidates.set(
      owner.taskId,
      input.codeTargetEpoch !== undefined && input.codeTargetEpoch !== owner.epoch
        ? { stale: "stale_epoch" }
        : {},
    );
  if (candidates.size > 1) return { kind: "ambiguous", reason: "ambiguous_owner" };
  const selected = [...candidates.entries()][0];
  if (!selected) return { kind: "none" };
  if (selected[1].stale) return { kind: "stale", reason: selected[1].stale };
  if (selected[1].observationChanged) throw new CodeOwnershipObservationChanged();
  if ((input.runId || input.jobId) && !recordTaskIds.has(selected[0])) {
    const runs = relevantArtifacts
      .filter(
        ({ artifact }) =>
          artifact.taskId === selected[0] &&
          (typeof artifact.refData.headSha === "string"
            ? artifact.refData.headSha.toLowerCase() === sha
            : typeof artifact.refData.sha === "string" &&
              artifact.refData.sha.toLowerCase() === sha),
      )
      .flatMap(({ artifact }) => {
        const run = readCiRun(artifact.refData);
        return run ? [run] : [];
      });
    const matches = runs.some((run) =>
      input.provider === "gitlab"
        ? (!input.runId || String(run.pipelineId) === input.runId) &&
          (!input.jobId || Object.values(run.jobs).some((job) => String(job.id) === input.jobId))
        : Object.entries(run.jobs).some(
            ([key, job]) =>
              (!input.runId || key.startsWith(`${input.runId}/`)) &&
              (!input.jobId || String(job.id) === input.jobId),
          ),
    );
    if (!matches) return { kind: "stale", reason: "stale_run" };
  }
  return { kind: "owner", taskId: selected[0] };
}

export function codeOwnershipFollowUpOwner(
  result: CodeOwnershipResult,
): { taskId: string } | { refused: string } | null {
  return result.kind === "owner"
    ? { taskId: result.taskId }
    : result.kind === "none"
      ? null
      : {
          refused:
            result.reason === "owner_repository_unverified"
              ? "Repository id unknown; re-save the project's git credentials"
              : result.reason,
        };
}
