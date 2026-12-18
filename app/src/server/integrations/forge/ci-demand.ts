import {
  devWitnesses,
  preserveSiblings,
  episodes,
  proofOwners,
  currentProof,
  coveredScalarClock,
  type CiHint,
} from "./ci-gitlab";
import { CI_KEY } from "./machine-inbox";
import { lockForgeIdentity, machineTransaction } from "@/server/git/forge-recovery";
import { lockPinnedCiProjection } from "./ci-handoff";
import { taskRepositoryExecutionEnabled } from "@/server/git/task-repository";
import type { AppDb } from "@/server/db/client";
import {
  ciReaderAuthority,
  pinnedSource,
  lockedCiTask,
  lockedCiEvidence,
  reopenEvidence,
  type StructuralCiOwner,
} from "./ci-pinned-owners";
import { forgeDueObservationSql } from "@/server/git/forge-due-sql";
import { gateForgeDueDemand } from "@/server/git/forge-retry";
import { isRepositoryRuntimeWaitable } from "@/server/runtime/repository-reach";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import {
  artifacts,
  forgeCiHeadStates,
  gitPushRequests,
  integrationInbox,
  projects,
  resultAttemptPublications,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import { freezeForgeProjectConnection } from "./authority";
import { projectRepoSelection } from "@/server/engine/repo";
import { forgeCiPayloadSchema, type ForgeFrozenAuthority } from "./contracts";
import { filterLiveCiAttempts, submittedHeadAttempts } from "./ci-attempt-liveness";
import {
  ciOutcomeOccurrenceSql,
  ciOutcomeOccurrenceId,
  pinnedEpisodeStart,
} from "./ci-outcome-occurrence";
import { artifactHeadShaSql } from "@/server/scheduler/due-owner-liveness";
import { wakeDueWorkColumns } from "@/server/scheduler/due-work-poke";
import {
  frozenForgeSource,
  sameForgeSource,
  type ForgeSource,
} from "@/server/git/source-authority";

export const CI_PENDING_ATTEMPTS_MAX = 128;
export interface ForgeCiObservation {
  accountId: string;
  provider: "github" | "gitlab";
  host: string;
  forgeRepoId: string;
  sha: string;
  prNumber?: number;
}
export interface ForgeCiDemand {
  readerless?: boolean;
  authority: ForgeFrozenAuthority;
  sha: string;
  projectIds: string[];
  prNumber?: number;
  requestId?: string;
  signedRequestId?: string;
  signedFact?: { ciHint?: CiHint };
  pipelineSha?: string;
  pendingAttempt?: { attemptId: string; taskId: string; projectId: string };
  observation?: boolean;
  terminal?: boolean;
  terminalPipelineId?: string;
  /** A signed MR pipeline source or a frozen exact provider binding, not merely an IID. */
  terminalMrPipeline?: boolean;
  /** Pipeline-level terminal hook: the read is due now instead of after the debounce. */
  settled?: boolean;
  branch?: string;
}

/** Trailing-edge demand keeps live leases and retry floors; a gave-up episode starts fresh. */
export function trailingEdgeCiDemandSql(delay = sql`interval '30 seconds'`) {
  return sql`greatest(clock_timestamp() + ${delay},
    CASE WHEN ${forgeCiHeadStates.retryGaveUpAt} IS NULL THEN ${forgeCiHeadStates.retryNotBefore} END)`;
}

type CiHeadIdentity = Pick<
  typeof forgeCiHeadStates.$inferSelect,
  "accountId" | "provider" | "host" | "forgeRepoId" | "headSha"
>;

/** Demand and expiry serialize on the identity even when there is no head row. */
export async function lockCiHeadIdentity(
  tx: Tx,
  identity: CiHeadIdentity,
  nonWaiting?: boolean,
): Promise<void> {
  const key = JSON.stringify([
    "forge-ci-head",
    identity.accountId,
    identity.provider,
    identity.host,
    identity.forgeRepoId,
    identity.headSha.toLowerCase(),
  ]);
  await lockForgeIdentity(tx, key, nonWaiting);
}

/** Caller holds its source/project/task fences before the aggregate row. No provider I/O. */
export async function mergeCiHeadDemand(
  tx: Tx,
  input: ForgeCiDemand,
  lane: "scalar" | "pinned" = "scalar",
  replay = false,
): Promise<void> {
  if (!/^[a-f0-9]{40}$/i.test(input.sha) || !input.projectIds.length) return;
  const sha = input.sha.toLowerCase();
  const incoming = input.pendingAttempt;
  if (incoming && !(await filterLiveCiAttempts(tx, [incoming], sha)).length) return;
  const authority = input.authority;
  await lockCiHeadIdentity(tx, {
    accountId: authority.accountId,
    provider: authority.provider,
    host: authority.repository.host,
    forgeRepoId: authority.repository.id,
    headSha: input.sha,
  });
  const identity = and(
    eq(forgeCiHeadStates.accountId, authority.accountId),
    eq(forgeCiHeadStates.provider, authority.provider),
    eq(forgeCiHeadStates.host, authority.repository.host),
    eq(forgeCiHeadStates.forgeRepoId, authority.repository.id),
    eq(forgeCiHeadStates.headSha, sha),
  );
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Repository/head demand spans task owners; the calling producer owns its task publication.
  const inserted = await tx
    .insert(forgeCiHeadStates)
    .values({
      accountId: authority.accountId,
      provider: authority.provider,
      host: authority.repository.host,
      forgeRepoId: authority.repository.id,
      headSha: sha,
      authority,
      candidateAuthorities: input.readerless ? [] : [authority],
      projectIds: [...new Set(input.projectIds)].sort(),
      dueAt: input.readerless ? null : sql`clock_timestamp() + interval '30 seconds'`,
    })
    .onConflictDoNothing()
    .returning();
  const [current] = await tx.select().from(forgeCiHeadStates).where(identity).for("update");
  if (!current) throw new Error("CI aggregate demand missing");
  const pending = await filterLiveCiAttempts(tx, current.pendingAttempts, sha);
  // A parked or pending owner keeps its key until pinned re-admission.
  const linked =
    lane === "pinned" &&
    (
      await tx.execute(
        sql`select 1 from external_failure_blocked_work where work_kind='forge_ci_head_states' and work_id=${current.id} limit 1`,
      )
    ).rows.length > 0;
  const replayEmpty =
    replay && incoming && current.provider === "gitlab" && input.requestId
      ? (await proofOwners(tx, current)).some(
          (o) =>
            o.taskId === incoming.taskId &&
            o.mr === input.prNumber &&
            o.requestId === input.requestId &&
            currentProof(current, o.proof) === "empty",
        )
      : current.coveredDemandRevision === current.demandRevision &&
        current.inventoryStatus === "empty";
  const witness = current.prWitnesses.find((w) => w.prNumber === input.prNumber);
  if (
    replay &&
    !inserted.length &&
    lane === "pinned" &&
    input.projectIds.every((id) => current.projectIds.includes(id)) &&
    (!input.prNumber || witness) &&
    (!incoming ||
      // Verified empty has no outcome receipt. A restart must not replace
      // its covered dwell with a new trailing-edge demand on every sweep.
      replayEmpty ||
      pending.some(
        (a) =>
          a.attemptId === incoming.attemptId &&
          a.taskId === incoming.taskId &&
          a.projectId === incoming.projectId,
      ) ||
      (await hasSettledAttempt(tx, current, incoming, lane)))
  )
    return;
  if (
    incoming &&
    !pending.some((attempt) => attempt.attemptId === incoming.attemptId) &&
    !(await hasSettledAttempt(tx, current, incoming, lane))
  ) {
    // Never evict an undecided submitted attempt: refusal rolls back the submitting transaction.
    if (pending.length >= CI_PENDING_ATTEMPTS_MAX)
      throw new Error("Too many pending CI result attempts");
    pending.push(incoming);
  }
  const settledDemand = current.settledDemand || Boolean(input.settled);
  // No run can read a parked head while its account has nothing placeable: the demand is
  // merged and the placeability wake sweep re-arms the head.
  const keepParked =
    current.runtimeUnplaceableSince !== null &&
    (lane === "pinned" || !(await isRepositoryRuntimeWaitable(tx, authority.accountId)));
  const witnesses = current.prWitnesses.filter((witness) => witness.prNumber !== input.prNumber);
  if (input.prNumber)
    witnesses.push(
      (lane === "pinned" || replay) && witness
        ? witness
        : { prNumber: input.prNumber, pipelineSha: input.pipelineSha ?? null },
    );
  if (
    lane === "pinned" &&
    authority.provider === "gitlab" &&
    input.signedRequestId &&
    input.prNumber
  ) {
    await preserveSiblings(tx, current, input.prNumber, input.signedRequestId);
  }
  const staged =
    lane === "pinned" && current.provider === "gitlab" && input.terminal && input.signedFact;
  if (staged) {
    const hint = {
      head: current.id,
      mr: input.prNumber,
      requestId: input.signedRequestId,
      mrPipeline: input.terminalMrPipeline,
    };
    if (staged.ciHint && JSON.stringify(staged.ciHint) !== JSON.stringify(hint))
      throw Error("Ambiguous signed CI hint");
    staged.ciHint = hint;
  }
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Repository/head demand spans task owners; the calling producer owns its task publication.
  const [armed] = await tx
    .update(forgeCiHeadStates)
    .set({
      authority: linked || input.readerless ? current.authority : authority,
      candidateAuthorities: input.readerless
        ? current.candidateAuthorities
        : [
            ...current.candidateAuthorities.filter(
              (candidate) => JSON.stringify(candidate.config) !== JSON.stringify(authority.config),
            ),
            authority,
          ].slice(-128),
      projectIds:
        lane === "scalar"
          ? [...new Set([...current.projectIds, ...input.projectIds])].sort()
          : [...new Set([...input.projectIds, ...current.projectIds])],
      prWitnesses: devWitnesses(witnesses).slice(-128),
      pendingAttempts: pending,
      // Two distinct authenticated branches suffice to retain a conflicting-head witness.
      observedBranches: [
        ...new Set([...current.observedBranches, ...(input.branch ? [input.branch] : [])]),
      ]
        .sort()
        .slice(0, 2),
      // Retire a covered scalar clock before advancing demand.
      ...(lane === "pinned" &&
      current.provider === "gitlab" &&
      (current.pendingFingerprint === "missing_commit" || coveredScalarClock(current))
        ? { pendingFingerprint: null, pendingSince: null }
        : {}),
      demandRevision: current.demandRevision + 1,
      // New demand or authority is re-checked app-side before it may hold a runtime.
      eligibleCheckedAt: null,
      observationRevision: current.observationRevision + (input.observation ? 1 : 0),
      terminalDemand: current.terminalDemand || Boolean(input.terminal && !staged),
      // Settled demand survives a superseded in-flight read, so later hooks cannot debounce it.
      settledDemand,
      // Otherwise producer demand sets the deadline and ends the head's placeability wake eligibility.
      ...(keepParked || linked || input.readerless
        ? {}
        : {
            runtimeUnplaceableSince: null,
            dueAt: settledDemand
              ? trailingEdgeCiDemandSql(sql`interval '0 seconds'`)
              : trailingEdgeCiDemandSql(),
          }),
      updatedAt: dbNow(),
      ...(current.retryGaveUpAt && !linked && !input.readerless
        ? {
            retryAttempts: 0,
            retryNotBefore: null,
            retryLastError: null,
            retryFirstFailedAt: null,
            retryGaveUpAt: null,
          }
        : {}),
    })
    .where(eq(forgeCiHeadStates.id, current.id))
    .returning({
      observed: forgeDueObservationSql("forge_ci_head_states", forgeCiHeadStates.id, true),
    });
  // Pinned preflight gates only operations required by the live, locked union.
  if (lane === "scalar" && armed?.observed)
    await gateForgeDueDemand(tx, "forge_ci_head_states", current.id, undefined, true);
  if (lane === "scalar" && armed && !keepParked) wakeDueWorkColumns([forgeCiHeadStates.dueAt]);
}

async function hasSettledAttempt(
  tx: Tx,
  current: typeof forgeCiHeadStates.$inferSelect,
  incoming: NonNullable<ForgeCiDemand["pendingAttempt"]>,
  lane: "scalar" | "pinned",
): Promise<boolean> {
  if (current.generation === 0) return false;
  const scoped = lane === "pinned" && current.provider === "gitlab";
  const exact = scoped ? await episodes(tx, current) : [];
  const start =
    lane === "pinned" && !scoped ? await pinnedEpisodeStart(tx, current) : current.generation;
  const rows = await tx
    .select({ payload: integrationInbox.payload, occurrenceId: integrationInbox.occurrenceId })
    .from(integrationInbox)
    .where(
      and(
        eq(integrationInbox.accountId, current.accountId),
        eq(integrationInbox.provider, current.provider),
        scoped ? eq(integrationInbox.connectionKey, CI_KEY) : undefined,
        // A pinned catch-up generation lists only the newly served attempts.
        lane === "pinned"
          ? sql`${integrationInbox.payload} @> ${JSON.stringify({
              kind: "ci",
              settlement: {
                headStateId: current.id,
                attempts: [{ taskId: incoming.taskId, attemptId: incoming.attemptId }],
              },
            })}::jsonb`
          : ciOutcomeOccurrenceSql(current, current.generation),
      ),
    );
  return rows.some(({ payload, occurrenceId }) => {
    const result = forgeCiPayloadSchema.safeParse(payload);
    const mark = result.data?.settlement;
    if (scoped && mark)
      return (
        mark.headStateId === current.id &&
        mark.generation <= current.generation &&
        exact.some(
          (w) =>
            w.fingerprint &&
            w.start <= mark.generation &&
            w.generation >= mark.generation &&
            occurrenceId === ciOutcomeOccurrenceId(current, mark.generation) + ":mr:" + w.mr,
        )
      );
    if (
      lane === "pinned" &&
      (!mark ||
        mark.generation < start ||
        mark.generation > current.generation ||
        occurrenceId !== ciOutcomeOccurrenceId(current, mark.generation))
    )
      return false;
    return (
      result.success &&
      Boolean(
        result.data.settlement?.attempts.some(
          ({ taskId, attemptId }) => taskId === incoming.taskId && attemptId === incoming.attemptId,
        ),
      )
    );
  });
}

function reviewSource(authority: ForgeFrozenAuthority) {
  return {
    provider: authority.provider,
    host: authority.repository.host,
    forgeRepoId: authority.repository.id,
    repoUrl: authority.repository.url,
  };
}

/** Recovery producers can share the aggregate without depending on ingress connection selection. */
export async function onCiObserved(tx: Tx, observation: ForgeCiObservation): Promise<void> {
  const rows = await tx
    .select(projectRepoSelection())
    .from(projects)
    .where(
      and(
        eq(projects.accountId, observation.accountId),
        eq(projects.gitProvider, observation.provider),
      ),
    );
  const candidates = [];
  for (const project of rows) {
    if (!project.repoUrl || new URL(project.repoUrl).host !== observation.host) continue;
    const authority = await freezeForgeProjectConnection(tx, project);
    if (authority?.repository.id === observation.forgeRepoId)
      candidates.push({ project, authority });
  }
  for (const { authority } of candidates) {
    await mergeCiHeadDemand(tx, {
      authority,
      sha: observation.sha,
      projectIds: candidates.map(({ project }) => project.id),
      prNumber: observation.prNumber,
      observation: true,
    });
  }
}

/** A result can be submitted again on the same head; this demand is attempt-scoped. */
export async function demandResultCi(
  tx: Tx,
  input: { projectId: string; taskId: string; attemptId: string; sha: string; prNumber?: number },
) {
  const [project] = await tx
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, input.projectId));
  if (!project) return;
  const authority = await freezeForgeProjectConnection(tx, project);
  if (!authority) return;
  const sha = input.sha.toLowerCase();
  const source = reviewSource(authority);
  const { authorizesPrArtifactRepository } = await import("@/server/engine/pr-artifact-repository");
  const evidence = (
    await tx
      .select()
      .from(artifacts)
      .where(
        and(
          eq(artifacts.taskId, input.taskId),
          inArray(artifacts.type, ["pr", "branch-pushed"]),
          sql`${artifactHeadShaSql(sql`artifacts`)} = ${sha}`,
        ),
      )
  ).filter((artifact) => authorizesPrArtifactRepository(artifact, source));
  if (!evidence.length) {
    const pushes = await tx
      .select({
        repoUrl: gitPushRequests.repoUrl,
        provider: gitPushRequests.gitProvider,
        forgeRepoId: gitPushRequests.forgeRepoId,
      })
      .from(gitPushRequests)
      .where(
        and(
          eq(gitPushRequests.taskId, input.taskId),
          eq(gitPushRequests.projectId, input.projectId),
          eq(gitPushRequests.state, "succeeded"),
          sql`lower(${gitPushRequests.headSha}) = ${sha}`,
        ),
      );
    if (!pushes.some((push) => sameForgeSource(source, frozenForgeSource(push)))) return;
  }
  await mergeCiHeadDemand(tx, {
    authority,
    sha,
    projectIds: [project.id],
    prNumber:
      evidence.find((artifact) => artifact.type === "pr" && artifact.prNumber === input.prNumber)
        ?.prNumber ?? undefined,
    pendingAttempt: {
      attemptId: input.attemptId,
      taskId: input.taskId,
      projectId: input.projectId,
    },
  });
}

