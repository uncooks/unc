import { PINNED_PR_PREFIX, legacyGitlabHost } from "./pinned-pr-key";
import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import type { AppDb } from "@/server/db/client";
import type { PullRequestOperationEvidence } from "@/server/db/json-types";
import {
  artifacts,
  forgeSelfOperations,
  projects,
  resultAttemptPublications,
  taskEffects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import type { PullRequestStatus } from "@/server/git/schemas";
import { createGitProviderForProject } from "@/server/git/provider";
import { canonicalRepoUrl, pullRequestBelongsToRepository } from "@/server/git/repo-url";
import { frozenForgeSource, sameForgeSource } from "@/server/git/source-authority";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { effectExternalFailure, withExternalEffect } from "@/server/task-state/effects/external";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";
import { authorizesPrArtifactRepository } from "../pr-artifact-repository";
import {
  fencePublicationFence,
  preparePublicationFence,
  publicationConnectionChangedReason,
} from "./publication-fence";
import {
  lockPrTask,
  isPrMutationKnownUnsent,
  prRequestIdentity,
  taskRepositoryPullRequest,
  type PrOperation,
} from "./pr-operation-ledger";

type CleanupPayload = z.infer<typeof EFFECT_INTENT_SPECS.pr_close.payloadSchema>;
type Repository = CleanupPayload["repository"];
type Closure = CleanupPayload["closure"];
type LockedTask = NonNullable<Awaited<ReturnType<typeof lockPrTask>>>;
type Request = Extract<CleanupPayload["request"], { kind: "known" }>;

function closureOf(locked: LockedTask): Closure | null {
  if (locked.state.phase !== "closed") return null;
  if (locked.state.outcome === "abandoned") {
    return { kind: "abandoned", stamp: locked.state.phaseChangedAt.toISOString() };
  }
  return locked.state.outcome === "error" && locked.task.errorArchivedAt
    ? { kind: "error_archived", stamp: locked.task.errorArchivedAt.toISOString() }
    : null;
}

function closureMatches(locked: LockedTask, cycle: number, closure: Closure): boolean {
  const live = closureOf(locked);
  return (
    locked.state.cycle === cycle && live?.kind === closure.kind && live.stamp === closure.stamp
  );
}

function operationRepository(row: PrOperation): Repository | null {
  return row.prEvidence
    ? {
        provider: row.provider,
        host: row.host,
        forgeRepoId: row.repoId,
        repoUrl: row.prEvidence.repoUrl,
      }
    : null;
}

async function repositoryForTask(
  tx: Tx,
  task: typeof tasks.$inferSelect,
): Promise<Repository | null> {
  const [project] = await tx.select().from(projects).where(eq(projects.id, task.projectId));
  if (!project?.repoUrl || !project.gitProvider || !project.forgeRepoId) return null;
  const source = frozenForgeSource({
    provider: project.gitProvider,
    repoUrl: project.repoUrl,
    forgeRepoId: project.forgeRepoId,
  });
  return source ? { ...source, repoUrl: project.repoUrl } : null;
}

async function armOne(
  tx: Tx,
  taskId: string,
  cycle: number,
  payload: CleanupPayload,
  late = false,
): Promise<void> {
  const target = `${payload.request.kind}:${payload.request.id}`;
  const hash = hashTaskStatePayload({ closure: payload.closure, cycle, target });
  const origin = stableTaskEffectOriginKey("pr_close", hash);
  const existing = await tx
    .select({ state: taskEffects.state })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "pr_close"),
        eq(taskEffects.originKey, origin),
        eq(taskEffects.target, target),
      ),
    );
  if (existing.length && !(late && existing[0]?.state === "dead")) return;
  await armOriginKeyEffects(
    tx,
    {
      taskId,
      originCycle: cycle,
      originKey: existing.length ? stableTaskEffectOriginKey("pr_close_late", hash) : origin,
    },
    preallocateEffectIntents([{ kind: "pr_close", target, payload }]),
  );
}

