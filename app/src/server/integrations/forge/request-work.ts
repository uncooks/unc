import { requestSchema, type RequestProof } from "./request-schema";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import { effectiveDueAtSql } from "@/server/db/effective-due";
import { isDeepStrictEqual } from "node:util";
import {
  machineTransaction,
  restarting,
  recordContention,
  restartDeferral,
  lockLiveProjects,
  bindClaim,
  settleResponse,
  withForgeOwnerCheck,
  withForgeTaskLock,
  RetiredOwner,
} from "@/server/git/forge-recovery";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { isCiRefDataKey } from "@/lib/ci-status";
import { liveRequestOwnerSql } from "@/server/scheduler/due-owner-liveness";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { AppDb } from "@/server/db/client";
import {
  artifacts,
  forgeCiHeadStates as heads,
  integrationInbox as inbox,
  integrationInboxDeliveries as work,
  projects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { mergeabilityEpisode } from "@/server/engine/mergeability-state";
import { authorizesPrArtifactRepository } from "@/server/engine/pr-artifact-repository";
import {
  ingestInTransaction,
  providerStatusTerminalInput,
  publishProviderTerminalResult,
} from "@/server/engine/results/provider-terminal";
import { CredentialKeyRetiredError } from "@/server/git/errors";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { pinnedCiProvider } from "@/server/git/remote-credentials";
import { finishRemoteFence } from "@/server/git/remote-connection";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import { armTaskDueWork } from "@/server/scheduler/due-work-producers";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { dbNow } from "@/server/db/sql-clock";
import type { LockedLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";
import {
  applyMergeabilityStatusInTransaction,
  updateWebhookArtifactInTransaction,
} from "./artifact-state";
import {
  ciArtifactSource,
  availableCiReaders,
  ciReaderAuthority,
  designationDisplaced,
  lockedCiTask,
  lockedCiEvidence,
  pinnedSource,
} from "./ci-pinned-owners";
import { insertMachineWork, MACHINE_MODE, REQUEST_KEY } from "./machine-inbox";
import { assertRequest, requestRuntimeReady, requestsFor } from "./request-fence";
import { demandPinnedCi, mergeCiHeadDemand } from "./ci-demand";
import { revokeLinkedCi } from "./machine-receipts";
import { lockPinnedCiProjection } from "./ci-handoff";

// A selection can cross ranges before it runs. Recheck both clocks, including
// at the write that retires a selected obsolete request without claiming it.
function requestClock() {
  return sql`((${work.claimToken} IS NOT NULL AND ${work.claimUntil} <= statement_timestamp())
    OR (${work.claimToken} IS NULL AND ${work.dueAt} IS NOT NULL AND ${work.retryGaveUpAt} IS NULL
      AND ${effectiveDueAtSql(work.dueAt, work.retryNotBefore)} <= statement_timestamp()))`;
}

/** Invalidate even a leased read if its immutable owner has been displaced.
 * A missing reader alone is never evidence of displacement. */
export async function retireSupersededRequests(
  tx: Tx,
  taskId: string,
  selected?: { id: string; inboxId: string; token?: string },
  taskPrefix?: LockedLifecycleTaskPrefix,
) {
  const memberCloseOwner =
    !selected && taskPrefix?.transaction === tx && taskPrefix.taskId === taskId;
  if (restarting()) {
    const [scope] = await tx
      .select({ account: projects.accountId, project: projects.id })
      .from(tasks)
      .innerJoin(projects, eq(tasks.projectId, projects.id))
      .where(eq(tasks.id, taskId));
    if (!scope) throw new RetiredOwner();
    await lockLiveProjects(tx, scope.account, [scope.project]);
  }
  if (!memberCloseOwner)
    await withForgeTaskLock({ ids: [taskId], excludeClosed: false, exactTask: true }, () =>
      tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .for(TASK_ROW_LOCK, restarting() ? { noWait: true } : undefined),
    );
  // Only a task lifecycle handoff owns retained proof outside the selected poll.
  if (!selected) {
    // A PR can own proof without a poll or Result. Closure ends that ownership,
    // unlike supersession of just the designation or loss of reader access.
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Locked closed task; remove only non-presentational proof.
    await tx
      .update(artifacts)
      .set({ refData: sql`${artifacts.refData} - 'gitlabCiProof'` })
      .where(
        and(
          eq(artifacts.taskId, taskId),
          eq(artifacts.type, "pr"),
          sql`${artifacts.refData} ? 'gitlabCiProof'`,
          sql`exists(select 1 from task_states where task_id=${taskId} and phase='closed')`,
        ),
      );
  }
  // An exact poll can check the immutable request once, independently of
  // the delivery scan. Keep the delivery-to-inbox binding in the write fence.
  const source = selected ? sql`${selected.inboxId}::uuid` : sql`${work.inboxId}`;
  const retired = await tx
    .update(work)
    .set({
      status: "settled",
      decision: "ignored",
      settledAt: memberCloseOwner ? dbNow() : await dueWorkTime(tx),
      claimToken: null,
      claimUntil: null,
      dueAt: null,
    })
    .where(
      and(
        selected
          ? and(
              eq(work.id, selected.id),
              eq(work.inboxId, selected.inboxId),
              eq(work.machineKind, "request"),
              selected.token
                ? and(
                    eq(work.claimToken, selected.token),
                    sql`${work.claimUntil}>clock_timestamp()`,
                  )
                : requestClock(),
            )
          : undefined,
        eq(work.taskId, taskId),
        eq(work.status, "pending"),
        sql`EXISTS (SELECT 1 FROM integration_inbox i
      WHERE i.id = ${source} AND i.task_id = ${taskId} AND i.connection_key = ${REQUEST_KEY}
        AND i.access_target#>>'{frozen,mode}' = ${MACHINE_MODE} AND NOT ${liveRequestOwnerSql(sql`i`)})`,
      ),
    )
    .returning({ id: work.inboxId });
  // Inert holds and retargeted polls can already be settled. The proof
  // belongs to the live designation, not the retained delivery history.
  const scrubbed = selected
    ? []
    : await tx
        .update(inbox)
        .set({ accessTarget: sql`${inbox.accessTarget} #- '{frozen,gitlabCiProof}'` })
        .where(
          and(
            eq(inbox.taskId, taskId),
            eq(inbox.connectionKey, REQUEST_KEY),
            sql`${inbox.accessTarget}#>'{frozen,gitlabCiProof}' is not null AND NOT ${liveRequestOwnerSql(sql`${inbox}`)}`,
          ),
        )
        .returning({ id: inbox.id });
  if (!retired.length && !scrubbed.length) return;
  if (retired.length)
    await tx
      .update(inbox)
      .set({
        accessTarget: { kind: REQUEST_KEY, frozen: { mode: MACHINE_MODE, status: "checking" } },
      })
      .where(
        inArray(
          inbox.id,
          retired.map((r) => r.id),
        ),
      );
  await declareTaskEntitySources(tx, taskId, ["integration_inbox_deliveries"]);
}

/** Register an exact designation without a runnable poll or a provider grant. */
export async function registerHeldRequest(
  tx: Tx,
  owner: import("./ci-pinned-owners").StructuralCiOwner,
  h: typeof heads.$inferSelect,
) {
  const d = owner.attempt?.designation;
  if (!d) return;
  const request = requestsFor(owner, h.headSha, d.baseBranch).find(
    (q) => q.designationId === d.id && q.artifactId === (owner.attempt?.pr?.id ?? null),
  );
  if (!request) return;
  const proof = await tx.execute(
    sql`select 1 from (select ${request.taskId}::text task_id,${h.accountId}::text account_id,'gitlab'::text provider,${JSON.stringify(request)}::jsonb payload) candidate where ${liveRequestOwnerSql(sql`candidate`)}`,
  );
  if (!proof.rows.length) return;
  const { created, delivery } = await insertMachineWork(tx, {
    connectionKey: REQUEST_KEY,
    taskId: owner.taskId,
    accountId: h.accountId,
    provider: "gitlab",
    occurrenceId: hashTaskStatePayload(request),
    payload: request,
    evidence: { status: "checking" },
  });
  // The PR and its submitted Result can have different lifetimes. Bind
  // the Result's unresolved observation to its immutable poll, not its task.
  if (request.artifactId) {
    const hold = {
      head: h.id,
      mr: request.number,
      requestId: request.requestId,
      revision: h.demandRevision,
      status: "unknown",
    };
    await tx
      .update(inbox)
      .set({
        accessTarget: sql`jsonb_set(${inbox.accessTarget},'{frozen,gitlabCiProof}',${JSON.stringify(hold)}::jsonb)`,
      })
      .where(eq(inbox.id, delivery.inboxId));
  }
  if (created)
    await tx
      .update(work)
      .set({
        status: "settled",
        decision: "ignored",
        dueAt: null,
        settledAt: await dueWorkTime(tx),
      })
      .where(eq(work.id, delivery.id));
}

export async function armRequest(tx: Tx, r: RequestProof, urgent = false) {
  const owner = await lockedCiTask(tx, r.taskId, r.sha);
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, r.taskId));
  if (
    !owner ||
    !task ||
    !requestsFor(owner, r.sha, task.baseBranch).some(
      (v) => hashTaskStatePayload(v) === hashTaskStatePayload(r),
    )
  )
    return false;
  return armOwnedRequest(tx, r, owner.pin, urgent);
}