/** The common branch-push writer holds the project and task fences and proved this SHA. */
export async function demandPushedResultCi(
  tx: Tx,
  project: Parameters<typeof freezeForgeProjectConnection>[1],
  taskId: string,
  sha: string,
  source: ForgeSource,
): Promise<void> {
  const attempts = await submittedHeadAttempts(tx, sha, [project.id], taskId);
  if (!attempts.length) return;
  const authority = await freezeForgeProjectConnection(tx, project);
  if (!authority || !sameForgeSource(source, reviewSource(authority))) return;
  for (const pendingAttempt of attempts)
    await mergeCiHeadDemand(tx, { authority, sha, projectIds: [project.id], pendingAttempt });
}

/** Artifact-only authority permits externally advanced heads without a task-owned push. */
export async function demandArtifactCi(tx: Tx, artifactId: string): Promise<boolean> {
  const [row] = await tx
    .select({ artifact: artifacts, project: projectRepoSelection(), remoteId: tasks.remoteId })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(eq(artifacts.id, artifactId), eq(artifacts.type, "pr"), ne(taskStates.phase, "closed")),
    );
  if (row?.remoteId || !row?.artifact.prNumber || typeof row.artifact.refData.headSha !== "string")
    return false;
  if (!/^[a-f0-9]{40}$/i.test(row.artifact.refData.headSha)) return false;
  const authority = await freezeForgeProjectConnection(tx, row.project);
  if (!authority) return false;
  const { authorizesPrArtifactRepository } = await import("@/server/engine/pr-artifact-repository");
  if (
    !authorizesPrArtifactRepository(row.artifact, {
      provider: authority.provider,
      host: authority.repository.host,
      forgeRepoId: authority.repository.id,
      repoUrl: authority.repository.url,
    })
  )
    return false;
  await mergeCiHeadDemand(tx, {
    authority,
    sha: row.artifact.refData.headSha,
    projectIds: [row.project.id],
    prNumber: row.artifact.prNumber,
    observation: true,
  });
  return true;
}