export async function armLatePrCleanup(
  tx: Tx,
  locked: LockedTask,
  row: PrOperation,
): Promise<void> {
  if (row.ownerKey?.startsWith(PINNED_PR_PREFIX)) return;
  const closure = closureOf(locked);
  const repository = operationRepository(row);
  if (
    !closure ||
    !repository ||
    locked.task.codeTarget ||
    !row.prEvidence ||
    row.prEvidence.cycle !== locked.state.cycle ||
    row.prEvidence.knownUnsent ||
    row.prEvidence.projectId !== locked.task.projectId
  )
    return;
  const request = knownRequest(row);
  if (
    request &&
    (await stagedOperations(tx, locked.task.id)).some((staged) =>
      stagedCleanupTarget(staged, repository, request),
    )
  )
    return;
  await armOne(
    tx,
    locked.task.id,
    locked.state.cycle,
    {
      closure,
      repository,
      request: { kind: "operation", id: row.id },
    },
    true,
  );
}

/** The terminal owner transaction arms durable cleanup, without any provider IO. */
export async function armPrCleanup(tx: Tx, taskId: string): Promise<void> {
  // Lifecycle and archive producers already hold this prefix.
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId));
  const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId));
  if (!task || !state || task.codeTarget) return;
  const closure = closureOf({ task, state });
  if (!closure) return;
  const operations = await tx
    .select()
    .from(forgeSelfOperations)
    .where(
      and(
        eq(forgeSelfOperations.taskId, taskId),
        inArray(forgeSelfOperations.kind, ["pr_open", "pr_adopt"]),
        isNotNull(forgeSelfOperations.prEvidence),
      ),
    );
  const seen = new Set<string>();
  for (const row of operations) {
    if (row.ownerKey?.startsWith(PINNED_PR_PREFIX)) continue;
    const repository = operationRepository(row);
    const evidence = row.prEvidence;
    if (
      !repository ||
      !evidence ||
      evidence.knownUnsent ||
      evidence.projectId !== task.projectId ||
      (!evidence.request && evidence.cycle !== state.cycle)
    )
      continue;
    const id = evidence.request?.id;
    const request = knownRequest(row);
    if (request && operations.some((staged) => stagedCleanupTarget(staged, repository, request)))
      continue;
    if (id && seen.has(`${row.provider}:${row.host}:${row.repoId}:${id}`)) continue;
    if (id) seen.add(`${row.provider}:${row.host}:${row.repoId}:${id}`);
    await armOne(tx, taskId, state.cycle, {
      closure,
      repository,
      request: { kind: "operation", id: row.id },
    });
  }
  const repository = await repositoryForTask(tx, task);
  if (!repository) return;
  const armKnown = async (request: Request) => {
    if (operations.some((row) => stagedCleanupTarget(row, repository, request))) return;
    const key = `${repository.provider}:${repository.host}:${repository.forgeRepoId}:${request.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    await armOne(tx, taskId, state.cycle, { closure, repository, request });
  };
  const prArtifacts = await tx
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "pr")));
  for (const row of prArtifacts) {
    const { providerId, headBranch } = row.refData;
    if (
      !row.prNumber ||
      typeof providerId !== "string" ||
      typeof headBranch !== "string" ||
      !authorizesPrArtifactRepository(row, repository)
    )
      continue;
    await armKnown({ kind: "known", id: providerId, number: row.prNumber, headBranch });
  }
  const publications = await tx
    .select()
    .from(resultAttemptPublications)
    .where(
      and(
        eq(resultAttemptPublications.taskId, taskId),
        eq(resultAttemptPublications.projectId, task.projectId),
        eq(resultAttemptPublications.provider, repository.provider),
      ),
    );
  for (const row of publications) {
    if (
      !pullRequestBelongsToRepository(
        row.providerPullRequestUrl,
        repository.repoUrl,
        repository.provider,
      )
    )
      continue;
    await armKnown({
      kind: "known",
      id: row.providerPullRequestId,
      number: row.providerPullRequestNumber,
      headBranch: row.headBranch,
      baseBranch: row.baseBranch,
    });
  }
}

async function sharedOwner(
  tx: Tx,
  taskId: string,
  repository: Repository,
  status: PullRequestStatus,
): Promise<boolean> {
  const active = and(ne(tasks.id, taskId), ne(taskStates.phase, "closed"));
  const codeTargets = await tx
    .select({ codeTarget: tasks.codeTarget })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        active,
        sql`${tasks.codeTarget}->>'branch' = ${status.headBranch}`,
        sql`${tasks.codeTarget}->>'baseBranch' = ${status.targetBranch}`,
      ),
    );
  for (const { codeTarget } of codeTargets) {
    if (!codeTarget) continue;
    if (
      sameForgeSource(frozenForgeSource(codeTarget.repository), repository) ||
      (!codeTarget.repository.forgeRepoId &&
        codeTarget.repository.provider === repository.provider &&
        canonicalRepoUrl(codeTarget.repository.repoUrl) === canonicalRepoUrl(repository.repoUrl))
    )
      return true;
  }
  const otherOperations = await tx
    .select({ operation: forgeSelfOperations })
    .from(forgeSelfOperations)
    .innerJoin(tasks, eq(tasks.id, forgeSelfOperations.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        active,
        eq(forgeSelfOperations.provider, repository.provider),
        eq(forgeSelfOperations.host, repository.host),
        eq(forgeSelfOperations.repoId, repository.forgeRepoId),
        inArray(forgeSelfOperations.kind, ["pr_open", "pr_adopt"]),
        sql`(${forgeSelfOperations.target} = ${status.headBranch}
        OR ${forgeSelfOperations.prEvidence}->'request'->>'id' = ${status.id})`,
      ),
    );
  if (
    otherOperations.some(({ operation }) => {
      const ev = operation.prEvidence;
      return (
        ev &&
        !ev.knownUnsent &&
        (ev.request
          ? ev.request.id === status.id && ev.request.number === status.number
          : ev.headBranch === status.headBranch && ev.baseBranch === status.targetBranch)
      );
    })
  )
    return true;
  const otherArtifacts = await tx
    .select({ artifact: artifacts, project: projects })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        active,
        eq(artifacts.type, "pr"),
        eq(artifacts.prNumber, status.number),
        sql`${artifacts.refData}->>'providerId' = ${status.id}`,
      ),
    );
  if (
    otherArtifacts.some(
      ({ artifact, project }) =>
        authorizesPrArtifactRepository(artifact, repository, status) ||
        (artifact.refData.repository === undefined &&
          project.repoUrl &&
          project.gitProvider &&
          sameForgeSource(
            frozenForgeSource({
              provider: project.gitProvider,
              forgeRepoId: project.forgeRepoId,
              repoUrl: project.repoUrl,
            }),
            repository,
          ) &&
          pullRequestBelongsToRepository(artifact.prUrl, project.repoUrl, repository.provider)),
    )
  )
    return true;
  const otherPublications = await tx
    .select({ project: projects, publication: resultAttemptPublications })
    .from(resultAttemptPublications)
    .innerJoin(tasks, eq(tasks.id, resultAttemptPublications.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(projects, eq(projects.id, resultAttemptPublications.projectId))
    .where(
      and(
        active,
        eq(resultAttemptPublications.provider, repository.provider),
        eq(resultAttemptPublications.providerPullRequestId, status.id),
        eq(resultAttemptPublications.providerPullRequestNumber, status.number),
      ),
    );
  return otherPublications.some(
    ({ project, publication }) =>
      project.repoUrl &&
      project.gitProvider &&
      sameForgeSource(
        frozenForgeSource({
          repoUrl: project.repoUrl,
          provider: project.gitProvider,
          forgeRepoId: project.forgeRepoId,
        }),
        repository,
      ) &&
      pullRequestBelongsToRepository(
        publication.providerPullRequestUrl,
        project.repoUrl,
        repository.provider,
      ),
  );
}

function exactStatus(status: PullRequestStatus, request: Request, repository: Repository): boolean {
  return (
    status.id === request.id &&
    status.number === request.number &&
    status.headBranch === request.headBranch &&
    taskRepositoryPullRequest(status, repository.forgeRepoId)
  );
}

function knownRequest(operation: PrOperation): Request | null {
  const evidence = operation.prEvidence;
  const request = evidence?.request;
  return request &&
    request.sourceRepositoryId === operation.repoId &&
    request.targetRepositoryId === operation.repoId
    ? {
        kind: "known",
        id: request.id,
        number: request.number,
        headBranch: evidence.headBranch,
        baseBranch: evidence.baseBranch,
      }
    : null;
}

/** A particular bounded close dispatch can own only one provider occurrence. */
export function closeOccurrenceMatches(row: PrOperation, occurredAt: Date): boolean {
  const ev = row.prEvidence;
  if (row.kind !== "pr_close" || !ev?.closure || !ev.request || ev.knownUnsent) return false;
  const time = occurredAt.getTime();
  if (!Number.isFinite(time)) return false;
  if (ev.closeOccurredAt) return time === Date.parse(ev.closeOccurredAt);
  if (ev.observedOpenAt) return false;
  const precision = time % 1000 === 0 ? 1000 : 1;
  const start = Math.floor(row.dispatchedAt.getTime() / precision) * precision;
  const end =
    Math.floor(
      Math.min(Date.parse(ev.deadlineAt), ev.completedAt ? Date.parse(ev.completedAt) : Infinity) /
        precision,
    ) * precision;
  return time >= start && time <= end;
}

interface CloseEvidence {
  provider: Repository["provider"];
  repository: { host: string; forgeRepoId: string };
  projectId: string;
  number: number;
  id: string;
  headBranch: string;
  occurredAt: Date;
}

export function cleanupWitnessMatches(row: PrOperation, input: CloseEvidence): boolean {
  const ev = row.prEvidence;
  return Boolean(
    row.taskId &&
    ev &&
    row.provider === input.provider &&
    row.host === input.repository.host &&
    row.repoId === input.repository.forgeRepoId &&
    ev.projectId === input.projectId &&
    ev.request?.id === input.id &&
    ev.request.number === input.number &&
    ev.headBranch === input.headBranch &&
    closeOccurrenceMatches(row, input.occurredAt),
  );
}

/** Caller holds task/state; binding and ignored receipt commit together. */
export async function bindCleanupCloseReceipt(
  tx: Tx,
  taskId: string,
  input: CloseEvidence,
): Promise<boolean> {
  const locked = await lockPrTask(tx, taskId);
  if (!locked) return false;
  const rows = await tx
    .select()
    .from(forgeSelfOperations)
    .where(
      and(
        eq(forgeSelfOperations.taskId, taskId),
        eq(forgeSelfOperations.kind, "pr_close"),
        eq(forgeSelfOperations.target, String(input.number)),
      ),
    );
  const row = rows.find(
    (r) =>
      cleanupWitnessMatches(r, input) &&
      r.prEvidence?.closure &&
      closureMatches(locked, r.prEvidence.cycle, r.prEvidence.closure),
  );
  if (!row?.prEvidence) return false;
  if (!row.prEvidence.closeOccurredAt)
    await tx
      .update(forgeSelfOperations)
      .set({
        prEvidence: { ...row.prEvidence, closeOccurredAt: input.occurredAt.toISOString() },
      })
      .where(eq(forgeSelfOperations.id, row.id));
  return true;
}

export async function markCleanupOpenObservation(
  tx: Tx,
  taskId: string,
  rows: PrOperation[],
  sampledAt: Date,
): Promise<void> {
  for (const snapshot of rows) {
    if (snapshot.taskId !== taskId || snapshot.prEvidence?.closeOccurredAt) continue;
    const [row] = await tx
      .select()
      .from(forgeSelfOperations)
      .where(eq(forgeSelfOperations.id, snapshot.id));
    const ev = row?.prEvidence;
    if (
      !row ||
      !ev ||
      ev.closeOccurredAt ||
      ev.observedOpenAt ||
      sampledAt.getTime() <
        Math.min(Date.parse(ev.deadlineAt), ev.completedAt ? Date.parse(ev.completedAt) : Infinity)
    )
      continue;
    await tx
      .update(forgeSelfOperations)
      .set({ prEvidence: { ...ev, observedOpenAt: sampledAt.toISOString() } })
      .where(eq(forgeSelfOperations.id, row.id));
  }
}

async function settleCloseDispatch(
  db: AppDb,
  row: PrOperation,
  knownUnsent: boolean,
): Promise<void> {
  if (!row.taskId) return;
  const taskId = row.taskId;
  await db.transaction(async (tx) => {
    if (!(await lockPrTask(tx, taskId))) return;
    const [current] = await tx
      .select()
      .from(forgeSelfOperations)
      .where(eq(forgeSelfOperations.id, row.id));
    if (!current?.prEvidence) return;
    await tx
      .update(forgeSelfOperations)
      .set({
        prEvidence: {
          ...current.prEvidence,
          completedAt: new Date().toISOString(),
          ...(knownUnsent ? { knownUnsent: true } : {}),
        },
      })
      .where(eq(forgeSelfOperations.id, row.id));
  });
}

function stagedOperations(db: AppDb | Tx, taskId: string) {
  return db
    .select()
    .from(forgeSelfOperations)
    .where(
      and(
        eq(forgeSelfOperations.taskId, taskId),
        sql`${forgeSelfOperations.ownerKey} like ${PINNED_PR_PREFIX + "%"}`,
      ),
    );
}

// Only the pinned cleanup reader can turn a staged reservation into close authority.
function stagedCleanupTarget(
  row: PrOperation,
  repo: Repository,
  request: CleanupPayload["request"],
) {
  if (!row.ownerKey?.startsWith(PINNED_PR_PREFIX)) return false;
  if (request.kind === "operation") return row.id === request.id;
  return (
    row.provider === repo.provider &&
    (row.host === repo.host ||
      (row.prEvidence?.repoUrl === repo.repoUrl &&
        legacyGitlabHost(repo.provider, repo.repoUrl, row.host) === repo.host)) &&
    row.repoId === repo.forgeRepoId &&
    row.prEvidence?.request?.id === request.id &&
    row.prEvidence.request.number === request.number
  );
}

async function handlePrCloseEffectInner(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const payload = EFFECT_INTENT_SPECS.pr_close.payloadSchema.parse(effect.payload);
  const { repository, closure } = payload;
  const leaseRef = { id: effect.id, leaseToken: effect.leaseToken ?? "" };
  let operationName = "getPullRequest";
  try {
    const [task] = await db.select().from(tasks).where(eq(tasks.id, effect.taskId));
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, effect.taskId));
    if (
      !task ||
      !state ||
      task.codeTarget ||
      !closureMatches({ task, state }, effect.originCycle, closure)
    )
      return { outcome: "succeeded" };
    const staged = await stagedOperations(db, task.id);
    if (staged.some((row) => stagedCleanupTarget(row, repository, payload.request)))
      return { outcome: "succeeded" };
    const [operation] =
      payload.request.kind === "operation"
        ? await db
            .select()
            .from(forgeSelfOperations)
            .where(eq(forgeSelfOperations.id, payload.request.id))
        : [];
    const counterpart = operation && knownRequest(operation);
    if (counterpart && staged.some((row) => stagedCleanupTarget(row, repository, counterpart)))
      return { outcome: "succeeded" };
    const [project] = await db.select().from(projects).where(eq(projects.id, task.projectId));
    if (
      !project ||
      project.forgeRepoId !== repository.forgeRepoId ||
      project.repoUrl !== repository.repoUrl ||
      project.gitProvider !== repository.provider
    )
      return { outcome: "succeeded" };
    const prepared = await preparePublicationFence(db, task.projectId, repository);
    const provider = await createGitProviderForProject(db, {
      projectId: task.projectId,
      taskId: task.id,
      actor: { userId: task.createdBy },
      expectedRepository: repository,
    });
    let request: Request | null;
    if (payload.request.kind === "known") request = payload.request;
    else {
      if (
        !operation?.prEvidence ||
        operation.taskId !== task.id ||
        !sameForgeSource(operationRepository(operation), repository) ||
        operation.prEvidence.knownUnsent
      )
        return { outcome: "succeeded" };
      request = knownRequest(operation);
      const ev = operation.prEvidence;
      if (!request) {
        if (Date.now() < Date.parse(ev.deadlineAt))
          return { outcome: "retryable", error: "Pull request creation is still reconciling" };
        operationName = "findPullRequests";
        const found = (
          await provider.findPullRequests({ headBranch: ev.headBranch, baseBranch: ev.baseBranch })
        ).filter(
          (candidate) =>
            candidate.state === "open" &&
            candidate.headBranch === ev.headBranch &&
            candidate.targetBranch === ev.baseBranch &&
            candidate.headSha.toLowerCase() === operation.sha?.toLowerCase() &&
            taskRepositoryPullRequest(candidate, repository.forgeRepoId),
        );
        const candidate = found.length === 1 ? found[0] : undefined;
        if (!candidate)
          return { outcome: "retryable", error: "Created pull request identity is unresolved" };
        const identity = prRequestIdentity(candidate, repository.forgeRepoId);
        if (!identity) return { outcome: "succeeded" };
        const recovered = await db.transaction(async (tx) => {
          await fencePublicationFence(tx, prepared);
          const locked = await lockPrTask(tx, task.id);
          if (
            !locked ||
            !closureMatches(locked, effect.originCycle, closure) ||
            (await lockActiveEffectLeaseForCommit(tx, leaseRef)).outcome !== "applied"
          )
            return null;
          const [current] = await tx
            .select()
            .from(forgeSelfOperations)
            .where(eq(forgeSelfOperations.id, operation.id));
          if (!current?.prEvidence || current.prEvidence.knownUnsent) return null;
          if (current.prEvidence.request) return knownRequest(current);
          const [updated] = await tx
            .update(forgeSelfOperations)
            .set({
              prEvidence: {
                ...current.prEvidence,
                request: identity,
                completedAt: new Date().toISOString(),
              },
            })
            .where(eq(forgeSelfOperations.id, current.id))
            .returning();
          return updated ? knownRequest(updated) : null;
        });
        if (!recovered) return { outcome: "lost_lease" };
        request = recovered;
      }
    }
    const sampledAt = new Date();
    operationName = "getPullRequest";
    const status = await provider.getPullRequestStatus({ number: request.number });
    if (!exactStatus(status, request, repository) || status.state === "merged")
      return { outcome: "succeeded" };
    if (status.state === "closed") {
      const closedAt = status.closedAt;
      if (closedAt)
        await db.transaction(async (tx) => {
          await fencePublicationFence(tx, prepared);
          await bindCleanupCloseReceipt(tx, task.id, {
            provider: repository.provider,
            repository,
            projectId: task.projectId,
            number: status.number,
            id: status.id,
            headBranch: status.headBranch,
            occurredAt: new Date(closedAt),
          });
        });
      return { outcome: "succeeded" };
    }
    const admission = await db.transaction(async (tx) => {
      await fencePublicationFence(tx, prepared);
      const locked = await lockPrTask(tx, task.id);
      if (!locked || !closureMatches(locked, effect.originCycle, closure)) return null;
      if ((await lockActiveEffectLeaseForCommit(tx, leaseRef)).outcome !== "applied") return null;
      const earlier = await tx
        .select()
        .from(forgeSelfOperations)
        .where(
          and(
            eq(forgeSelfOperations.taskId, task.id),
            eq(forgeSelfOperations.kind, "pr_close"),
            eq(forgeSelfOperations.target, String(status.number)),
            eq(forgeSelfOperations.repoId, repository.forgeRepoId),
            eq(forgeSelfOperations.provider, repository.provider),
            eq(forgeSelfOperations.host, repository.host),
          ),
        );
      await markCleanupOpenObservation(tx, task.id, earlier, sampledAt);
      if (
        earlier.some(
          (row) =>
            row.prEvidence?.closeOccurredAt &&
            row.prEvidence.request?.id === status.id &&
            row.prEvidence.closure &&
            closureMatches(locked, row.prEvidence.cycle, row.prEvidence.closure),
        )
      )
        return null;
      if (await sharedOwner(tx, task.id, repository, status)) return null;
      if (
        earlier.some(
          ({ prEvidence: ev }) =>
            ev &&
            ev.request?.id === status.id &&
            ev.closure &&
            closureMatches(locked, ev.cycle, ev.closure) &&
            !ev.knownUnsent &&
            !ev.completedAt &&
            !ev.observedOpenAt &&
            Date.now() < Date.parse(ev.deadlineAt),
        )
      )
        return "awaiting_close" as const;
      const identity = prRequestIdentity(status, repository.forgeRepoId);
      if (!identity) return null;
      const now = new Date();
      const prEvidence: PullRequestOperationEvidence = {
        projectId: task.projectId,
        cycle: effect.originCycle,
        repoUrl: repository.repoUrl,
        headBranch: status.headBranch,
        baseBranch: status.targetBranch,
        request: identity,
        deadlineAt: new Date(now.getTime() + 20_000).toISOString(),
        closure,
      };
      const [record] = await tx
        .insert(forgeSelfOperations)
        .values({
          accountId: prepared.resolution.accountId,
          provider: repository.provider,
          host: repository.host,
          repoId: repository.forgeRepoId,
          target: String(status.number),
          sha: status.headSha,
          kind: "pr_close",
          taskId: task.id,
          ownerKey: `${effect.id}:${effect.leaseToken ?? ""}`,
          dispatchedAt: now,
          prEvidence,
        })
        .returning();
      return record ?? null;
    });
    if (admission === "awaiting_close")
      return { outcome: "retryable", error: "Pull request close is still reconciling" };
    if (!admission?.prEvidence) return { outcome: "succeeded" };
    operationName = "updatePullRequest";
    try {
      await provider.updatePullRequest(
        { number: status.number, deadlineAt: Date.parse(admission.prEvidence.deadlineAt) },
        { state: "closed" },
      );
      await settleCloseDispatch(db, admission, false);
    } catch (error) {
      if (error instanceof Error && isPrMutationKnownUnsent(error))
        await settleCloseDispatch(db, admission, true);
      throw error;
    }
    operationName = "getPullRequest";
    const after = await provider.getPullRequestStatus({ number: status.number });
    if (!exactStatus(after, request, repository)) return { outcome: "succeeded" };
    if (after.state === "open")
      return { outcome: "retryable", error: "Pull request close is still reconciling" };
    const closedAt = after.closedAt;
    if (after.state === "closed" && closedAt)
      await db.transaction(async (tx) => {
        await fencePublicationFence(tx, prepared);
        await bindCleanupCloseReceipt(tx, task.id, {
          provider: repository.provider,
          repository,
          projectId: task.projectId,
          number: after.number,
          id: after.id,
          headBranch: after.headBranch,
          occurredAt: new Date(closedAt),
        });
      });
    return { outcome: "succeeded" };
  } catch (error) {
    if (error instanceof UnsentDispatchContentionError) throw error;
    const connectionReason = publicationConnectionChangedReason(error);
    if (connectionReason !== null) {
      console.warn("[pr-close] connection changed", {
        effectId: effect.id,
        reason: connectionReason,
      });
      return { outcome: "retryable", error: connectionReason };
    }
    const external =
      error instanceof Error ? await effectExternalFailure(error, operationName) : undefined;
    return { outcome: "retryable", error: "Pull request cleanup could not be verified", external };
  }
}

export function handlePrCloseEffect(db: AppDb, effect: TaskEffectRow) {
  return withExternalEffect(db, effect, () => handlePrCloseEffectInner(db, effect));
}
