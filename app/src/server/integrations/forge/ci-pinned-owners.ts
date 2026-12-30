import type { JsonObject } from "@/lib/json-value";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { lockLiveProjects, restarting, withForgeTaskLock } from "@/server/git/forge-recovery";
import { readCiRun } from "@/lib/ci-status";
import { and, asc, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  agents,
  artifacts,
  forgeCiHeadStates,
  gitPushRequests,
  projectGitRemotes,
  projectLoops,
  projects,
  projectSubscriptions,
  resultAttemptPublications,
  resultItems,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { authorizesPrArtifactRepository } from "@/server/engine/pr-artifact-repository";
import { adoptedGitlabMrHostSql, legacyGitlabHost } from "@/server/engine/results/pinned-pr-key";
import { forgeWireIdSchema } from "@/server/git/schemas";

import { missingInstallationPermissions } from "@/server/git/github-app/capabilities";
import { GITHUB_APP_OPERATION_PERMISSIONS } from "@/server/git/github-app/operation-permissions";
import {
  lockProjectCoverage,
  automationReaderBatch,
  type RemoteRef,
  type RemoteAnchor,
} from "@/server/git/remote-connection";
import { effectiveGitRepoUrl, pullRequestBelongsToRepository } from "@/server/git/repo-url";
import { frozenForgeSource, sameForgeSource } from "@/server/git/source-authority";
import { artifactHeadShaSql } from "@/server/scheduler/due-owner-liveness";
import { parentFirstTaskOrder, taskNotClosedSql } from "@/server/task-state/task-batch-locks";
import type { Tx } from "@/server/task-state/tx";
import { liveCiAttemptSql, submittedHeadAttempts } from "./ci-attempt-liveness";
import {
  forgeRemoteSubscriptionConfigSchema,
  type ForgeFrozenAuthority,
  type ForgeRemoteAuthority,
} from "./contracts";
import {
  isForgeRemoteActivated,
  matchesForgeRemoteSubscription,
  readForgeRemote,
  snapshotForgeRemote,
} from "./remote-authority";
import { loopSubscriptionOnRemote } from "./ci-loop-heads";
import { exactDesignationCurrent } from "@/server/engine/results/publication";

type Head = Pick<
  typeof forgeCiHeadStates.$inferSelect,
  "accountId" | "projectIds" | "headSha" | "provider" | "host" | "forgeRepoId"
>;
type Artifact = typeof artifacts.$inferSelect & { adoptedFromHost?: string };
type Pin = RemoteAnchor & { projectId: string; remoteId: string; forgeRepoId: string };
type Coordinates = Pick<Pin, "projectId" | "provider" | "repoUrl" | "forgeRepoId">;
export function pinnedSource(pin: Coordinates) {
  return {
    provider: pin.provider,
    host: new URL(effectiveGitRepoUrl(pin.repoUrl)).host,
    forgeRepoId: pin.forgeRepoId,
    repoUrl: pin.repoUrl,
  };
}

/** CI writes compare the frozen stamp of the exact artifact locked at settlement. */
export function ciArtifactSource(pin: Coordinates, artifact: Artifact) {
  const source = pinnedSource(pin);
  return artifact.adoptedFromHost ? { ...source, host: artifact.adoptedFromHost } : source;
}

export function ciRepository(pin: Coordinates) {
  const url = new URL(effectiveGitRepoUrl(pin.repoUrl));
  return {
    id: pin.forgeRepoId,
    url: url.href,
    host: url.host,
    fullPath: url.pathname.slice(1).replace(/\.git$/, ""),
  };
}

/** Failure ledger projection only. Never resolve a credential from this JSON. */
export function ciReaderAuthority(pin: Pin): ForgeFrozenAuthority {
  const pat = pin.kind === "pat";
  return {
    provider: pin.provider,
    accountId: pin.accountId,
    repository: ciRepository(pin),
    config: pat
      ? { via: "pat", projectId: pin.projectId }
      : { via: "installation", integrationId: pin.integrationId },
    lifecycleRevision: pat ? null : pin.lifecycleRevision,
    accessRevision: pat ? null : pin.accessRevision,
    secretId: pin.slot?.secretId ?? null,
    secretUpdatedAt: pin.slot?.updatedAt ?? null,
  };
}

/** Accounting coordinates for demand no credential can read yet. */
export function readerlessCiAuthority(accountId: string, pin: Coordinates): ForgeFrozenAuthority {
  return {
    provider: pin.provider,
    accountId,
    repository: ciRepository(pin),
    config: { via: "pat", projectId: pin.projectId },
    secretId: null,
    secretUpdatedAt: null,
    lifecycleRevision: null,
    accessRevision: null,
  };
}

async function selectedPins(db: AppDbOrTx, refs: RemoteRef[], publication = false) {
  const pins = new Map<string, Pin>();
  for (const reader of await automationReaderBatch(
    db,
    refs,
    publication ? "publication" : "automation",
  )) {
    const anchor = reader?.anchor;
    if (!reader || !anchor?.remoteId || !anchor.projectId || !anchor.forgeRepoId) continue;
    if (
      anchor.kind === "github_app" &&
      missingInstallationPermissions(
        reader.installation ?? null,
        GITHUB_APP_OPERATION_PERMISSIONS.readCommitChecks,
        new Date(reader.nowMs),
      )?.length !== 0
    )
      continue;
    pins.set(anchor.remoteId, {
      ...anchor,
      remoteId: anchor.remoteId,
      projectId: anchor.projectId,
      forgeRepoId: anchor.forgeRepoId,
    });
  }
  return pins;
}

export async function availableCiReaders(db: AppDbOrTx, refs: RemoteRef[]) {
  return new Set((await selectedPins(db, refs)).keys());
}

async function attemptEvidence(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  pin: Coordinates,
  sha: string,
  prs: Artifact[],
  hints: Artifact[],
  branches: Artifact[],
  lock: boolean,
) {
  const taskId = task.id;
  const [link] = await submittedHeadAttempts(tx, sha, [pin.projectId], taskId);
  if (!link) return null;
  const [item] = await tx
    .select()
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, link.attemptId),
        eq(resultItems.projectId, pin.projectId),
        eq(resultItems.role, "primary"),
        inArray(resultItems.registeredType, ["repository_snapshot", "goal_child_snapshot"]),
        eq(resultItems.snapshotHeadSha, sha),
        eq(resultItems.snapshotSourceTaskId, taskId),
        eq(resultItems.snapshotProvider, pin.provider),
      ),
    );
  if (
    !item?.snapshotBranch ||
    (item.snapshotPrUrl &&
      !pullRequestBelongsToRepository(
        item.snapshotPrUrl,
        effectiveGitRepoUrl(pin.repoUrl),
        pin.provider,
      ))
  )
    return null;
  const [publication] = await tx
    .select()
    .from(resultAttemptPublications)
    .where(eq(resultAttemptPublications.attemptId, link.attemptId));
  if (!publication) {
    if (task.codeTarget) return null;
    const branch = item.snapshotBranch;
    const evidence =
      (
        await tx
          .select({ id: gitPushRequests.id })
          .from(gitPushRequests)
          .where(
            and(pinnedPush(taskId, pin, branch), sql`lower(${gitPushRequests.headSha})=${sha}`),
          )
          .limit(1)
      ).length > 0 ||
      branches.some((a) => a.refData.branch === branch) ||
      prs.some((a) => a.refData.headBranch === branch);
    return evidence ? { link, designation: null, pr: null } : null;
  }
  if (
    publication.projectId !== pin.projectId ||
    publication.taskId !== taskId ||
    publication.primaryItemId !== item.id ||
    publication.provider !== pin.provider ||
    publication.submittedHeadSha !== sha ||
    publication.headBranch !== item.snapshotBranch ||
    (item.snapshotPrNumber !== null &&
      item.snapshotPrNumber !== publication.providerPullRequestNumber) ||
    (item.snapshotPrUrl !== null && item.snapshotPrUrl !== publication.providerPullRequestUrl) ||
    !pullRequestBelongsToRepository(
      publication.providerPullRequestUrl,
      effectiveGitRepoUrl(pin.repoUrl),
      pin.provider,
    )
  )
    return null;
  if (task.codeTarget) {
    if (
      task.codeTargetRemoteHeadSha?.toLowerCase() !== sha ||
      task.codeTarget.branch !== publication.headBranch ||
      task.codeTarget.baseBranch !== publication.baseBranch ||
      !forgeWireIdSchema.safeParse(publication.providerPullRequestId).success ||
      Number(/\/(\d+)\/?$/.exec(new URL(publication.providerPullRequestUrl).pathname)?.[1]) !==
        publication.providerPullRequestNumber ||
      !(await exactDesignationCurrent(tx, publication, { lock }))
    )
      return null;
    return { link, designation: publication, pr: null };
  }
  const matches = (a: Artifact) =>
    a.prNumber === publication.providerPullRequestNumber &&
    a.prUrl === publication.providerPullRequestUrl &&
    a.refData.headBranch === publication.headBranch;
  const pr = prs.find(
    (a) => matches(a) && a.refData.providerId === publication.providerPullRequestId,
  );
  if (pr) return { link, designation: publication, pr };
  // An incomplete MR may retain an existing link, never authorize a new one.
  return pin.provider === "gitlab" && hints.some((a) => matches(a) && a.refData.providerId == null)
    ? { deferred: true as const, link }
    : null;
}