/** Reopen refreshes existing heads as well as heads absent from the aggregate. */
export async function demandTaskArtifactCi(tx: Tx, taskId: string): Promise<void> {
  if (
    taskRepositoryExecutionEnabled() &&
    (await tx.select({ remote: tasks.remoteId }).from(tasks).where(eq(tasks.id, taskId)))[0]?.remote
  )
    return;
  const rows = await tx
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "pr")))
    .orderBy(asc(artifacts.id))
    .for("update");
  for (const row of rows) await demandArtifactCi(tx, row.id);
}

/** @public Isolated pinned lane only. Call before acquiring task locks. */
export async function demandPinnedCi(
  tx: Tx,
  input: { taskId: string; sha: string; attemptId?: string; artifactId?: string },
  replay = false,
) {
  const owner = await lockedCiTask(tx, input.taskId, input.sha, replay ? true : undefined);
  return !!owner && writeDemand(tx, input, owner, ciReaderAuthority(owner.pin), replay);
}
interface Evidence {
  taskId: string;
  sha: string;
  artifactId?: string;
  attemptId?: string;
  pushId?: string;
}
type Hint = (lane: "ci" | "delivery", id: string) => void;

async function writeDemand(
  tx: Tx,
  input: Evidence,
  owner: StructuralCiOwner,
  authority: ForgeFrozenAuthority,
  replay: boolean,
  producer?: { readerless: boolean; hint?: Hint },
) {
  if (owner.displaced || (owner.linked && !owner.attempt?.designation)) return false;
  if (input.pushId && input.pushId !== owner.pushId) return false;
  const artifact = [...owner.prs, ...owner.branches].find((a) => a.id === input.artifactId);
  if (input.artifactId !== undefined && !artifact) return false;
  if (input.attemptId !== undefined && owner.attempt?.link.attemptId !== input.attemptId)
    return false;
  if (!input.artifactId && !input.attemptId && !owner.pushId && !producer) return false;
  let attempt = owner.attempt;
  if (replay && attempt) {
    const { exactDesignationCurrent } = await import("@/server/engine/results/publication");
    if (!attempt.designation || !(await exactDesignationCurrent(tx, attempt.designation))) {
      if (input.attemptId) return false;
      attempt = null;
    }
  }
  if (producer) {
    const { requestsFor } = await import("./request-fence");
    const { armOwnedRequest } = await import("./request-work");
    const [task] = await tx
      .select({ base: tasks.baseBranch })
      .from(tasks)
      .where(eq(tasks.id, input.taskId));
    for (const request of requestsFor(owner, input.sha, task?.base ?? null)) {
      if (input.artifactId && request.artifactId !== input.artifactId) continue;
      const id = await armOwnedRequest(tx, request, authority, false, producer.readerless);
      if (id) producer.hint?.("delivery", id);
      else if (request.designationId && input.attemptId)
        throw Error("Missing live publication request");
    }
  } else if (owner.linked && owner.pin.provider === "gitlab" && attempt?.designation) {
    const { requestsFor } = await import("./request-fence");
    const { armRequest } = await import("./request-work");
    const designation = attempt.designation;
    const req = requestsFor(owner, input.sha, designation.baseBranch).find(
      (q) => q.designationId === designation.id,
    );
    if (!req || !(await armRequest(tx, req))) return false;
  }
  const publish = await lockPinnedCiProjection(tx, [
    { ...pinnedSource(owner.pin), accountId: authority.accountId, headSha: input.sha },
  ]);
  await mergeCiHeadDemand(
    tx,
    {
      authority,
      readerless: producer?.readerless,
      sha: input.sha,
      projectIds: [owner.pin.projectId],
      prNumber: artifact?.prNumber ?? attempt?.designation?.providerPullRequestNumber ?? undefined,
      requestId:
        typeof artifact?.refData.providerId === "string"
          ? artifact.refData.providerId
          : (attempt?.designation?.providerPullRequestId ?? undefined),
      observation: !!artifact,
      pendingAttempt: attempt?.link,
    },
    "pinned",
    replay,
  );
  await publish();
  if (producer?.hint) {
    const [head] = await tx
      .select({ id: forgeCiHeadStates.id })
      .from(forgeCiHeadStates)
      .where(
        and(
          eq(forgeCiHeadStates.accountId, authority.accountId),
          eq(forgeCiHeadStates.provider, authority.provider),
          eq(forgeCiHeadStates.host, authority.repository.host),
          eq(forgeCiHeadStates.forgeRepoId, authority.repository.id),
          eq(forgeCiHeadStates.headSha, input.sha),
        ),
      );
    if (!head) throw Error("Missing pinned demand");
    producer.hint("ci", head.id);
  }
  return true;
}

