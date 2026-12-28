import {
  externalCauseGate,
  withExternalCause,
  externalFailureFromError,
  recordExternalFailure,
  clearExternalFailureCause,
} from "@/server/external-failure";
import { pinnedProvider } from "@/server/git/remote-credentials";
import { pullRequestBelongsToRepository } from "@/server/git/repo-url";
import type { AppDb } from "@/server/db/client";
import { LOCK_TIMEOUT_CONTENTION_RETRY, retryWhileBusy, withDbRetry } from "@/server/db/retry";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { withoutSchedulerAdmission } from "@/server/scheduler/admission-context";
import { withUnsentDispatchContention } from "@/server/task-state/effects/lock-contention";
import type { PullRequestStatus, CreatePullRequestResult } from "@/server/git/schemas";
import {
  preparePinnedFence,
  pinnedGoalMode,
  type PublicationSource,
  PinnedGoalOwnerRefusal,
  type PinnedFence,
  type PinnedOwner,
  type PinnedCall,
} from "./pinned-publication-fence";
import {
  pinnedEvidence,
  releasePinnedAttempt,
  settlePinnedRequest,
  taskRepositoryPullRequest,
} from "./pr-operation-ledger";
import { prMarker, pinnedPrCauseCoordinates } from "./pinned-pr-key";
import { productionTaskEntityMutationBoundary } from "../user-signals";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";

// Inspect-only Result may use proven evidence, never turn an inconclusive
// observation into a failure of the reached owner's publication.
async function arbitrateRead(
  tx: import("@/server/task-state/tx").Tx,
  owner: PublicationSource,
  proven = false,
) {
  const mode = await pinnedGoalMode(tx, owner);
  if (mode === "publish" || (mode === "inspect" && proven)) return;
  throw new PinnedGoalOwnerRefusal(mode === "inspect" ? "defer_goal_owner" : mode);
}

export async function pinnedAction<T>(
  db: AppDb,
  f: PinnedFence,
  call: Omit<PinnedCall, "owner">,
  name: string,
  run: (provider: ReturnType<typeof pinnedProvider>) => Promise<T>,
) {
  const a = f.anchor;
  // A handle that limits its lock waits turns off the retry of a busy cause.
  const causes = withoutSchedulerAdmission(db);
  const admission = await externalCauseGate(
    causes,
    {
      ...pinnedPrCauseCoordinates(a),
      workKind:
        name === "request_reviewers"
          ? "forge_review_request:request_reviewers"
          : (f.owner.producer.kind === "member" ? "forge_merge:" : "forge_publish:") + name,
    },
    {
      projectId: a.projectId,
      integrationId: a.integrationId,
      ...(f.owner.producer.effect
        ? {
            owner: {
              workKind: "task_effects" as const,
              workId: f.owner.producer.effect.id,
              taskId: f.owner.taskId,
            },
            scopedOwnerLink: true,
          }
        : {}),
    },
  );
  const archive = f.owner.producer.kind === "archive";
  const invoke = () => run(pinnedProvider(db, a, { ...call, owner: f.owner }));
  try {
    const result = await withExternalCause(admission, () =>
      archive
        ? retryWhileBusy(invoke, {
            ...LOCK_TIMEOUT_CONTENTION_RETRY,
            isBusy: (error) => error instanceof UnsentDispatchContentionError,
          })
        : invoke(),
    );
    if (admission.observedFailure) await clearExternalFailureCause(causes, admission);
    return result;
  } catch (error) {
    // Nothing was sent, so there is no observation to arbitrate: the caller waits and retries.
    if (error instanceof UnsentDispatchContentionError) throw error;
    if (error instanceof PinnedGoalOwnerRefusal) {
      // Only the socket's promotion winner can certify a possible send as
      // unsent. The caller may retire its own unpromoted reservation.
      if (name === "createPullRequest" && call.operationId) {
        const id = call.operationId;
        await db.transaction((tx) => releasePinnedAttempt(tx, id, "reserved"));
      }
      throw error;
    }
    const report = error instanceof Error ? externalFailureFromError(error) : undefined;
    const owner = f.owner;
    if ("headSha" in owner && (name === "findPullRequests" || name === "getPullRequest")) {
      // Cause contention rolls back the owner locks. Reacquire them on
      // every settlement attempt without repeating the provider read.
      await withDbRetry(() =>
        db.transaction(async (tx) => {
          await arbitrateRead(tx, owner);
          if (report) await recordExternalFailure(tx, report);
        }),
      );
    } else if (report) await recordExternalFailure(causes, report);
    throw error;
  }
}