export interface PinnedOwner extends StructuralCiOwner {
  pin: Pin;
}

/** Exact ownership without authority to read the provider. */
export interface StructuralCiOwner {
  pin: Coordinates & { remoteId: string };
  linked?: boolean;
  displaced?: boolean;
  taskId: string;
  prs: Artifact[];
  pushId: string | null;
  pushBranch?: string;
  branches: Artifact[];
  attempt: Exclude<Awaited<ReturnType<typeof attemptEvidence>>, { deferred: true }>;
}

/** Reads a commit no live task owns, for the create loops of its project. */
export interface LoopCiReader {
  pin: Pin;
  /** The loop's own connection. Admission routes the verdict through it. */
  authority: ForgeRemoteAuthority;
}

/** Read witnesses only. Linked designations never join the artifact owner list. */
export function pinnedRequests(owner: StructuralCiOwner) {
  const requests = owner.prs.map((a) => ({
    prNumber: a.prNumber,
    refData: { providerId: a.refData.providerId },
    retainedPipeline: readCiRun(a.refData)?.pipelineId,
  }));
  const d = owner.attempt?.designation;
  if (owner.linked && d && !owner.displaced)
    requests.push({
      prNumber: d.providerPullRequestNumber,
      refData: { providerId: d.providerPullRequestId },
      retainedPipeline: undefined,
    });
  return requests;
}
export function pinnedMrs(owners: PinnedOwner[]) {
  const numbers = owners.flatMap((o) =>
    o.pin.provider === "gitlab"
      ? pinnedRequests(o).flatMap((a) => (a.prNumber ? [a.prNumber] : []))
      : [],
  );
  return [...new Set(numbers)].sort((a, b) => a - b);
}