/** Producer derives r from the locked structural evidence. */
export async function armOwnedRequest(
  tx: Tx,
  r: RequestProof,
  source: { accountId: string; provider: "github" | "gitlab" },
  urgent = false,
  held = false,
) {
  const proof =
    await tx.execute(sql`select 1 from (select ${r.taskId}::text task_id, ${source.accountId}::text account_id,
    ${source.provider}::text provider, ${JSON.stringify(r)}::jsonb payload) candidate where ${liveRequestOwnerSql(sql`candidate`)}`);
  if (!proof.rows.length) return false;
  const { delivery, created } = await insertMachineWork(tx, {
    connectionKey: REQUEST_KEY,
    taskId: r.taskId,
    accountId: source.accountId,
    provider: source.provider,
    occurrenceId: hashTaskStatePayload(r),
    payload: r,
    evidence: { status: "checking" },
  });
  // A linked provider retarget invalidates the immutable designation. Only
  // a new designation can attest its target again.
  if (!created && !r.artifactId && delivery.status === "settled") {
    const [retargeted] = await tx
      .select({ id: inbox.id })
      .from(inbox)
      .where(
        and(
          eq(inbox.id, delivery.inboxId),
          sql`${inbox.accessTarget}#>>'{frozen,status}'='retargeted'`,
        ),
      );
    if (retargeted) return false;
  }
  // Exact live ownership above permits the same request to return after
  // either a head change or a task reopen.
  if (
    (created && held) ||
    (!created &&
      ((delivery.status === "pending" &&
        (urgent || (!delivery.claimToken && held === !!delivery.dueAt))) ||
        delivery.status === "settled"))
  ) {
    await tx
      .update(work)
      .set({
        status: "pending",
        settledAt: null,
        decision: null,
        dueAt: held ? null : await dueWorkTime(tx),
      })
      .where(eq(work.id, delivery.id));
    await tx
      .update(inbox)
      .set({
        accessTarget: sql`jsonb_set(${inbox.accessTarget},'{frozen,status}','"checking"'::jsonb)`,
      })
      .where(eq(inbox.id, delivery.inboxId));
    await declareTaskEntitySources(tx, r.taskId, ["integration_inbox_deliveries"]);
  }
  return delivery.id;
}