function valid(f: PinnedFence, pr: CreatePullRequestResult) {
  const r = f.repository;
  return (
    !!pr.id &&
    taskRepositoryPullRequest(pr, r.forgeRepoId) &&
    pullRequestBelongsToRepository(pr.webUrl, f.anchor.repoUrl, r.provider) &&
    new URL(pr.webUrl).pathname.replace(/\/$/, "").endsWith("/" + String(pr.number))
  );
}

export async function inspect(
  db: AppDb,
  f: PinnedFence,
  expected: { id?: string; number: number; url: string; operationId?: string },
) {
  const status = await pinnedAction(
    db,
    f,
    { operationId: expected.operationId, number: expected.number },
    "getPullRequest",
    (provider) => provider.getPullRequestStatus({ number: expected.number }),
  );
  return valid(f, status) &&
    status.number === expected.number &&
    status.webUrl === expected.url &&
    (!expected.id || status.id === expected.id) &&
    status.headBranch === f.owner.headBranch
    ? status
    : null;
}

export async function recover(db: AppDb, f: PinnedFence, operationId: string) {
  const candidates = await pinnedAction(db, f, { operationId }, "findPullRequests", (p) =>
    p.recoverBranch(f.owner.headBranch),
  );
  if (!candidates.recoveryComplete || candidates.nextPage) return null;
  const marker = prMarker(operationId).trimEnd();
  let found: PullRequestStatus | null = null;
  for (const candidate of candidates.items) {
    if (candidate.targetKind !== "pr") return null;
    const { item, truncated } = await pinnedAction(
      db,
      f,
      { operationId, number: candidate.number },
      "getPullRequest",
      (p) =>
        p.readForgeItem({
          targetKind: "pr",
          number: candidate.number,
          allowConfidential: false,
          includeConversation: false,
        }),
    );
    if (
      truncated ||
      item.targetKind !== "pr" ||
      item.number !== candidate.number ||
      item.url !== candidate.url
    )
      return null;
    if (!item.body.includes(marker)) continue;
    if (found || !item.body.startsWith(marker) || item.body.lastIndexOf(marker) !== 0) return null;
    found = await inspect(db, f, { ...candidate, operationId });
    if (!found) return null;
  }
  return found;
}

/** @public Read-only proof for a future terminal owner; no close or journal mutation. */
export async function recoverTerminalRequest(
  db: AppDb,
  owner: Extract<PinnedOwner, { operationId: string }>,
) {
  const f = await preparePinnedFence(db, owner);
  const evidence = await db.transaction((tx) => pinnedEvidence(tx, f));
  if (evidence.kind !== "recover") return null;
  const status = await recover(db, f, evidence.operation.id);
  const current = await db.transaction((tx) => pinnedEvidence(tx, f));
  return current.kind === "recover" && current.operation.id === evidence.operation.id
    ? status
    : null;
}

export function pinnedBody(id: string, body: string) {
  const bytes = Buffer.from(prMarker(id) + body);
  let end = Math.min(bytes.length, 65536);
  while (end < bytes.length && ((bytes[end] ?? 0) & 192) === 128) end--;
  return bytes.toString("utf8", 0, end);
}

export async function inspectLinkedRequest(db: AppDb, f: PinnedFence, number: number) {
  const o = f.owner;
  if (!("headSha" in o) || o.producer.kind !== "result") return null;
  const status = await pinnedAction(db, f, { number }, "getPullRequest", (provider) =>
    provider.getPullRequestStatus({ number }),
  );
  return valid(f, status) &&
    status.number === number &&
    status.headBranch === o.headBranch &&
    status.targetBranch === o.baseBranch &&
    status.state === "open" &&
    status.headSha.toLowerCase() === o.headSha
    ? status
    : null;
}