// Compare saved logical authorities on both sides. URL.origin strips explicit
// HTTP :80, which denotes a distinct HTTPS endpoint for a converted GitLab pin.
function pushOrigin(url: SQL) {
  return sql`lower(substring(${url} from '^https?://[^/]+'))`;
}

function pinnedPush(taskId: string, pin: Coordinates, branch: string) {
  return and(
    eq(gitPushRequests.taskId, taskId),
    eq(gitPushRequests.projectId, pin.projectId),
    eq(gitPushRequests.state, "succeeded"),
    eq(gitPushRequests.branch, branch),
    eq(gitPushRequests.gitProvider, pin.provider),
    eq(gitPushRequests.forgeRepoId, pin.forgeRepoId),
    sql`${pushOrigin(sql`${gitPushRequests.repoUrl}`)}=${pushOrigin(sql`${pin.repoUrl}::text`)}`,
  );
}
const pushOnPin = sql`p.project_id=r.project_id AND p.state='succeeded'
  AND p.git_provider=r.git_provider AND p.forge_repo_id=r.forge_repo_id
  AND ${pushOrigin(sql`p.repo_url`)}=${pushOrigin(sql`r.repo_url`)}`;
const artifactOnPin = sql`a.project_id=r.project_id
  AND a.ref_data#>>'{repository,forgeRepoId}'=r.forge_repo_id
  AND a.ref_data#>>'{repository,provider}'=r.git_provider::text
  AND a.ref_data#>>'{repository,host}'=split_part(r.origin,'://',2)`;