/** False denotes inapplicable evidence, never a failed durable write. */
export async function admitEvidence(tx: Tx, e: Evidence, hint?: Hint) {
  if (!taskRepositoryExecutionEnabled()) return false;
  const sha = e.sha.toLowerCase();
  const locked = await lockedCiEvidence(tx, e.taskId, sha);
  const owner = locked?.witness;
  if (!locked || !owner) return false;
  const { pin } = owner;
  const url = new URL(pin.repoUrl);
  // Accounting only: neither this key nor a saved authority authorizes dispatch.
  const authority: ForgeFrozenAuthority = locked.owner
    ? ciReaderAuthority(locked.owner.pin)
    : {
        provider: pin.provider,
        accountId: locked.accountId,
        repository: {
          id: pin.forgeRepoId,
          url: pin.repoUrl,
          host: url.host,
          fullPath: url.pathname.slice(1).replace(/\.git$/, ""),
        },
        config: { via: "pat", projectId: pin.projectId },
        secretId: null,
        secretUpdatedAt: null,
        lifecycleRevision: null,
        accessRevision: null,
      };
  return writeDemand(tx, { ...e, sha }, owner, authority, false, {
    readerless: !locked.owner,
    hint,
  });
}

export async function reopenPinnedCi(tx: Tx, taskId: string) {
  if (!taskRepositoryExecutionEnabled()) return;
  for (const { sha } of await reopenEvidence(tx, taskId)) await admitEvidence(tx, { taskId, sha });
  await retirePinnedRequests(tx, taskId);
}