async function readerLost(tx: Tx, r: RequestProof) {
  const evidence = await lockedCiEvidence(tx, r.taskId, r.sha);
  return !!evidence?.witness && !evidence.owner;
}

export async function recheckRequestAccess(tx: Tx, id: string) {
  const [item] = await tx
    .select({ payload: inbox.payload, inboxId: inbox.id })
    .from(inbox)
    .innerJoin(work, eq(work.inboxId, inbox.id))
    .where(and(eq(work.id, id), eq(inbox.connectionKey, REQUEST_KEY)));
  if (!item) return;
  const r = requestSchema.parse(item.payload);
  const lost = await readerLost(tx, r);
  await retireSupersededRequests(tx, r.taskId, { id, inboxId: item.inboxId });
  const [current] = await tx
    .select({ due: work.dueAt })
    .from(work)
    .where(
      and(
        eq(work.id, id),
        eq(work.status, "pending"),
        sql`claim_token is null and retry_gave_up_at is null`,
      ),
    )
    .for("update", { noWait: true });
  if (!current || !!current.due !== lost) return;
  await tx
    .update(work)
    .set({ dueAt: lost ? null : sql`greatest(clock_timestamp(),retry_not_before)` })
    .where(eq(work.id, id));
  await declareTaskEntitySources(tx, r.taskId, ["integration_inbox_deliveries"]);
}

