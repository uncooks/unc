import { and, asc, eq, inArray } from "drizzle-orm";
import { readCiRun } from "@/lib/ci-status";
import type { AppDb } from "@/server/db/client";
import {
  artifacts,
  codeOwnershipRecords,
  gitPushRequests,
  projectGitRemotes,
  projects,
  tasks,
  type GitProvider,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  canonicalRepoUrl,
  effectiveGitRepoUrl,
  pullRequestBelongsToRepository,
  repositoryIdentityKey,
  repositoryCoordinates,
} from "@/server/git/repo-url";
import type { ForgeLivePullRequestHead, ForgePushOwnerProof } from "../forge/contracts";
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
  /** A release/tag lookup reads only tag records of that exact name; merge records are skipped. */
  tagName?: string;
  branch?: string;
  pullRequestNumber?: number;
  runId?: string;
  jobId?: string;
  codeTargetEpoch?: number;
  /** Provider lookup evidence frozen by occurrence enrichment, never webhook head data. */
  livePullRequestHead?: ForgeLivePullRequestHead;
  requireConfirmedPush?: boolean;
  remoteMode?: true;
  /** First binding may identify a qualifying owner while its PR head still awaits provider proof. */
  awaitLiveHead?: true;
  capturePushOwner?: true;
  expectedPushOwner?: ForgePushOwnerProof;
}
export type CodeOwnershipStaleReason =
  | "stale_head"
  | "stale_epoch"
  | "stale_run"
  | "owner_repository_unverified"
  | "stale_repository";
export type CodeOwnershipResult =
  | { kind: "owner"; taskId: string; pushOwner?: ForgePushOwnerProof }
  | { kind: "none" }
  | { kind: "ambiguous"; reason: "ambiguous_owner" }
  | { kind: "stale"; reason: CodeOwnershipStaleReason };

function repositoryHost(url: string, remoteMode = false): string | null {
  try {
    return new URL(remoteMode ? effectiveGitRepoUrl(url) : canonicalRepoUrl(url)).host;
  } catch {
    return null;
  }
}

const pinnedRepository = {
  gitProvider: projectGitRemotes.gitProvider,
  forgeRepoId: projectGitRemotes.forgeRepoId,
  origin: projectGitRemotes.origin,
  repoUrl: projectGitRemotes.repoUrl,
};

const taskPin = and(
  eq(projectGitRemotes.projectId, tasks.projectId),
  eq(projectGitRemotes.accountId, projects.accountId),
  eq(projectGitRemotes.id, tasks.remoteId),
  eq(projectGitRemotes.state, "attached"),
);

function repositoryOrigin(url: string): string | null {
  try {
    return repositoryCoordinates(url).origin;
  } catch {
    return null;
  }
}

function matchesPin(
  pin: { gitProvider: GitProvider; forgeRepoId: string | null; origin: string } | null,
  input: RepositoryLookup,
) {
  return (
    !!pin &&
    pin.gitProvider === input.provider &&
    pin.forgeRepoId === input.repoId &&
    pin.origin === repositoryOrigin(input.repoUrl)
  );
}

type RepositoryLookup = Pick<
  CodeOwnershipInput,
  "accountId" | "provider" | "repoUrl" | "host" | "repoId" | "remoteMode"
>;

/** Shared PR evidence at pre-I/O observation and locked owner settlement. */
export async function readCodeOwnershipArtifacts(
  db: AppDb | Tx,
  input: RepositoryLookup,
  repositoryUrlsByTask: ReadonlyMap<string, Set<string>> = new Map(),
) {
  const repository = repositoryIdentityKey(input.repoUrl, input.provider);
  if (!repository) return [];
  const artifactRows = await db
    .select({ artifact: artifacts, task: tasks, project: projects, pin: pinnedRepository })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(projectGitRemotes, taskPin)
    .where(
      and(
        eq(projects.accountId, input.accountId),
        inArray(artifacts.type, ["pr", "branch-pushed"]),
      ),
    );
  return artifactRows.filter(({ artifact, task, project, pin }) => {
    if (input.remoteMode && !matchesPin(pin, input)) return false;
    const repo = task.codeTarget?.repository;
    if (
      repo &&
      (repo.provider !== input.provider ||
        (repo.forgeRepoId !== null && repo.forgeRepoId !== input.repoId) ||
        repositoryHost(repo.repoUrl, input.remoteMode) !== input.host ||
        (input.remoteMode &&
          !matchesPin(
            {
              gitProvider: repo.provider,
              forgeRepoId: repo.forgeRepoId,
              origin: repositoryOrigin(repo.repoUrl) ?? "",
            },
            input,
          )) ||
        (repo.forgeRepoId === null &&
          repositoryIdentityKey(repo.repoUrl, input.provider) !== repository))
    )
      return false;
    if (
      !input.remoteMode &&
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
      input.remoteMode ? pin?.repoUrl : project.repoUrl,
      ...(!input.remoteMode ? (repositoryUrlsByTask.get(task.id) ?? []) : []),
    ];
    return repositoryUrls.some(
      (url) =>
        url !== null &&
        url !== undefined &&
        pullRequestBelongsToRepository(artifact.prUrl, url, input.provider),
    );
  });
}