export async function retirePinnedRequests(tx: Tx, taskId: string) {
  if (!taskRepositoryExecutionEnabled()) return;
  const { retireSupersededRequests } = await import("./request-work");
  await retireSupersededRequests(tx, taskId);
}

/** Isolated producer composition only. Restart from committed evidence, not publication leases.
 * The caller must stop scalar writers, claims, wakes and deliveries for this database. */
export async function ownerEvidence(db: AppDb | Tx, taskId: string) {
  const pushes = await db
    .selectDistinct({ sha: gitPushRequests.headSha })
    .from(gitPushRequests)
    .where(and(eq(gitPushRequests.taskId, taskId), eq(gitPushRequests.state, "succeeded")));
  const witnessed = await db
    .select({ artifactId: artifacts.id, sha: artifactHeadShaSql(sql`artifacts`) })
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), inArray(artifacts.type, ["pr", "branch-pushed"])))
    .orderBy(asc(artifacts.id));
  const attempts = await db
    .select({
      attemptId: resultAttemptPublications.attemptId,
      sha: resultAttemptPublications.submittedHeadSha,
    })
    .from(resultAttemptPublications)
    .where(eq(resultAttemptPublications.taskId, taskId));
  return [...witnessed, ...attempts, ...pushes];
}
export async function reconcilePinnedCiDemand(db: AppDb, taskId: string) {
  if (!taskRepositoryExecutionEnabled()) return;
  for (const witness of await ownerEvidence(db, taskId)) {
    const sha = witness.sha;
    if (typeof sha !== "string") continue;
    await machineTransaction(db, (tx) => demandPinnedCi(tx, { ...witness, sha, taskId }, true));
  }
}