// A push displaces branch-artifact fallback even when its head or epoch
// no longer matches. Rank within the pinned repository before testing SHA.
function branchAtHeadSql(sha: string | SQL) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM agents ag
    JOIN project_git_remotes r ON r.id=${tasks.remoteId} AND r.project_id=${tasks.projectId}
    LEFT JOIN LATERAL (
      SELECT p.head_sha,p.coordinator_agent_id,p.code_target_epoch,p.id
      FROM git_push_requests p
      WHERE p.task_id=ag.task_id AND p.branch=ag.branch_name AND ${pushOnPin}
      ORDER BY p.created_at DESC,p.id DESC LIMIT 1
    ) latest ON true
    WHERE ag.task_id=${tasks.id} AND ag.wire_name='coordinator'
      AND (${tasks.codeTarget} IS NULL OR ${tasks.codeTarget}->>'branch'=ag.branch_name)
      AND CASE WHEN latest.id IS NOT NULL THEN
        latest.coordinator_agent_id=ag.id AND lower(latest.head_sha)=${sha}
        AND (latest.code_target_epoch IS NULL OR latest.code_target_epoch=${tasks.codeTargetEpoch})
      ELSE (
        SELECT lower(a.ref_data->>'sha') FROM artifacts a
        WHERE a.task_id=ag.task_id AND a.agent_id=ag.id AND ${artifactOnPin}
          AND a.type='branch-pushed' AND a.ref_data->>'branch'=ag.branch_name
        ORDER BY a.seq DESC NULLS LAST,a.created_at DESC,a.id DESC LIMIT 1
      )=${sha} END
  )`;
}

export function designationDisplaced(taskId: SQL, id: SQL, sha: string | SQL) {
  return sql`exists(select 1 from integration_inbox i where i.task_id=${taskId} and i.connection_key='forge_machine:request:v1'
     and i.payload->>'designationId'=${id} and i.payload->>'sha'=${sha}
     and (i.access_target#>>'{frozen,gitlabCiProof,status}'='displaced' or i.access_target#>>'{frozen,status}' in ('advanced','retargeted')))`;
}

function requestWitnessSql(sha: string | SQL, mrOnly: boolean) {
  const pr = sql`EXISTS (SELECT 1 FROM artifacts a WHERE a.task_id=${tasks.id}
    AND (${artifactOnPin} OR ${adoptedGitlabMrHostSql(sql`a`)}=split_part(r.origin,'://',2))
    ${
      mrOnly
        ? sql`AND a.pr_number>0 AND jsonb_typeof(a.ref_data->'providerId')='string'
       AND a.ref_data->>'providerId' ~ '^[1-9][0-9]{0,19}$'`
        : sql.empty()
    }
    AND a.type='pr' AND ${artifactHeadShaSql(sql`a`)}=${sha} ORDER BY a.created_at DESC NULLS LAST, a.id DESC NULLS LAST LIMIT 1 OFFSET 0)`;
  // PRs qualify independently. A local snapshot alone never owns remote work:
  // linked tasks need their designation; unlinked ones can retain a landed
  // snapshot even after the coordinator branch advances.
  const attempt = sql`EXISTS (
    SELECT 1 FROM result_items i
    LEFT JOIN result_attempt_publications rp ON rp.attempt_id=i.attempt_id
    WHERE i.snapshot_source_task_id=${tasks.id} AND i.project_id=r.project_id
      AND i.role='primary' AND i.registered_type IN ('repository_snapshot','goal_child_snapshot')
      AND i.snapshot_provider=r.git_provider AND i.snapshot_head_sha=${sha}
      AND ${liveCiAttemptSql(
        {
          attemptId: sql`i.attempt_id`,
          taskId: sql`i.snapshot_source_task_id`,
          projectId: sql`i.project_id`,
        },
        sql`${sha}`,
      )}
      AND CASE WHEN ${tasks.codeTarget} IS NOT NULL THEN
        rp.task_id=${tasks.id} AND rp.project_id=r.project_id AND rp.primary_item_id=i.id
        AND rp.provider=r.git_provider AND rp.submitted_head_sha=${sha}
        AND rp.head_branch=i.snapshot_branch AND rp.head_branch=${tasks.codeTarget}->>'branch'
        AND rp.base_branch=${tasks.codeTarget}->>'baseBranch' AND lower(${tasks.codeTargetRemoteHeadSha})=${sha}
        ${
          mrOnly
            ? sql`AND rp.provider_pull_request_number>0 AND rp.provider_pull_request_id ~ '^[1-9][0-9]{0,19}$'
          AND ${tasks.codeTarget}#>>'{repository,forgeRepoId}'=r.forge_repo_id
          AND ${tasks.codeTarget}#>>'{repository,provider}'='gitlab'
          AND NOT ${designationDisplaced(sql`${tasks.id}`, sql`rp.id`, sha)}`
            : sql.empty()
        }
      ELSE ${
        mrOnly
          ? sql`false`
          : sql`rp.id IS NULL AND (
        EXISTS (SELECT 1 FROM git_push_requests p WHERE p.task_id=${tasks.id} AND ${pushOnPin}
          AND p.branch=i.snapshot_branch AND lower(p.head_sha)=${sha})
        OR EXISTS (SELECT 1 FROM artifacts a WHERE a.task_id=${tasks.id} AND ${artifactOnPin}
          AND a.type='branch-pushed' AND a.ref_data->>'branch'=i.snapshot_branch
          AND lower(a.ref_data->>'sha')=${sha})
      )`
      } END)`;
  return sql`(${pr} OR ${attempt})`;
}

// Only participating readers can issue a target read. The locked owner check
// still proves the publication, current credential and operation.
export function possibleMrReadSql() {
  const h = forgeCiHeadStates;
  return sql`exists(select from project_git_remotes r
    join tasks on tasks.remote_id=r.id and tasks.project_id=r.project_id
    join task_states ts on ts.task_id=tasks.id and ts.phase<>'closed'
    join projects p on p.id=r.project_id and p.account_id=r.account_id and p.canvas_deletion_started_at is null
    where r.account_id=${h.accountId} and r.project_id=any(${h.projectIds}) and r.state='attached'
      and r.git_provider='gitlab' and r.forge_repo_id=${h.forgeRepoId} and split_part(r.origin,'://',2)=${h.host}
      and ${requestWitnessSql(sql`${h.headSha}`, true)})`;
}

function witnessSql(sha: string | SQL, participant: SQL, retention: boolean) {
  return sql`((${retention ? sql`true` : participant} AND ${requestWitnessSql(sha, false)}) OR (${participant} AND ${branchAtHeadSql(sha)}))`;
}

// The fact already names its exact task and attachment. The head-specific
// witness can disappear while both the task and attachment remain live.
export function factWitnessSql(sha: SQL) {
  return sql`exists(select from project_git_remotes r
    where r.id=${tasks.remoteId} and r.project_id=${tasks.projectId} and r.state='attached'
    and ${witnessSql(sha, sql`true`, false)})`;
}

// The discovery join has already matched the project, remote and head.
export function participantWitnessSql(sha: SQL) {
  return witnessSql(sha, sql`true`, false);
}

function headCandidateSql(head: Head, retention: boolean) {
  const participant = inArray(tasks.projectId, head.projectIds);
  return sql`EXISTS (SELECT 1 FROM project_git_remotes r
    WHERE r.id=${tasks.remoteId} AND r.project_id=${tasks.projectId}
      AND r.account_id=${head.accountId} AND r.state='attached'
      AND r.git_provider=${head.provider} AND r.forge_repo_id=${head.forgeRepoId}
      AND split_part(r.origin,'://',2)=${head.host}
      AND ${witnessSql(head.headSha, participant, retention)})`;
}

async function loopCandidates(tx: Tx, head: Head, excludingProjects: string[]) {
  const projectIds = head.projectIds.filter((id) => !excludingProjects.includes(id));
  if (!projectIds.length) return [];
  const { rows } = await tx.execute<{
    projectId: string;
    remoteId: string;
    config: JsonObject;
  }>(sql`
    SELECT r.project_id AS "projectId", r.id AS "remoteId",
      ${projectSubscriptions.authorityConfig} AS config
    FROM project_git_remotes r
    JOIN projects p ON p.id=r.project_id AND p.account_id=r.account_id
      AND p.canvas_deletion_started_at IS NULL
    CROSS JOIN ${projectSubscriptions} CROSS JOIN ${projectLoops}
    WHERE r.account_id=${head.accountId} AND r.project_id IN ${projectIds}
      AND r.git_provider=${head.provider} AND r.forge_repo_id=${head.forgeRepoId}
      AND split_part(r.origin,'://',2)=${head.host} AND ${loopSubscriptionOnRemote}
    ORDER BY r.project_id, r.id, ${projectSubscriptions.id}`);
  return rows;
}

/** One reader per attachment. Its authority must still be the one the loop subscribed with. */
async function selectLoopReaders(
  tx: Tx,
  candidates: Awaited<ReturnType<typeof loopCandidates>>,
  pins: ReadonlyMap<string, { reader: Pin | null }>,
) {
  const readers: LoopCiReader[] = [];
  for (const remoteId of new Set(candidates.map((c) => c.remoteId))) {
    const pin = pins.get(remoteId)?.reader;
    const row = pin && (await readForgeRemote(tx, pin));
    const authority = row && (await snapshotForgeRemote(tx, pin, pin, { row }));
    if (!authority || !isForgeRemoteActivated(row, authority)) continue;
    const subscribed = candidates.some((c) => {
      const config = forgeRemoteSubscriptionConfigSchema.safeParse(c.config);
      return (
        c.remoteId === remoteId &&
        config.success &&
        matchesForgeRemoteSubscription(authority, config.data)
      );
    });
    if (subscribed) readers.push({ pin, authority });
  }
  return readers;
}

/** Status modes read evidence without locks. Check mode fences coverage and
 * attachments without locking task evidence. Writers also lock task evidence
 * before the aggregate. */
export async function lockedCiOwners(
  tx: Tx,
  scope:
    | Head
    | {
        accountId: string;
        taskId: string;
        headSha: string;
        publication?: true;
        structuralOnly?: true;
        excludeClosed?: true;
      },
  mode: "reader" | "settle" | "retain" | "check" | "status" | "retain-status" = "reader",
  excludingProjects: string[] = [],
) {
  const sha = scope.headSha;
  const display = mode === "status" || mode === "retain-status";
  const lockOwner = !display && mode !== "check";
  const retain = mode === "retain" || mode === "retain-status";
  const retention =
    "provider" in scope && (retain || (mode === "settle" && scope.provider === "gitlab"));
  const retentionIds: string[] = [];
  // A participating request can outlive its grant. It constrains union completeness,
  // not the set of requests the reader may send to the provider.
  const participatingMrs: { mr: number; requestId: string }[] = [];
  const structural: StructuralCiOwner[] = [];
  const outsideDemand = (projectId: string) =>
    "projectIds" in scope && !scope.projectIds.includes(projectId);
  // Closure can commit between discovery and the task lock statement.
  const participating = "taskId" in scope && !scope.excludeClosed ? undefined : taskNotClosedSql();
  const candidates = await tx
    .select({ id: tasks.id, projectId: tasks.projectId, remoteId: tasks.remoteId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, scope.accountId),
        excludingProjects.length ? sql`${tasks.projectId} not in ${excludingProjects}` : undefined,
        sql`${projects.canvasDeletionStartedAt} is null`,
        participating,
        "taskId" in scope ? eq(tasks.id, scope.taskId) : headCandidateSql(scope, retention),
      ),
    )
    .orderBy(asc(tasks.projectId), asc(tasks.remoteId), asc(tasks.id));
  // Whether a candidate task really owns the commit is known only under its
  // lock, so loop attachments join the same project and remote prefix.
  const loops = "provider" in scope ? await loopCandidates(tx, scope, excludingProjects) : [];
  const attachments = [...candidates, ...loops];
  if (!display)
    await lockProjectCoverage(
      tx,
      scope.accountId,
      attachments.map((c) => c.projectId),
    );
  // Reader loss is reversible. Only the attached coordinates and live task
  // evidence decide whether outstanding demand can be retired.
  if (!display && attachments.length)
    await lockLiveProjects(
      tx,
      scope.accountId,
      attachments.map((c) => c.projectId),
    );
  const pins = new Map<string, { coordinates: Coordinates; reader: Pin | null }>();
  const refs: RemoteRef[] = [];
  const ids = [...new Set(attachments.flatMap((c) => (c.remoteId ? [c.remoteId] : [])))];
  const query = tx
    .select({
      id: projectGitRemotes.id,
      projectId: projectGitRemotes.projectId,
      gitProvider: projectGitRemotes.gitProvider,
      repoUrl: projectGitRemotes.repoUrl,
      forgeRepoId: projectGitRemotes.forgeRepoId,
    })
    .from(projectGitRemotes)
    .where(
      and(
        eq(projectGitRemotes.accountId, scope.accountId),
        inArray(projectGitRemotes.id, ids),
        eq(projectGitRemotes.state, "attached"),
      ),
    )
    .orderBy(projectGitRemotes.projectId, projectGitRemotes.id);
  const remotes = ids.length ? await (display ? query : query.for("share", { noWait: true })) : [];
  for (const remote of remotes) {
    const { id: remoteId, projectId, gitProvider: provider, repoUrl, forgeRepoId } = remote;
    if (
      !forgeRepoId ||
      !attachments.some((c) => c.remoteId === remoteId && c.projectId === projectId)
    )
      continue;
    const coordinates = { provider, projectId, repoUrl, forgeRepoId };
    if ("provider" in scope && !sameForgeSource(scope, pinnedSource(coordinates))) continue;
    pins.set(remoteId, { coordinates, reader: null });
    if (!outsideDemand(projectId) && !("structuralOnly" in scope && scope.structuralOnly))
      refs.push({ accountId: scope.accountId, projectId, remoteId });
  }
  for (const [id, pin] of await selectedPins(
    tx,
    refs,
    "publication" in scope && !!scope.publication,
  )) {
    const entry = pins.get(id);
    if (entry) entry.reader = pin;
  }
  const owners: PinnedOwner[] = [];
  let witness: StructuralCiOwner | undefined;
  const deferred: (typeof forgeCiHeadStates.$inferSelect)["pendingAttempts"] = [];
  let liveWitness = false;
  // An admitted mailbox input needs current access, not an outstanding CI owner.
  const taskPin = "taskId" in scope ? pins.values().next().value?.reader : undefined;
  // A live task takes the commit from the loops, with or without a reader.
  const loopParticipants = async () => {
    const attached = liveWitness ? [] : loops.filter((l) => pins.has(l.remoteId));
    return {
      loopWitnesses: [...pins].flatMap(([remoteId, { coordinates }]) =>
        attached.some((l) => l.remoteId === remoteId) ? [{ ...coordinates, remoteId }] : [],
      ),
      loopReaders: await selectLoopReaders(tx, attached, pins),
    };
  };
  if (!pins.size)
    return {
      owners,
      liveWitness,
      deferred,
      taskPin,
      witness,
      retentionIds,
      participatingMrs,
      structural,
      ...(await loopParticipants()),
    };
  const taskIds = candidates.filter((c) => c.remoteId && pins.has(c.remoteId)).map((c) => c.id);
  const taskQuery = tx
    .select()
    .from(tasks)
    .where(and(participating, inArray(tasks.id, taskIds)))
    .orderBy(...parentFirstTaskOrder);
  const taskRows = await (lockOwner
    ? withForgeTaskLock(
        { ids: taskIds, excludeClosed: participating !== undefined, exactTask: "taskId" in scope },
        () => taskQuery.for(TASK_ROW_LOCK, { noWait: true }),
      )
    : taskQuery);
  for (const task of taskRows) {
    const entry = task.remoteId ? pins.get(task.remoteId) : null;
    if (!entry || task.projectId !== entry.coordinates.projectId) continue;
    const { coordinates: pin, reader } = entry;
    const stateQuery = tx
      .select({ id: taskStates.taskId })
      .from(taskStates)
      .where(and(eq(taskStates.taskId, task.id), ne(taskStates.phase, "closed")));
    const [live] = await (lockOwner ? stateQuery.for("update", { noWait: true }) : stateQuery);
    if (!live) continue;
    const source = pinnedSource(pin);
    const logical = legacyGitlabHost(pin.provider, pin.repoUrl, source.host);
    const artifactQuery = tx
      .select({
        artifact: artifacts,
        adoptedHost: logical ? adoptedGitlabMrHostSql(sql`artifacts`) : sql<null>`null`,
      })
      .from(artifacts)
      .where(
        and(
          eq(artifacts.taskId, task.id),
          eq(artifacts.projectId, pin.projectId),
          inArray(artifacts.type, ["pr", "branch-pushed"]),
          sql`${artifactHeadShaSql(sql`artifacts`)}=${sha}`,
        ),
      )
      .orderBy(asc(artifacts.id));
    const artifactRows = await (lockOwner
      ? artifactQuery.for("update", { noWait: true })
      : artifactQuery);
    const evidence: Artifact[] = [];
    for (const { artifact, adoptedHost } of artifactRows) {
      if (authorizesPrArtifactRepository(artifact, source)) evidence.push(artifact);
      else if (
        logical &&
        adoptedHost === source.host &&
        authorizesPrArtifactRepository(artifact, { ...source, host: logical })
      )
        evidence.push({ ...artifact, adoptedFromHost: logical });
    }
    const hints = evidence.filter(
      (a) =>
        a.type === "pr" &&
        a.prNumber &&
        (!a.prUrl ||
          pullRequestBelongsToRepository(a.prUrl, effectiveGitRepoUrl(pin.repoUrl), pin.provider)),
    );
    // Number-only MR hints cannot contribute to reads, badges or exact readiness.
    const prs =
      pin.provider === "gitlab"
        ? hints.filter((a) => forgeWireIdSchema.safeParse(a.refData.providerId).success)
        : hints;
    // Retention-only peers never join dispatch, receipts or demand liveness.
    if (retention)
      for (const pr of prs) {
        retentionIds.push(pr.id);
        if (
          !outsideDemand(task.projectId) &&
          pr.prNumber &&
          typeof pr.refData.providerId === "string"
        )
          participatingMrs.push({ mr: pr.prNumber, requestId: pr.refData.providerId });
      }
    if (retain && hints.length) liveWitness = true;
    if (outsideDemand(task.projectId) && !task.codeTarget && !prs.length) continue;
    if (hints.length) liveWitness = true;
    const branchEvidence = evidence.filter((a) => a.type === "branch-pushed");
    const target = task.codeTarget;
    const matches = !target || sameForgeSource(source, frozenForgeSource(target.repository));
    // Rank before filtering by SHA: a later landing on this branch displaces push-only demand.
    const agentQuery = tx
      .select({ id: agents.id, branch: agents.branchName, current: branchAtHeadSql(sha) })
      .from(agents)
      .innerJoin(tasks, eq(tasks.id, agents.taskId))
      .where(and(eq(agents.taskId, task.id), eq(agents.wireName, "coordinator")));
    const [agent] = await (lockOwner
      ? agentQuery.for("share", { of: agents, noWait: true })
      : agentQuery);
    const [latest] = agent?.branch
      ? await tx
          .select()
          .from(gitPushRequests)
          .where(and(pinnedPush(task.id, pin, agent.branch)))
          .orderBy(desc(gitPushRequests.createdAt), desc(gitPushRequests.id))
          .limit(1)
      : [];
    const branch =
      matches && agent?.current && (!target || target.branch === agent.branch)
        ? agent.branch
        : null;
    const pushId =
      branch &&
      latest &&
      latest.coordinatorAgentId === agent?.id &&
      latest.headSha?.toLowerCase() === sha &&
      (latest.codeTargetEpoch === null || latest.codeTargetEpoch === task.codeTargetEpoch)
        ? latest.id
        : null;
    const branches =
      branch && (!latest || pushId)
        ? branchEvidence.filter((a) => a.refData.branch === branch && a.agentId === agent?.id)
        : [];
    const candidate = matches
      ? await attemptEvidence(tx, task, pin, sha, prs, hints, branchEvidence, lockOwner)
      : null;
    const attempt = candidate?.deferred ? null : candidate;
    if (candidate?.deferred) deferred.push(candidate.link);
    if (!prs.length && !branches.length && !pushId && !attempt) continue;
    liveWitness = true;
    const evidenceOwner = {
      linked: !!target,
      taskId: task.id,
      prs,
      branches,
      pushId,
      ...(pushId && branch ? { pushBranch: branch } : {}),
      attempt,
    };
    if ("taskId" in scope && task.remoteId)
      witness = { ...evidenceOwner, pin: { ...pin, remoteId: task.remoteId } };
    const designation = attempt?.designation;
    if (task.remoteId && designation && pin.provider === "gitlab") {
      if (target) {
        if (retention && !outsideDemand(task.projectId))
          participatingMrs.push({
            mr: designation.providerPullRequestNumber,
            requestId: designation.providerPullRequestId,
          });
        const displaced = await tx.execute(
          sql`select 1 where ${designationDisplaced(sql`${task.id}`, sql`${designation.id}`, sha)}`,
        );
        if (displaced.rows.length) {
          if (witness) witness.displaced = true;
          if ("provider" in scope) continue;
          if (reader) owners.push({ ...evidenceOwner, pin: reader, displaced: true });
          continue;
        }
      }
      structural.push({ ...evidenceOwner, pin: { ...pin, remoteId: task.remoteId } });
    }
    if (outsideDemand(task.projectId)) continue;
    if (reader) owners.push({ ...evidenceOwner, pin: reader });
    else if (attempt) deferred.push(attempt.link);
  }
  return {
    owners,
    liveWitness,
    deferred,
    taskPin,
    witness,
    retentionIds,
    participatingMrs,
    structural,
    ...(await loopParticipants()),
  };
}