/** Read-only, including when called under an owner task lock; never picks a newest task. */
export async function resolveCodeOwnership(
  tx: AppDb | Tx,
  input: CodeOwnershipInput,
  retained?: import("@/server/db/schema").ForgeTargetAdoption,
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
    .select({ push: gitPushRequests, task: tasks, pin: pinnedRepository })
    .from(gitPushRequests)
    .innerJoin(tasks, eq(tasks.id, gitPushRequests.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(projectGitRemotes, taskPin)
    .where(
      and(
        eq(projects.accountId, input.accountId),
        eq(gitPushRequests.gitProvider, input.provider),
        eq(gitPushRequests.state, "succeeded"),
      ),
    )
    .orderBy(asc(gitPushRequests.createdAt), asc(gitPushRequests.id));
  const pushes = pushRows.filter(
    ({ push, pin, task }) =>
      (!input.remoteMode ||
        (matchesPin(pin, input) &&
          push.projectId === task.projectId &&
          repositoryOrigin(push.repoUrl) === pin?.origin)) &&
      repositoryHost(push.repoUrl, input.remoteMode) === input.host &&
      (push.forgeRepoId === input.repoId ||
        repositoryIdentityKey(push.repoUrl, input.provider) === repository) &&
      push.headSha,
  );
  const requireRemotePush =
    input.remoteMode === true &&
    (input.requireConfirmedPush === true ||
      (input.pullRequestNumber !== undefined && !input.headSha && !input.branch));
  const repositoryUrlsByTask = new Map<string, Set<string>>();
  for (const { push } of pushes) {
    if (push.forgeRepoId !== input.repoId) continue;
    const urls = repositoryUrlsByTask.get(push.taskId) ?? new Set<string>();
    urls.add(push.repoUrl);
    repositoryUrlsByTask.set(push.taskId, urls);
  }
  const relevantArtifacts = await readCodeOwnershipArtifacts(tx, input, repositoryUrlsByTask);
  const latestByOwnerBranch = new Map<string, typeof gitPushRequests.$inferSelect>();
  for (const { push, task } of pushes)
    latestByOwnerBranch.set(JSON.stringify([task.id, push.branch]), push);
  const confirmedByOwner = new Map<string, ForgePushOwnerProof>();
  const candidates = new Map<
    string,
    { stale?: CodeOwnershipStaleReason; observationChanged?: boolean }
  >();
  const sha = input.headSha?.toLowerCase();
  const liveHeadMismatch =
    input.livePullRequestHead !== undefined &&
    (input.livePullRequestHead.headSha.toLowerCase() !== sha ||
      (input.pullRequestNumber !== undefined &&
        input.livePullRequestHead.prNumber !== input.pullRequestNumber));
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
          artifact.taskId === task.id &&
          artifact.prNumber === input.pullRequestNumber &&
          (!input.remoteMode ||
            (artifact.type === "pr" && artifact.refData.headBranch === push.branch)),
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
    const target = task.codeTarget;
    if (
      input.remoteMode &&
      target &&
      (target.branch !== latest.branch ||
        !matchesPin(
          {
            gitProvider: target.repository.provider,
            forgeRepoId: target.repository.forgeRepoId,
            origin: repositoryOrigin(target.repository.repoUrl) ?? "",
          },
          input,
        ))
    ) {
      candidates.set(task.id, { stale: "stale_repository" });
      continue;
    }
    const adopted =
      retained &&
      input.remoteMode &&
      retained.taskId === task.id &&
      retained.launchEpoch === task.codeTargetEpoch &&
      retained.remoteId === task.remoteId &&
      retained.projectId === task.projectId &&
      retained.pushId === latest.id &&
      retained.epoch === latest.codeTargetEpoch &&
      retained.branch === target?.branch &&
      retained.head === latest.headSha &&
      // AgentSpawned replaces the pending adoption marker with the actual
      // checkout head. A cleared marker alone is not checkout evidence.
      retained.head === (task.codeTargetAdoptFromSha ?? task.codeTargetRemoteHeadSha) &&
      retained.head === (task.codeTargetRemoteHeadSha ?? target.initialHeadSha) &&
      retained.number === input.pullRequestNumber &&
      relevantArtifacts.some(
        ({ artifact }) =>
          artifact.id === retained.artifactId &&
          artifact.taskId === task.id &&
          artifact.prNumber === retained.number &&
          artifact.refData.headBranch === retained.branch &&
          artifact.refData.headSha === retained.head,
      );
    const staleEpoch =
      (retained !== undefined && task.id === retained.taskId && !adopted) ||
      (!adopted &&
        (latest.codeTargetEpoch === null
          ? input.remoteMode === true && target !== null
          : latest.codeTargetEpoch !== task.codeTargetEpoch)) ||
      (input.codeTargetEpoch !== undefined && input.codeTargetEpoch !== task.codeTargetEpoch);
    const staleHead = liveHeadMismatch || Boolean(sha && latest.headSha?.toLowerCase() !== sha);
    candidates.set(task.id, {
      ...(staleEpoch ? { stale: "stale_epoch" } : staleHead ? { stale: "stale_head" } : {}),
    });
    if (!staleEpoch && !staleHead && task.remoteId)
      confirmedByOwner.set(task.id, {
        taskId: task.id,
        projectId: task.projectId,
        remoteId: task.remoteId,
        pushId: latest.id,
        codeTargetEpoch: adopted ? retained.epoch : task.codeTargetEpoch,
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
    const missingRequiredPush =
      requireRemotePush &&
      (!previous || !latest || (sha !== undefined && latest.headSha?.toLowerCase() !== sha));
    // Frozen provider evidence may corroborate a lagging projection, not substitute a required push.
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
        !historicalArtifactHead &&
        !(input.awaitLiveHead && !missingRequiredPush)) ||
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
            : missingRequiredPush || staleHead
              ? { stale: "stale_head" }
              : {}),
      observationChanged: previous?.observationChanged === true || observationChanged,
    });
  }
  const recordOwners = input.headSha
    ? await tx
        .selectDistinct({
          taskId: codeOwnershipRecords.taskId,
          epoch: tasks.codeTargetEpoch,
          pin: pinnedRepository,
        })
        .from(codeOwnershipRecords)
        .innerJoin(tasks, eq(tasks.id, codeOwnershipRecords.taskId))
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .leftJoin(projectGitRemotes, taskPin)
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
  const verifiedRecords = input.remoteMode
    ? recordOwners.filter(({ pin }) => matchesPin(pin, input))
    : recordOwners;
  const recordTaskIds = new Set(verifiedRecords.map((owner) => owner.taskId));
  for (const owner of verifiedRecords)
    candidates.set(
      owner.taskId,
      input.codeTargetEpoch !== undefined && input.codeTargetEpoch !== owner.epoch
        ? { stale: "stale_epoch" }
        : requireRemotePush
          ? (candidates.get(owner.taskId) ?? { stale: "stale_head" })
          : {},
    );
  if (candidates.size > 1) return { kind: "ambiguous", reason: "ambiguous_owner" };
  const selected = [...candidates.entries()][0];
  if (!selected) return { kind: "none" };
  if (selected[1].stale) return { kind: "stale", reason: selected[1].stale };
  const pushOwner = confirmedByOwner.get(selected[0]);
  const expected = input.expectedPushOwner;
  if (
    expected &&
    (!pushOwner ||
      expected.taskId !== pushOwner.taskId ||
      expected.projectId !== pushOwner.projectId ||
      expected.remoteId !== pushOwner.remoteId ||
      expected.pushId !== pushOwner.pushId ||
      expected.codeTargetEpoch !== pushOwner.codeTargetEpoch)
  )
    return { kind: "stale", reason: "stale_head" };
  if (selected[1].observationChanged) {
    // A staged read binds the selected destination. Dropping its projection could bind a
    // different late holder on retry, so settle the changed proof without another read.
    if (input.remoteMode) return { kind: "stale", reason: "stale_head" };
    throw new CodeOwnershipObservationChanged();
  }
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
  return {
    kind: "owner",
    taskId: selected[0],
    ...(input.capturePushOwner && pushOwner ? { pushOwner } : {}),
  };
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