export type PinnedOutcome =
  | { kind: "skip_goal_owner" | "blocked" | "terminal" | "defer_goal_owner" | "unresolved" }
  | { kind: "ready"; status: PullRequestStatus; operationId: string };

export async function ensurePinnedRequest(
  db: AppDb,
  f: PinnedFence,
  title: string,
  body: () => Promise<string>,
): Promise<PinnedOutcome> {
  const o = f.owner;
  if (!("headSha" in o)) return { kind: "blocked" };
  const finish = async (kind: "blocked" | "terminal" | "unresolved", proven = false) => {
    await db.transaction((tx) => arbitrateRead(tx, o, proven));
    return { kind };
  };
  const prepare = (intent: "read" | "reserve") =>
    withUnsentDispatchContention("pinned request journal preparation", () =>
      db.transaction((tx) => pinnedEvidence(tx, f, intent)),
    );
  let e = await prepare("read");
  let text = "";
  if (e.kind === "empty") {
    const list = await pinnedAction(db, f, {}, "findPullRequests", (p) =>
      p.findPullRequests({ headBranch: o.headBranch, baseBranch: o.baseBranch }),
    );
    if (list.some((pr) => pr.state === "open")) return finish("blocked");
    text = await body();
    e = await prepare("reserve");
  }
  let status: PullRequestStatus | null;
  if (e.kind === "known") {
    status = await inspect(db, f, e);
  } else if (e.kind === "create" || e.kind === "recover") {
    const row = e.operation;
    const operationId = row.id;
    if (e.kind === "create") {
      const created = await pinnedAction(db, f, { operationId }, "createPullRequest", (p) =>
        p.createPullRequest(
          {
            headBranch: o.headBranch,
            baseBranch: o.baseBranch,
            title,
            body: pinnedBody(operationId, text),
          },
          { deadlineAt: Date.parse(row.prEvidence?.deadlineAt ?? "") },
        ),
      );
      if (!valid(f, created)) return finish("unresolved");
      await settlePinnedRequest(db, f, row, created, false);
      status = await inspect(db, f, {
        operationId,
        id: created.id,
        number: created.number,
        url: created.webUrl,
      });
      if (created.headSha.toLowerCase() !== o.headSha) return finish("blocked", true);
    } else {
      status = await recover(db, f, operationId);
      if (status) await settlePinnedRequest(db, f, row, status, true);
    }
  } else
    return {
      kind: e.kind === "defer_goal_owner" || e.kind === "skip_goal_owner" ? e.kind : "blocked",
    };
  if (!status) return finish("unresolved");
  if (status.state !== "open") return finish("terminal", true);
  if (status.targetBranch !== o.baseBranch || status.headSha.toLowerCase() !== o.headSha)
    return finish("blocked", true);
  const boundary = productionTaskEntityMutationBoundary(db);
  const { known, publication } = await db.transaction(async (tx) => {
    const known = await pinnedEvidence(tx, f, { verified: status });
    if (known.kind !== "known" || !known.adoptedArtifact) return { known };
    // The adoption commit makes the retained MR live even when its head stays put.
    await recordTaskCardUpsert(tx, {
      projectId: o.projectId,
      taskId: o.taskId,
      writerKind: "artifact",
    });
    const publication = await boundary.captureCommittedBatchInTransaction(tx, [
      { taskId: o.taskId, sources: ["artifacts"] },
    ]);
    return { known, publication };
  });
  if (publication) await boundary.settle(Promise.resolve(publication), [o.taskId]);
  if (known.kind === "skip_goal_owner" || known.kind === "defer_goal_owner")
    return { kind: known.kind };
  if (
    known.kind !== "known" ||
    !known.operationId ||
    known.id !== status.id ||
    known.number !== status.number ||
    known.url !== status.webUrl
  )
    return { kind: "blocked" };
  return { kind: "ready", status, operationId: known.operationId };
}