export async function requestReady(
  tx: Tx,
  r: RequestProof,
  { lock = true }: { lock?: boolean } = {},
) {
  const query = tx
    .select({ id: inbox.id })
    .from(inbox)
    .where(
      and(
        eq(inbox.taskId, r.taskId),
        eq(inbox.connectionKey, REQUEST_KEY),
        eq(inbox.occurrenceId, hashTaskStatePayload(r)),
        liveRequestOwnerSql(sql`${inbox}`),
        sql`${inbox.accessTarget}#>>'{frozen,status}'='mergeable'`,
      ),
    );
  const [row] = await (lock ? query.for("share") : query);
  return !!row;
}

export async function pollRequest(db: AppDb, id: string, scheduled = false) {
  const claim = await machineTransaction(db, async (tx) => {
    const candidate = and(
      eq(work.id, id),
      eq(work.status, "pending"),
      eq(inbox.connectionKey, REQUEST_KEY),
      scheduled
        ? and(
            eq(work.machineKind, "request"),
            sql`${inbox.accessTarget}#>>'{frozen,mode}'=${MACHINE_MODE}`,
            requestClock(),
          )
        : undefined,
    );
    if (restarting()) {
      const [scope] = await tx
        .select({ account: inbox.accountId, project: tasks.projectId })
        .from(work)
        .innerJoin(inbox, eq(inbox.id, work.inboxId))
        .innerJoin(tasks, eq(tasks.id, inbox.taskId))
        .where(candidate);
      if (!scope) return null;
      await lockLiveProjects(tx, scope.account, [scope.project]);
    }
    const now = await dueWorkTime(tx);
    const [item] = await tx
      .select({
        inboxId: inbox.id,
        payload: inbox.payload,
        account: inbox.accountId,
        due: sql<string | null>`${work.dueAt}::text`,
        expiredToken: work.claimToken,
        expiredUntil: sql<string | null>`${work.claimUntil}::text`,
      })
      .from(work)
      .innerJoin(inbox, eq(inbox.id, work.inboxId))
      .where(
        and(
          candidate,
          liveRequestOwnerSql(sql`${inbox}`),
          scheduled
            ? requestRuntimeReady(sql`${inbox.accountId}`, sql`${inbox.provider}`)
            : sql`(${work.claimUntil} <= ${now} OR (${work.claimToken} IS NULL AND ${work.dueAt} <= ${now}))`,
        ),
      )
      .for("update", { of: work, skipLocked: true });
    if (!item) {
      const [obsolete] = await tx
        .select({ taskId: inbox.taskId, inboxId: inbox.id })
        .from(work)
        .innerJoin(inbox, eq(inbox.id, work.inboxId))
        .where(and(candidate, sql`NOT ${liveRequestOwnerSql(sql`${inbox}`)}`));
      if (obsolete?.taskId)
        await retireSupersededRequests(
          tx,
          obsolete.taskId,
          scheduled ? { id, inboxId: obsolete.inboxId } : undefined,
        );
      return null;
    }
    const request = requestSchema.parse(item.payload);
    if (scheduled) {
      const readers = await availableCiReaders(tx, [
        {
          accountId: item.account,
          projectId: request.projectId,
          remoteId: request.remoteId,
        },
      ]);
      if (!readers.has(request.remoteId)) return null;
    }
    const token = randomUUID();
    await tx
      .update(work)
      .set({ claimToken: token, claimUntil: new Date(now.getTime() + 60000), dueAt: null })
      .where(eq(work.id, id));
    return {
      inboxId: item.inboxId,
      request,
      deliveryId: id,
      token,
      account: item.account,
      due: item.due ?? (scheduled ? null : now),
      expiredToken: scheduled ? item.expiredToken : null,
      expiredUntil: scheduled ? item.expiredUntil : null,
    };
  });
  if (!claim) return false;
  const r = claim.request;
  const fence = { request: r, deliveryId: id, token: claim.token };
  const liveLease = (marginMs = 0) =>
    and(
      eq(work.id, id),
      eq(work.claimToken, claim.token),
      sql`${work.claimUntil}>clock_timestamp() + ${marginMs} * interval '1 millisecond'`,
    );
  const owned = (marginMs = 0) => and(liveLease(marginMs), eq(work.status, "pending"));
  const nextPoll = sql`coalesce(${work.dueAt},clock_timestamp()+interval '30 seconds')`;
  let terminalLock = false;
  const guard = async (tx: Tx) => {
    const [live] = await tx.select({ id: work.id }).from(work).where(owned());
    if (!live) throw new RetiredOwner();
    await lockLiveProjects(tx, claim.account, [r.projectId], terminalLock);
  };
  bindClaim(guard, (marginMs) => sql`exists(select 1 from ${work} where ${owned(marginMs)})`);
  let committed = false;
  let responded = false;
  try {
    const { owner, row } = await withForgeOwnerCheck((phase) =>
      machineTransaction(db, (tx) => assertRequest(tx, undefined, fence, phase)),
    );
    const provider = await pinnedCiProvider(
      db,
      owner.pin,
      fence,
      scheduled
        ? () => {
            responded = true;
          }
        : undefined,
    );
    const status = await provider.getPullRequestStatus({ number: r.number });
    responded = true;
    if (
      status.number !== r.number ||
      status.id !== r.requestId ||
      status.webUrl !== r.url ||
      !status.targetBranch ||
      status.headBranch !== r.branch ||
      status.sourceRepositoryId !== r.repoId ||
      status.targetRepositoryId !== r.repoId ||
      !/^[a-f0-9]{40}$/i.test(status.headSha)
    )
      throw new CoverageChangedError();
    const retargeted = status.targetBranch !== r.base;
    const advanced = !retargeted && status.headSha.toLowerCase() !== r.sha;
    const state = retargeted
      ? "retargeted"
      : advanced
        ? "advanced"
        : status.state !== "open"
          ? status.state
          : status.mergeabilityState === "checking" || status.mergeable === null
            ? "checking"
            : status.mergeable
              ? "mergeable"
              : "conflict";
    terminalLock = !retargeted && !advanced && status.state !== "open";
    if (
      state === "mergeable" &&
      (await settleResponse(db, async (tx) => {
        let current;
        try {
          current = await assertRequest(tx, owner.pin, fence, "check");
          // oxlint-disable-next-line unc/no-swallowed-tx-catch -- An ownership refusal is not a SQL error and has no writes to settle.
        } catch (error) {
          if (error instanceof CoverageChangedError || error instanceof RetiredOwner) return false;
          throw error;
        }
        const { frozen } = current.row.inbox.accessTarget;
        if (
          !frozen ||
          typeof frozen !== "object" ||
          Array.isArray(frozen) ||
          frozen.status !== "mergeable" ||
          current.owner.displaced
        )
          return false;
        const original = owner.prs.find((a) => a.id === r.artifactId);
        const checkDisplaced =
          current.owner.linked && owner.pin.provider === "gitlab" && r.designationId
            ? sql`NOT ${designationDisplaced(sql`${r.taskId}`, sql`${r.designationId}`, r.sha)}`
            : undefined;
        // The delivery and inbox are locked. Check liveness and the artifact's
        // mergeability together after those locks, in the same statement.
        const [live] = await tx
          .select({
            artifact: {
              refData: artifacts.refData,
              prNumber: artifacts.prNumber,
              prUrl: artifacts.prUrl,
            },
          })
          .from(inbox)
          .leftJoin(artifacts, r.artifactId === null ? sql`false` : eq(artifacts.id, r.artifactId))
          .where(
            and(
              eq(inbox.id, current.row.inbox.id),
              liveRequestOwnerSql(sql`${inbox}`),
              checkDisplaced,
            ),
          );
        if (!live) return false;
        if (r.artifactId !== null) {
          const artifact = live.artifact;
          if (
            !original ||
            original.adoptedFromHost ||
            !artifact ||
            !authorizesPrArtifactRepository(artifact, pinnedSource(owner.pin)) ||
            artifact.refData.merge_conflict !== "false" ||
            mergeabilityEpisode(original.refData)?.observation !==
              mergeabilityEpisode(artifact.refData)?.observation
          )
            return false;
        }
        const observedAt = (await dueWorkTime(tx)).toISOString();
        await tx
          .update(inbox)
          .set({
            accessTarget: sql`jsonb_set(${inbox.accessTarget},'{frozen,observedAt}',${JSON.stringify(observedAt)}::jsonb)`,
          })
          .where(eq(inbox.id, current.row.inbox.id));
        await finishRemoteFence(tx, owner.pin);
        const [released] = await tx
          .update(work)
          .set({ claimToken: null, claimUntil: null, dueAt: nextPoll })
          .where(liveLease())
          .returning({ id: work.id });
        if (!released) throw new CoverageChangedError();
        return true;
      }))
    ) {
      committed = true;
      return true;
    }
    const result = await settleResponse(db, async (tx) => {
      let successor: { id: string; request: RequestProof } | undefined;
      const current = await assertRequest(tx, owner.pin, fence);
      const artifact = current.owner.prs.find((a) => a.id === r.artifactId);
      const now = await dueWorkTime(tx);
      const source = pinnedSource(owner.pin);
      if (advanced && artifact && !owner.linked) {
        await updateWebhookArtifactInTransaction(
          tx,
          artifact,
          "poll:" + id,
          (data) => ({
            ...Object.fromEntries(Object.entries(data).filter(([k]) => !isCiRefDataKey(k))),
            headSha: status.headSha.toLowerCase(),
            providerTargetBranch: status.targetBranch,
          }),
          undefined,
          ciArtifactSource(current.owner.pin, artifact),
        );
        // Retire this head only with durable work for the adopted head. A merge
        // between polls needs a new exact request fence, never S's designation.
        const sha = status.headSha.toLowerCase();
        const moved = await lockedCiTask(tx, r.taskId, sha);
        const next =
          moved && requestsFor(moved, sha, r.base).find((v) => v.artifactId === artifact.id);
        if (!next) throw new CoverageChangedError();
        const successorId = await armRequest(tx, next, true);
        if (!successorId) throw new CoverageChangedError();
        if (scheduled) {
          if (!isDeepStrictEqual(moved.pin, owner.pin)) throw new CoverageChangedError();
          if (!(await demandPinnedCi(tx, { taskId: r.taskId, artifactId: artifact.id, sha })))
            throw new CoverageChangedError();
        } else successor = { id: successorId, request: next };
      }
      let core, terminal;
      if (retargeted) {
        if (artifact)
          await updateWebhookArtifactInTransaction(
            tx,
            artifact,
            // Readoption can repeat the same base transition on this delivery.
            "poll-base:" + id + ":" + claim.token,
            (data) => ({ ...data, providerTargetBranch: status.targetBranch }),
            undefined,
            ciArtifactSource(current.owner.pin, artifact),
          );
      } else if (!advanced && status.state !== "open") {
        const at = status.state === "merged" ? status.mergedAt : status.closedAt;
        const repo = await readTaskExecutionRepository(tx, current.task);
        if (!at || repo.kind !== "pinned") throw new CoverageChangedError();
        const deliveryId =
          "provider-status:poll:" +
          hashTaskStatePayload({
            taskId: r.taskId,
            repo: r.repoId,
            request: r.requestId,
            sha: r.sha,
            state,
            at,
          });
        const input = providerStatusTerminalInput({
          deliveryId,
          commandRowId: id,
          taskId: r.taskId,
          projectId: r.projectId,
          provider: source.provider,
          repository: source,
          providerPullRequestId: status.id,
          number: r.number,
          headBranch: r.branch,
          terminalHeadSha: r.sha,
          mergeCommitSha: status.mergeCommitSha,
          state: status.state,
          occurredAt: new Date(at),
        });
        const applied = await ingestInTransaction(tx, input, {
          pollTaskPin: {
            repository: repo,
            request: { url: r.url, baseBranch: r.base, journalId: null },
            poll: { deliveryId, artifactId: r.artifactId, designationId: r.designationId },
            assertRequestEvidence: async () => {
              await assertRequest(tx, owner.pin, fence);
            },
          },
        });
        terminal = { input, applied };
      } else if (
        !advanced &&
        artifact &&
        (state === "checking" || state === "conflict" || state === "mergeable")
      ) {
        const [p] = await tx
          .select({
            id: projects.id,
            accountId: projects.accountId,
            nudgeOnMergeConflict: projects.nudgeOnMergeConflict,
          })
          .from(projects)
          .where(eq(projects.id, r.projectId));
        if (!p) throw new CoverageChangedError();
        const original = owner.prs.find((a) => a.id === artifact.id);
        if (
          !original ||
          mergeabilityEpisode(original.refData)?.observation !==
            mergeabilityEpisode(artifact.refData)?.observation
        )
          throw new CoverageChangedError();
        if (state !== "mergeable" || artifact.refData.merge_conflict !== "false")
          core = await applyMergeabilityStatusInTransaction(
            tx,
            {
              ...p,
              repoUrl: source.repoUrl,
              gitProvider: source.provider,
              forgeRepoId: r.repoId,
            },
            original,
            state,
            {
              prNumber: r.number,
              headSha: r.sha,
              targetBranch: r.base,
              evidence: "provider",
              mergeabilityState: status.mergeabilityState,
              repository: { ...source, pullRequestId: r.requestId },
              verifiedPr: status,
            },
          );
      }
      const movedLinked =
        owner.linked && !artifact && source.provider === "gitlab" && (advanced || retargeted);
      const patch = { status: state, observedAt: now.toISOString() };
      let access = sql`jsonb_set(${inbox.accessTarget},'{frozen}',(${inbox.accessTarget}->'frozen')||${JSON.stringify(patch)}::jsonb)`;
      if (movedLinked) {
        const proof = await revokeLinkedCi(tx, owner.pin.accountId, source, r);
        if (proof)
          access = sql`jsonb_set(${access},'{frozen,gitlabCiProof}',${JSON.stringify(proof)}::jsonb)`;
      } else if (current.owner.displaced && !advanced && !retargeted) {
        access = sql`${access} #- '{frozen,gitlabCiProof}'`;
      }
      await tx
        .update(inbox)
        .set({
          accessTarget: access,
        })
        .where(eq(inbox.id, row.inbox.id));
      if (current.owner.displaced && !advanced && !retargeted && status.state === "open") {
        // The returning request needs a new exact read; matching the head is not a CI verdict.
        const publish = await lockPinnedCiProjection(tx, [
          { ...source, accountId: owner.pin.accountId, headSha: r.sha },
        ]);
        await mergeCiHeadDemand(tx, {
          authority: ciReaderAuthority(owner.pin),
          sha: r.sha,
          projectIds: [r.projectId],
          prNumber: r.number,
          requestId: r.requestId,
          pendingAttempt: current.owner.attempt?.link,
          settled: true,
          observation: true,
        });
        await publish();
      }
      await armTaskDueWork(tx, r.taskId);
      // Review readiness reads the exact request verdict alongside the CI
      // proof. An observation timestamp alone does not change that verdict.
      const prior = current.row.inbox.accessTarget.frozen;
      const verdictChanged =
        prior && typeof prior === "object" && !Array.isArray(prior) && prior.status !== state;
      await declareTaskEntitySources(
        tx,
        r.taskId,
        artifact?.adoptedFromHost || verdictChanged
          ? ["integration_inbox_deliveries", "artifacts.ci"]
          : ["integration_inbox_deliveries"],
      );
      await finishRemoteFence(tx, owner.pin);
      // Terminal ingress can ignore a close while Result settlement is active.
      // Keep the recurring poll until the locked task actually closes.
      const [after] = terminal
        ? await tx
            .select({ phase: taskStates.phase })
            .from(taskStates)
            .where(eq(taskStates.taskId, r.taskId))
        : [];
      const done =
        retargeted || (advanced && !!artifact && !owner.linked) || after?.phase === "closed";
      const [released] = await tx
        .update(work)
        .set({
          claimToken: null,
          claimUntil: null,
          dueAt: done ? null : nextPoll,
          ...(done
            ? { status: "settled" as const, settledAt: now, decision: "ignored" as const }
            : {}),
        })
        .where(liveLease())
        .returning();
      if (!released) {
        // assertRequest holds this exact token's row through terminal
        // ingestion. Closure in this transaction can retire the poll itself.
        const [retired] =
          after?.phase === "closed" && current.row.work.claimUntil
            ? await tx
                .select({ id: work.id })
                .from(work)
                .where(
                  and(
                    eq(work.id, id),
                    eq(work.inboxId, claim.inboxId),
                    eq(work.status, "settled"),
                    eq(work.decision, "ignored"),
                    sql`${current.row.work.claimUntil}::timestamptz>clock_timestamp()`,
                  ),
                )
            : [];
        if (!retired) throw new CoverageChangedError();
      }
      return { core, terminal, successor };
    });
    committed = true;
    if (result.core) await publishProjectWebhookResult(db, result.core);
    if (result.terminal)
      await publishProviderTerminalResult(db, result.terminal.input, result.terminal.applied);
    if (!scheduled && advanced && r.artifactId && !owner.linked) {
      const next = result.successor;
      bindClaim(async (tx) => {
        if (!next) throw new RetiredOwner();
        const request = next.request;
        await lockLiveProjects(tx, claim.account, [r.projectId]);
        const moved = await lockedCiTask(tx, r.taskId, request.sha);
        const [task] = await tx
          .select({ base: tasks.baseBranch })
          .from(tasks)
          .where(eq(tasks.id, r.taskId));
        if (
          !task ||
          !moved ||
          !isDeepStrictEqual(moved.pin, owner.pin) ||
          !requestsFor(moved, request.sha, task.base).some((candidate) =>
            isDeepStrictEqual(candidate, request),
          )
        )
          throw new RetiredOwner();
        const [pending] = await tx
          .select({ payload: inbox.payload })
          .from(work)
          .innerJoin(inbox, eq(inbox.id, work.inboxId))
          .where(
            and(
              eq(work.id, next.id),
              eq(work.status, "pending"),
              eq(inbox.connectionKey, REQUEST_KEY),
              eq(inbox.occurrenceId, hashTaskStatePayload(request)),
              liveRequestOwnerSql(sql`${inbox}`),
            ),
          )
          .for("share", { noWait: true });
        if (!isDeepStrictEqual(pending?.payload, request)) throw new RetiredOwner();
      });
      await settleResponse(db, async (tx) => {
        await demandPinnedCi(tx, {
          taskId: r.taskId,
          artifactId: r.artifactId ?? undefined,
          sha: status.headSha,
        });
        if (restarting()) await finishRemoteFence(tx, owner.pin);
      });
    }
    return true;
  } catch (error) {
    if (restarting() && committed) throw error;
    const authorityRefused =
      scheduled &&
      ((error instanceof CoverageChangedError && error.mutationUnsent) ||
        error instanceof CredentialKeyRetiredError);
    // A busy refresh fence certifies only the second attempt unsent, not the poll.
    if (
      (!scheduled || !responded) &&
      (restartDeferral(error) ||
        authorityRefused ||
        (scheduled && error instanceof Error && isRuntimeAbsentError(error)))
    ) {
      recordContention(error);
      const restore = async (tx: Tx) => {
        if (!scheduled) await guard(tx);
        const lost = scheduled && (await readerLost(tx, r));
        const [pending] = await tx
          .select({ payload: inbox.payload })
          .from(work)
          .innerJoin(inbox, eq(inbox.id, work.inboxId))
          .where(
            and(owned(), eq(inbox.connectionKey, REQUEST_KEY), liveRequestOwnerSql(sql`${inbox}`)),
          )
          .for("update", { of: work, noWait: true });
        if (!isDeepStrictEqual(pending?.payload, r)) return null;
        if (lost) {
          await tx
            .update(work)
            .set({ claimToken: null, claimUntil: null, dueAt: null })
            .where(owned());
          return null;
        }
        const [restored] = await tx
          .update(work)
          .set({
            // Urgent demand armed during the claim supersedes an expired lease.
            claimToken: sql`case when ${work.dueAt} is null then ${claim.expiredToken}::text end`,
            claimUntil: sql`case when ${work.dueAt} is null then ${claim.expiredUntil}::timestamptz end`,
            dueAt: sql`coalesce(${work.dueAt},${claim.due})`,
          })
          .where(owned())
          .returning({ until: work.claimUntil });
        if (!restored) throw new RetiredOwner();
        return restored.until ? ("deliveryLease" as const) : ("delivery" as const);
      };
      if (!scheduled) {
        await machineTransaction(db, restore);
        return false;
      }
      const lane = await settleResponse(db, restore);
      if (lane) return lane;
      // A displaced binding is not an access hold. Retire it below.
      if (!authorityRefused) return false;
    }
    await settleResponse(db, async (tx) => {
      const lost = scheduled && (await readerLost(tx, r));
      await retireSupersededRequests(
        tx,
        r.taskId,
        scheduled ? { id, inboxId: claim.inboxId, token: claim.token } : undefined,
      );
      const [item] = await tx
        .update(work)
        .set({
          claimToken: null,
          claimUntil: null,
          dueAt: lost
            ? null
            : scheduled
              ? sql`coalesce(${work.dueAt},clock_timestamp()+interval '30 seconds')`
              : sql`clock_timestamp()+interval '30 seconds'`,
        })
        .where(restarting() ? owned() : and(eq(work.id, id), eq(work.claimToken, claim.token)))
        .returning();
      if (item) {
        await tx
          .update(inbox)
          .set({
            accessTarget: sql`jsonb_set(${inbox.accessTarget},'{frozen,status}','"checking"'::jsonb)`,
          })
          .where(eq(inbox.id, item.inboxId));
        await declareTaskEntitySources(tx, r.taskId, ["integration_inbox_deliveries"]);
      }
    });
    if (error instanceof CoverageChangedError) return false;
    throw error;
  }
}
