import { currentProof, proofOwners, episodes } from "./ci-gitlab";
import { lockedCiTask, pinnedSource, type PinnedOwner } from "./ci-pinned-owners";
import { deriveCiState, isCiAllGreen } from "@/lib/ci-status";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { fullGitShaSchema, type ArtifactRefData } from "@/server/db/json-types";
import { forgeCiHeadStates, projectGitRemotes, projects, tasks } from "@/server/db/schema";
import { forgeSourceSchema, type ForgeSource } from "@/server/git/source-authority-schema";
import { repositoryCoordinates, sameRepositoryUrl } from "@/server/git/repo-url";
import { REVIEW_RELEASE_GRACE_MS } from "@/server/task-state/review-release-grace";

async function coveredCi(
  db: AppDb | Tx,
  accountId: string,
  source: ForgeSource,
  sha: string,
  anchor: Date,
  now: Date,
  mr:
    | { id?: string; taskId?: string; prNumber: number | null; refData: ArtifactRefData }
    | undefined,
  lock: boolean,
) {
  const query = db
    .select()
    .from(forgeCiHeadStates)
    .where(
      and(
        eq(forgeCiHeadStates.accountId, accountId),
        eq(forgeCiHeadStates.provider, source.provider),
        eq(forgeCiHeadStates.host, source.host),
        eq(forgeCiHeadStates.forgeRepoId, source.forgeRepoId),
        eq(forgeCiHeadStates.headSha, sha.toLowerCase()),
      ),
    );
  const [head] = await (lock ? query.for("share") : query);
  if (!head) return false;
  const owner = mr
    ? (await proofOwners(db, head)).find(
        (o) =>
          o.mr === mr.prNumber &&
          o.requestId === mr.refData.providerId &&
          (mr.id ? o.id === mr.id : o.linked && o.taskId === mr.taskId),
      )
    : undefined;
  const status = mr
    ? currentProof(head, owner?.proof)
    : head.coveredDemandRevision === head.demandRevision
      ? head.inventoryStatus
      : null;
  return (
    status === "passed" ||
    (status === "empty" && now.getTime() - anchor.getTime() >= REVIEW_RELEASE_GRACE_MS)
  );
}

/** @public Repository-mode readiness. Pinless Git work never enters scratch grace. */
export async function readRemoteAuthoritativeCiReadiness(
  db: AppDb | Tx,
  taskId: string,
  refData: ArtifactRefData,
  anchor: Date,
  now: Date,
  { lock = true }: { lock?: boolean } = {},
): Promise<boolean> {
  if (refData.merge_conflict === "true" || refData.merge_conflict === "checking") return false;
  const [owner] = await db
    .select({
      accountId: projects.accountId,
      deliveryCode: tasks.deliveryCode,
      hasRepositoryHistory: sql<boolean>`exists (select 1 from project_git_remotes where project_id=tasks.project_id)`,
      codeTarget: tasks.codeTarget,
      remote: {
        id: projectGitRemotes.id,
        state: projectGitRemotes.state,
        repoUrl: projectGitRemotes.repoUrl,
        origin: projectGitRemotes.origin,
        provider: projectGitRemotes.gitProvider,
        repoId: projectGitRemotes.forgeRepoId,
      },
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(
      projectGitRemotes,
      and(
        eq(projectGitRemotes.id, tasks.remoteId),
        eq(projectGitRemotes.projectId, tasks.projectId),
        eq(projectGitRemotes.accountId, projects.accountId),
      ),
    )
    .where(eq(tasks.id, taskId));
  if (!owner) return false;
  if (!owner.codeTarget && (!owner.remote || owner.deliveryCode !== "required")) {
    if (!owner.remote && owner.hasRepositoryHistory && owner.deliveryCode === "required")
      return false;
    const ci = deriveCiState(refData);
    return (
      !ci.hasRunning &&
      !ci.hasFailure &&
      (isCiAllGreen(ci) || now.getTime() - anchor.getTime() >= REVIEW_RELEASE_GRACE_MS)
    );
  }
  const remote = owner.remote;
  const source = forgeSourceSchema.safeParse(refData.repository);
  const sha = fullGitShaSchema.safeParse(
    typeof refData.headSha === "string" ? refData.headSha.toLowerCase() : null,
  );
  if (remote?.state !== "attached" || !remote.repoId || !source.success || !sha.success)
    return false;
  try {
    const repo = repositoryCoordinates(remote.repoUrl);
    const target = owner.codeTarget?.repository;
    if (
      repo.origin !== remote.origin ||
      remote.provider !== source.data.provider ||
      remote.repoId !== source.data.forgeRepoId ||
      new URL(remote.origin).host !== source.data.host ||
      (target &&
        (target.provider !== remote.provider ||
          target.forgeRepoId !== remote.repoId ||
          repositoryCoordinates(target.repoUrl).origin !== remote.origin ||
          !sameRepositoryUrl(target.repoUrl, remote.repoUrl, remote.provider)))
    )
      return false;
  } catch {
    return false;
  }
  const query = db
    .select()
    .from(forgeCiHeadStates)
    .where(
      and(
        eq(forgeCiHeadStates.accountId, owner.accountId),
        eq(forgeCiHeadStates.provider, remote.provider),
        eq(forgeCiHeadStates.host, source.data.host),
        eq(forgeCiHeadStates.forgeRepoId, remote.repoId),
        eq(forgeCiHeadStates.headSha, sha.data),
      ),
    );
  const [head] = await (lock ? query.for("share") : query);
  const common =
    head && remote.provider === "gitlab"
      ? (await episodes(db, head)).find((e) => !e.mr)
      : undefined;
  const status =
    head && remote.provider === "gitlab" && head.inventoryStatus !== "empty"
      ? common?.revision === head.demandRevision && common.fingerprint
        ? common.outcome
        : null
      : head?.inventoryStatus;
  return (
    !!head &&
    head.coveredDemandRevision === head.demandRevision &&
    (status === "passed" ||
      (status === "empty" && now.getTime() - anchor.getTime() >= REVIEW_RELEASE_GRACE_MS))
  );
}

/** @public Exact pinned PR only. No fallback to a newer sibling or grace without coverage. */
export async function readPinnedArtifactCi(
  tx: Tx,
  input: { taskId: string; artifactId: string; sha: string; anchor: Date; now: Date },
) {
  const owner = await lockedCiTask(tx, input.taskId, input.sha);
  const artifact = owner?.prs.find((a) => a.id === input.artifactId);
  if (!owner || !artifact) return false;
  return pinnedPrCovered(tx, owner.pin, artifact, input.sha, input.anchor, input.now);
}

export function pinnedPrCovered(
  tx: Tx,
  pin: PinnedOwner["pin"],
  artifact: {
    id?: string;
    taskId?: string;
    prNumber: number | null;
    refData: import("@/server/db/json-types").ArtifactRefData;
  },
  sha: string,
  anchor: Date,
  now: Date,
  { lock = true }: { lock?: boolean } = {},
) {
  const ref = artifact.refData;
  if (ref.merge_conflict === "true" || ref.merge_conflict === "checking") return false;
  return coveredCi(
    tx,
    pin.accountId,
    pinnedSource(pin),
    sha,
    anchor,
    now,
    pin.provider === "gitlab" ? artifact : undefined,
    lock,
  );
}