export async function lockedCiEvidence(
  tx: Tx,
  taskId: string,
  headSha: string,
  publication?: true,
  mode: "reader" | "check" | "status" = "reader",
) {
  const [project] = await tx
    .select({ accountId: projects.accountId, project: projects.id })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId));
  if (!project || !/^[a-f0-9]{40}$/i.test(headSha)) return null;
  if (mode !== "status") {
    await lockProjectCoverage(tx, project.accountId, [project.project]);
    if (restarting()) await lockLiveProjects(tx, project.accountId, [project.project]);
  }
  const {
    owners: [owner],
    witness,
  } = await lockedCiOwners(
    tx,
    { ...project, taskId, headSha: headSha.toLowerCase(), publication },
    mode,
  );
  return { owner, witness, accountId: project.accountId };
}

export async function lockedCiTask(
  tx: Tx,
  taskId: string,
  headSha: string,
  publication?: true,
  mode?: "reader" | "check" | "status",
) {
  return (await lockedCiEvidence(tx, taskId, headSha, publication, mode))?.owner ?? null;
}

export async function reopenEvidence(tx: Tx, taskId: string) {
  return (
    await tx.execute<{ sha: string }>(sql`
  select lower(a.ref_data->>'headSha') sha from artifacts a where a.task_id=${taskId} and a.type='pr'
  union select i.snapshot_head_sha from task_results r join result_items i on i.attempt_id=r.current_attempt_id
    where r.task_id=${taskId} and r.state='open' and i.role='primary'
  union select coalesce(latest.sha, fallback.sha) from tasks t
    join agents ag on ag.task_id=t.id and ag.wire_name='coordinator'
    join project_git_remotes r on r.id=t.remote_id
    left join lateral (select lower(p.head_sha) sha from git_push_requests p
      where p.task_id=t.id and p.branch=ag.branch_name and ${pushOnPin}
      order by p.created_at desc,p.id desc limit 1) latest on true
    left join lateral (select lower(a.ref_data->>'sha') sha from artifacts a
      where latest.sha is null and a.task_id=t.id and a.agent_id=ag.id and ${artifactOnPin}
        and a.type='branch-pushed' and a.ref_data->>'branch'=ag.branch_name
      order by a.seq desc nulls last,a.created_at desc,a.id desc limit 1) fallback on true
    where t.id=${taskId}
      -- The projected cycle already owns the follow-up branch before the
      -- spawn updates the agent. Only a continuing branch retains push evidence.
      and not exists (select from task_states s
        join task_followup_cycle_owners f on f.task_id=s.task_id and f.cycle=s.cycle
        where s.task_id=t.id and f.agent_id=ag.id and f.branch_name is distinct from ag.branch_name)
  order by sha`)
  ).rows.filter((r) => r.sha);
}
