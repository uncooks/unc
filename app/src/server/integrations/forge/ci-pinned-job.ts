import {
  hintPending,
  proofOwners,
  currentProof,
  coveredScalarClock,
  signedHints,
} from "./ci-gitlab";
import { clearExternalFailureCause } from "@/server/external-failure/cause";
import {
  boundWait,
  busy,
  restartItem,
  type RecoveryGroup,
  lockLiveProjects,
  restarting,
  bindClaim,
  checkClaim,
  machineTransaction,
  settleResponse,
  withForgeOwnerCheck,
  RetiredOwner,
} from "@/server/git/forge-recovery";
import { lockPinnedCiProjection } from "./ci-handoff";
import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { AppDb } from "@/server/db/client";
import { externalFailureBlockedWork, forgeCiHeadStates as heads } from "@/server/db/schema";
import {
  externalCauseGate,
  recordExternalFailure,
  ExternalAdmissionSupersededError,
} from "@/server/external-failure";
import { forgeDueClaimStateSql } from "@/server/git/forge-due-sql";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import {
  deferredRead,
  forgeAuthorityFailureKey,
  gateForgeDueDemand,
  runForgeDueUnit,
} from "@/server/git/forge-retry";
import { lockProjectCoverage } from "@/server/git/remote-connection";
import { pinnedCiProvider } from "@/server/git/remote-credentials";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import { PINNED_GITLAB_CI } from "@/server/runtime/protocol";
import {
  repositoryRuntimeWaitableSql,
  repositoryRuntimeNotHeldSql,
  REPOSITORY_RUNTIME_WAIT_MS,
} from "@/server/runtime/repository-reach";
import { claimDueRows, completeDueRow, type DueWorkOutcome } from "@/server/scheduler/due-work";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { withExpectedLockContention } from "@/server/tracing/expected-contention";
import type { Tx } from "@/server/task-state/tx";
import { isCurrentCiRead } from "./ci-aggregate";
import {
  assertCiRead,
  ciReadFence,
  lockCiReadParticipants,
  type CiReadFence,
} from "./ci-pinned-fence";
import {
  availableCiReaders,
  ciReaderAuthority,
  pinnedMrs,
  pinnedRequests,
  lockedCiOwners,
  type LoopCiReader,
  type PinnedOwner,
} from "./ci-pinned-owners";
import { settledCiHead, terminalCiInventory } from "./ci-loop-heads";
import { settlePinnedCi, type PinnedCiReceiptWriter } from "./ci-pinned-settle";
import {
  CI_PENDING_STALL_MS,
  collectCiInventory,
  forgeCiColumns,
  FORGE_CI_LEASE_MS,
  type ForgeCiHeadState,
  StaleCiRead,
} from "./ci-settle";

type Preflight = "offline" | "access" | "refresh" | "rearm" | "claim" | "scheduled";
const table = "forge_ci_head_states";
export interface Claim {
  row: ForgeCiHeadState;
  due?: Date;
  reader: PinnedOwner["pin"];
  fence: CiReadFence;
  owners: PinnedOwner[];
  /** Readers of a commit no live task owns. Empty whenever a live task owns it. */
  loopReaders: LoopCiReader[];
}

type Participants = Pick<Claim, "owners" | "loopReaders"> & {
  liveWitness: boolean;
  loopWitness: boolean;
};

/** A later webhook can be lost, so a covered commit of a live task is read again. */
const OWNED_SAFETY_READ_MS = 30_000;
/** GitHub can list a new run after its hook. Reads of a covered commit no live
 * task owns wait at least this long, then as long as the demand is old. */
const LOOP_FOLLOW_UP_MIN_MS = 30_000;
/** The last such read falls within this time of the latest demand. */
const LOOP_FOLLOW_UP_WINDOW_MS = 10 * 60_000;

function loopFollowUpEnd(row: ForgeCiHeadState): number {
  return row.updatedAt.getTime() + LOOP_FOLLOW_UP_WINDOW_MS;
}

/** When to read a covered commit again without a new webhook. */
function safetyRead({ row, owners }: Claim, scheduled: boolean, now: Date): Date | null {
  if (owners.length) return scheduled ? new Date(now.getTime() + OWNED_SAFETY_READ_MS) : null;
  // GitLab demand already waits for the pipeline its signed webhook names.
  if (row.provider !== "github") return null;
  const age = now.getTime() - row.updatedAt.getTime();
  const next = now.getTime() + Math.max(LOOP_FOLLOW_UP_MIN_MS, age);
  return next <= loopFollowUpEnd(row) ? new Date(next) : null;
}

export const placementKey = (account: string) => "pinned-ci-placement:" + account;
async function finishPark(tx: Tx, row: ForgeCiHeadState) {
  if (!row.runtimeUnplaceableSince) return;
  // Admission holds this short fence only for its set update. On a
  // concurrent admission offer one locked preflight, not a second read.
  const { rows } = await tx.execute<{ ok: boolean }>(
    sql`select pg_try_advisory_xact_lock(hashtextextended(${placementKey(row.accountId)},0)) ok`,
  );
  const ready = !rows[0]?.ok || (await placeable(tx, row));
  await update(tx, row.id, {
    dueAt: ready ? sql`greatest(clock_timestamp(),retry_not_before)` : null,
  });
}

async function placeable(tx: Tx, row: ForgeCiHeadState) {
  const required = row.provider === "gitlab" ? PINNED_GITLAB_CI : undefined;
  const result = await tx.execute<{ ok: boolean }>(
    sql`SELECT ${repositoryRuntimeWaitableSql(sql`${row.accountId}`, undefined, required)} AS ok`,
  );
  return result.rows[0]?.ok === true;
}

export function ciOperations(owners: PinnedOwner[]) {
  return pinnedMrs(owners).length
    ? ["readCommitChecks", "getPullRequestTarget"]
    : ["readCommitChecks"];
}

export async function readerFor(
  tx: Tx,
  row: ForgeCiHeadState,
  readers: Pick<PinnedOwner, "pin">[],
  operations: string[],
) {
  const pins = new Map(readers.map((o) => [o.pin.remoteId, o.pin]));
  const preferred = [...pins.values()].sort(
    (a, b) => Number(b.projectId === row.projectIds[0]) - Number(a.projectId === row.projectIds[0]),
  );
  for (const pin of preferred) {
    const authority = ciReaderAuthority(pin);
    const blocked = async (op: string) =>
      (await externalCauseGate(tx, forgeAuthorityFailureKey(authority, "forge_ci_read", op)))
        .blocked;
    let eligible = true;
    for (const operation of operations)
      if (await blocked(operation)) {
        eligible = false;
        break;
      }
    if (eligible) return { pin, blocked: false };
  }
  return preferred[0] ? { pin: preferred[0], blocked: true } : null;
}

async function update(tx: Tx, id: string, fields: PgUpdateSetSource<typeof heads>) {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Locked manual CI aggregate scheduling only.
  await tx.update(heads).set(fields).where(eq(heads.id, id));
}

/** Refresh before the generic blocked-work filter, including heads without a due date. */
async function preflight(tx: Tx, id: string, mode: Preflight, now?: Date): Promise<Claim | null> {
  const [sample] = await tx.select().from(heads).where(eq(heads.id, id));
  if (!sample) return null;
  await lockProjectCoverage(tx, sample.accountId, []);
  const { owners, liveWitness, loopReaders, loopWitnesses } = await lockedCiOwners(tx, sample);
  const retained =
    sample.provider === "gitlab" && !liveWitness
      ? (await lockedCiOwners(tx, sample, "retain")).liveWitness
      : false;
  const publish = await lockPinnedCiProjection(tx, [sample]);
  const participants = {
    owners,
    liveWitness: liveWitness || retained,
    loopReaders: retained ? [] : loopReaders,
    loopWitness: !retained && loopWitnesses.length > 0,
  };
  const result = await schedule(tx, sample, participants, mode, now);
  await publish();
  return result;
}

async function schedule(
  tx: Tx,
  sample: ForgeCiHeadState,
  { owners, liveWitness, loopReaders, loopWitness }: Participants,
  mode: Preflight,
  now?: Date,
): Promise<Claim | null> {
  const readers = owners.length ? owners : loopReaders;
  const rearmOnly = mode !== "claim" && mode !== "scheduled";
  const { id } = sample;
  const [row] = await tx
    .select()
    .from(heads)
    .where(eq(heads.id, id))
    .for("update", mode === "access" ? { noWait: true } : { skipLocked: true });
  const at = await dueWorkTime(tx, now);
  if (
    !row ||
    sample.demandRevision !== row.demandRevision ||
    (row.claimUntil && row.claimUntil > at)
  )
    return null;
  if (mode === "access" && row.claimToken) return null;
  const blocked = row.retryLastError === "external_cause_blocked";
  // An eligible attempt can still need a receipt even if another project
  // covered its SHA and MR while this owner's credential lacked access.
  const proofs = row.provider === "gitlab" && owners.length ? await proofOwners(tx, row) : [];
  // A covered sibling can leave a terminal aggregate while another MR is
  // stalled. No automatic rearm may bypass the stop; fresh demand sets dueAt.
  const obsoleteClock = coveredScalarClock(row);
  const terminalInventory = terminalCiInventory(row.inventoryStatus);
  const stopped =
    row.pendingFingerprint === "missing_commit" ||
    (!obsoleteClock &&
      (row.provider === "gitlab" || !terminalInventory) &&
      row.pendingSince !== null &&
      at.getTime() >= row.pendingSince.getTime() + CI_PENDING_STALL_MS);
  if (mode === "access" && blocked && stopped && !row.dueAt) return null;
  const interrupted =
    !stopped &&
    row.provider === "gitlab" &&
    owners.length > 0 &&
    !row.dueAt &&
    !row.claimToken &&
    !row.retryGaveUpAt &&
    !row.runtimeUnplaceableSince &&
    (row.terminalDemand || (await signedHints(tx, row)).length > 0);
  const restored =
    mode === "access" &&
    !row.dueAt &&
    !row.claimToken &&
    !blocked &&
    !row.retryGaveUpAt &&
    !stopped &&
    // A settled commit no live task owns waits for its next webhook.
    (liveWitness || !settledCiHead(row)) &&
    (row.demandRevision !== row.coveredDemandRevision || row.inventoryStatus !== null);
  const outstanding =
    restored ||
    interrupted ||
    (mode === "refresh" &&
      !stopped &&
      !(
        restarting() &&
        !obsoleteClock &&
        row.provider === "gitlab" &&
        row.coveredDemandRevision === row.demandRevision
      ) &&
      !row.retryGaveUpAt &&
      !row.retryNotBefore &&
      owners.length > 0) ||
    (!stopped &&
      !row.retryGaveUpAt &&
      row.coveredDemandRevision === row.demandRevision &&
      terminalInventory &&
      owners.some(
        (o) =>
          (o.attempt !== null &&
            row.pendingAttempts.some((link) => isDeepStrictEqual(link, o.attempt?.link))) ||
          (row.provider === "gitlab" &&
            pinnedRequests(o).some(
              (a) =>
                !proofs.some(
                  (p) =>
                    p.taskId === o.taskId &&
                    p.mr === a.prNumber &&
                    p.requestId === a.refData.providerId &&
                    currentProof(row, p.proof),
                ),
            )),
      ));
  if (!row.dueAt && !row.claimToken && !blocked && !row.runtimeUnplaceableSince && !outstanding)
    return null;
  // A follow-up read can wait for a sleeping runtime longer than it is useful.
  // One that failed is still finished.
  const lapsed =
    settledCiHead(row) && !row.retryFirstFailedAt && at.getTime() > loopFollowUpEnd(row);
  if (!liveWitness && (!loopWitness || lapsed)) {
    if (restarting() && mode !== "scheduled" && mode !== "offline") return null;
    await update(tx, id, {
      dueAt: null,
      eligibleCheckedAt: null,
      runtimeUnplaceableSince: null,
      claimUntil: null,
      claimToken: null,
    });
    return null;
  }
  if (!readers.length && (liveWitness || loopWitness)) {
    if (!row.claimToken && (mode === "access" || (row.runtimeUnplaceableSince && row.dueAt)))
      await update(tx, id, { dueAt: null, eligibleCheckedAt: null });
    else if (row.eligibleCheckedAt) await update(tx, id, { eligibleCheckedAt: null });
    return null;
  }
  const pending = await tx
    .select({ id: externalFailureBlockedWork.causeId })
    .from(externalFailureBlockedWork)
    .where(
      and(
        eq(externalFailureBlockedWork.workKind, table),
        eq(externalFailureBlockedWork.workId, id),
        sql`${externalFailureBlockedWork.unblockPendingAt} is not null`,
      ),
    )
    .limit(1);
  if (pending.length) return null;
  const operations = ciOperations(owners);
  const selected = await readerFor(tx, row, readers, operations);
  if (!selected) return null;
  const reader = selected.pin;
  const authority = ciReaderAuthority(reader);
  const key = forgeAuthorityFailureKey(
    authority,
    "forge_ci_read",
    "readCommitChecks",
  ).credentialKey;
  const changed =
    key !==
    forgeAuthorityFailureKey(row.authority, "forge_ci_read", "readCommitChecks").credentialKey;
  const parked = !!row.runtimeUnplaceableSince;
  if (parked && !(await placeable(tx, row))) {
    if (row.dueAt && !row.claimToken) await update(tx, id, { dueAt: null });
    return null;
  }
  const kinds = operations.map(
    (op) => forgeAuthorityFailureKey(authority, "forge_ci_read", op).workKind,
  );
  const obsolete = await tx
    .delete(externalFailureBlockedWork)
    .where(
      and(
        eq(externalFailureBlockedWork.workKind, table),
        eq(externalFailureBlockedWork.workId, id),
        sql`${externalFailureBlockedWork.causeId} IN (SELECT id FROM external_failure_causes WHERE credential_key <> ${key} OR work_kind NOT IN (${sql.join(
          kinds.map((kind) => sql`${kind}`),
          sql`, `,
        )}) )`,
      ),
    )
    .returning();
  if (selected.blocked) {
    await update(tx, id, {
      authority,
      projectIds: [reader.projectId, ...row.projectIds.filter((p) => p !== reader.projectId)],
    });
    await gateForgeDueDemand(tx, table, id, key, true, undefined, operations);
    return null;
  }
  if (blocked && !changed && !obsolete.length) return null;
  await update(tx, id, {
    authority,
    projectIds: [reader.projectId, ...row.projectIds.filter((p) => p !== reader.projectId)],
    ...(changed ? { eligibleCheckedAt: null } : {}),
    ...(blocked
      ? { retryGaveUpAt: null, retryFirstFailedAt: null, retryLastError: null, retryAttempts: 0 }
      : {}),
    ...(parked || blocked || (outstanding && !row.dueAt)
      ? {
          runtimeUnplaceableSince: null,
          dueAt: row.retryNotBefore && row.retryNotBefore > at ? row.retryNotBefore : at,
        }
      : {}),
  });
  await gateForgeDueDemand(tx, table, id, undefined, undefined, undefined, operations);
  if (row.dueAt || parked || outstanding || blocked || (mode === "offline" && row.claimToken)) {
    const account = sql`${row.accountId}`;
    const required = row.provider === "gitlab" ? PINNED_GITLAB_CI : undefined;
    const wait = await tx.execute<{ held: boolean }>(
      sql`SELECT ${repositoryRuntimeWaitableSql(account, undefined, required)} AND NOT ${repositoryRuntimeNotHeldSql(account, undefined, true, required)} held`,
    );
    if (wait.rows[0]?.held) {
      await update(tx, id, { eligibleCheckedAt: at });
      return null;
    }
  }
  if (rearmOnly) return null;
  // Restart reclaims expired pinned work under the locked, revalidated
  // owner. A lost lease alone is not a failed provider attempt.
  if (restarting() && row.claimToken && row.claimUntil && row.claimUntil <= at) {
    await update(tx, id, { claimToken: null, claimUntil: null, dueAt: row.dueAt ?? at });
  }
  const state = forgeDueClaimStateSql(table, sql`${heads.id}`, now, operations);
  const [claimed] = await claimDueRows(tx, {
    externalSuppressed: sql<boolean>`(${state}) = 2`,
    externalObservation: sql<boolean>`(${state}) > 0`,
    ...forgeCiColumns,
    lockedOwnersChecked: true,
    limit: 1,
    leaseMs: FORGE_CI_LEASE_MS,
    now,
    extraPredicate: eq(heads.id, id),
  });
  return claimed
    ? {
        row: claimed,
        due: row.dueAt ?? at,
        reader,
        owners,
        loopReaders,
        fence: ciReadFence(claimed, owners, loopReaders),
      }
    : null;
}

async function waitForRuntime(db: AppDb, claim: Claim): Promise<DueWorkOutcome> {
  return withForgeOwnerCheck((phase) =>
    machineTransaction(db, async (tx) => {
      await lockProjectCoverage(tx, claim.row.accountId, []);
      const { row } = await assertCiRead(
        tx,
        claim.reader,
        claim.fence,
        undefined,
        undefined,
        phase,
      );
      const canWait = await placeable(tx, row);
      const now = await dueWorkTime(tx);
      await update(tx, row.id, {
        eligibleCheckedAt: canWait ? now : null,
        runtimeUnplaceableSince: canWait ? null : now,
      });
      return {
        next: canWait ? new Date(now.getTime() + REPOSITORY_RUNTIME_WAIT_MS) : null,
        preserveRetry: true,
      };
    }),
  );
}

// A null deadline alone doesn't distinguish a committed verdict from a stopped safety poll.
const coveredReads = new WeakMap<DueWorkOutcome, Claim>();

function readerProjects({ owners, loopReaders }: Claim) {
  return [...owners, ...loopReaders].map((o) => o.pin.projectId);
}

function bindCiClaim(claim: Claim, phase: "reader" | "resume") {
  const { row, fence } = claim;
  bindClaim(async (tx) => {
    const [live] = await tx
      .select({ id: heads.id })
      .from(heads)
      .where(
        and(
          eq(heads.id, row.id),
          eq(heads.accountId, row.accountId),
          eq(heads.headSha, fence.sha),
          eq(heads.claimToken, fence.claimToken),
          sql`${heads.claimUntil}>clock_timestamp()`,
        ),
      );
    if (!live) throw new RetiredOwner();
    // Resumed completion locks projects during release or participant validation.
    // A surviving reader can own fresh demand after another project retires.
    await lockLiveProjects(tx, row.accountId, phase === "reader" ? readerProjects(claim) : []);
  });
}

async function run(
  db: AppDb,
  claim: Claim,
  write: PinnedCiReceiptWriter,
  scheduled = false,
): Promise<DueWorkOutcome> {
  const { row, reader, owners, fence } = claim;
  bindCiClaim(claim, "reader");
  const client = () => pinnedCiProvider(db, reader, fence);
  try {
    const settlement = { covered: false };
    const outcome = await runForgeDueUnit(
      db,
      table,
      row.id,
      async () => {
        try {
          const ready = await withForgeOwnerCheck((phase) =>
            machineTransaction(db, async (tx) => {
              await lockProjectCoverage(tx, row.accountId, []);
              await assertCiRead(tx, reader, fence, undefined, undefined, phase);
              await update(tx, row.id, { eligibleCheckedAt: null });
              return placeable(tx, row);
            }),
          );
          if (!ready) return await waitForRuntime(db, claim);
          const prs = owners.flatMap(pinnedRequests);
          const numbers = pinnedMrs(owners);
          const read = await collectCiInventory(db, row, await client(), numbers, prs);
          const result = await settlePinnedCi(db, claim, read, client, write);
          read.retry?.();
          settlement.covered = result.covered;
          if (
            result.covered &&
            !("retryable" in result.next) &&
            result.next.next === null &&
            read.inventory.status === "ok"
          )
            return {
              ...result.next,
              next: safetyRead(claim, scheduled, await dueWorkTime(db)),
            };
          return result.next;
        } catch (error) {
          if (error instanceof Error && isRuntimeAbsentError(error))
            return waitForRuntime(db, claim);
          if (error instanceof CoverageChangedError || error instanceof StaleCiRead)
            return { next: await dueWorkTime(db), preserveRetry: true };
          throw error;
        }
      },
      undefined,
      { leaseToken: fence.claimToken, pinnedInventory: true },
    );
    if (settlement.covered) coveredReads.set(outcome, claim);
    return outcome;
  } catch (error) {
    if (
      error instanceof ExternalAdmissionSupersededError ||
      error instanceof CoverageChangedError ||
      error instanceof StaleCiRead
    )
      return { next: await dueWorkTime(db), preserveRetry: true };
    throw error;
  }
}

async function releaseCoveredRead(
  tx: Tx,
  claim: Claim,
  outcome: DueWorkOutcome,
  release: "without-deadline" | "with-deadline" = "without-deadline",
) {
  const { row, fence } = claim;
  if (
    coveredReads.get(outcome) !== claim ||
    "retryable" in outcome ||
    (outcome.next !== null) !== (release === "with-deadline") ||
    outcome.preserveRetry ||
    outcome.fenceExternal ||
    outcome.externalSuccess?.observedFailure ||
    outcome.externalSuccesses?.some((a) => a.observedFailure) ||
    row.retryAttempts !== 0 ||
    row.retryFirstFailedAt ||
    row.retryGaveUpAt ||
    row.retryNotBefore ||
    row.retryLastError !== null
  )
    return false;

  const next = outcome.next;
  try {
    if (next) {
      // Only a matching reader may add a new deadline. A non-parked head is
      // active with either the current lease or that deadline.
      const current = await lockCiReadParticipants(tx, claim.reader, fence, "check");
      if (!current?.reader) return false;
    } else {
      await lockLiveProjects(tx, row.accountId, readerProjects(claim));
    }
    // oxlint-disable-next-line unc/no-swallowed-tx-catch -- RetiredOwner signals a missing live project after a successful query. All SQL errors propagate.
  } catch (error) {
    if (!(error instanceof RetiredOwner)) throw error;
    return false;
  }

  // Renewed demand can keep its deadline only with a reader. On loss,
  // fall through to locked participant checks for a surviving sibling.
  const readable =
    next === null && (await availableCiReaders(tx, [claim.reader])).has(claim.reader.remoteId);
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Release only this committed read's live lease.
  const released = await tx
    .update(heads)
    .set({ claimToken: null, claimUntil: null, ...(next ? { dueAt: next } : {}) })
    .where(
      and(
        eq(heads.id, row.id),
        eq(heads.headSha, fence.sha),
        eq(heads.claimToken, fence.claimToken),
        sql`${heads.claimUntil} > clock_timestamp()
        AND ${heads.runtimeUnplaceableSince} IS NULL
        AND ${heads.retryAttempts} = 0 AND ${heads.retryFirstFailedAt} IS NULL
        AND ${heads.retryNotBefore} IS NULL AND ${heads.retryGaveUpAt} IS NULL
        AND ${heads.retryLastError} IS NULL
        AND ((${readable} AND ${heads.demandRevision} > ${fence.demandRevision} AND ${heads.dueAt} IS NOT NULL)
          OR (${heads.demandRevision} = ${fence.demandRevision}
            AND ${heads.observationRevision} = ${fence.observationRevision}
            AND ${eq(heads.authority, row.authority)}
            AND ${heads.coveredDemandRevision} = ${heads.demandRevision}
            AND ${heads.inventoryStatus} IN ('passed','failed','cancelled','empty')
            AND NOT ${heads.terminalDemand} AND ${heads.dueAt} IS NULL
            AND ${heads.pendingAttempts} = '[]'::jsonb
            AND NOT ${hintPending(sql`${heads.id}`)}))`,
      ),
    )
    .returning({ id: heads.id });
  return released.length > 0;
}

async function releaseUnsettled(
  tx: Tx,
  current: ForgeCiHeadState,
  participants: NonNullable<Awaited<ReturnType<typeof lockCiReadParticipants>>>,
  due: Date,
) {
  // A producer joining after the participant snapshot owns its deadline.
  const sampled = current.demandRevision === participants.sample.demandRevision;
  let dueAt: Date | null | undefined;
  if (sampled) {
    if (!participants.readers.length) dueAt = null;
    else if (!current.dueAt && !current.runtimeUnplaceableSince) dueAt = due;
  }
  await update(tx, current.id, { claimToken: null, claimUntil: null, dueAt });
  if (sampled && participants.readers.length) await finishPark(tx, current);
}

async function complete(
  tx: Tx,
  claim: Claim,
  outcome: DueWorkOutcome,
  phase: "reader" | "resume" = "reader",
) {
  const { row, reader, fence } = claim;
  await lockProjectCoverage(tx, row.accountId, []);
  if (await releaseCoveredRead(tx, claim, outcome)) return true;
  // Successful operations can clear an external episode even on a retry-preserving
  // outcome. On authority loss, discard accounting and keep committed inventory and verdicts.
  const participants = await lockCiReadParticipants(tx, reader, fence, phase);
  if (!participants) return false;
  const readerless = !participants.readers.length;
  if (!participants.reader)
    outcome = { next: readerless ? null : await dueWorkTime(tx), preserveRetry: true };
  const publish = await lockPinnedCiProjection(tx, [participants.sample]);
  const [current] = await tx.select().from(heads).where(eq(heads.id, row.id)).for("update");
  if (!current || current.claimToken !== row.claimToken) return false;
  if (restarting() && (!current.claimUntil || current.claimUntil <= (await dueWorkTime(tx))))
    return false;
  const now = await dueWorkTime(tx);
  if (!isCurrentCiRead(current, row, now) || !isDeepStrictEqual(row.authority, current.authority)) {
    if (
      !restarting() &&
      current.claimUntil &&
      current.claimUntil > now &&
      "retryable" in outcome &&
      outcome.external?.failure.disposition === "access" &&
      outcome.external.admission.key.credentialKey !==
        forgeAuthorityFailureKey(current.authority, "forge_ci_read", "readCommitChecks")
          .credentialKey
    )
      await recordExternalFailure(tx, outcome.external);
    await releaseUnsettled(tx, current, participants, now);
    await publish();
    return false;
  }
  const settled = await completeDueRow(tx, {
    ...forgeCiColumns,
    id: row.id,
    token: row.claimToken ?? "",
    outcome,
  });
  if (readerless) await update(tx, row.id, { dueAt: null });
  else await finishPark(tx, current);
  await publish();
  return settled && ("retryable" in outcome || !outcome.preserveRetry);
}

async function restoreDemand(
  db: AppDb,
  { row, fence, due, reader }: Claim,
  outcome: DueWorkOutcome,
  scheduled: boolean,
) {
  const prior = outcome.externalSuccesses?.filter((a) => a.observedFailure) ?? [];
  if (prior.length)
    await settleResponse(db, async (tx) => {
      await lockProjectCoverage(tx, row.accountId, []);
      try {
        await assertCiRead(tx, reader, fence);
      } catch (error) {
        if (error instanceof CoverageChangedError) return;
        throw error;
      }
      for (const admission of prior) await clearExternalFailureCause(tx, admission);
    });
  const restore = async (tx: Tx) => {
    if (!scheduled) await checkClaim(tx);
    // A certified unsent restart only returns the leased deadline. Taking
    // the contested credential lock here would strand the claim. The next
    // claim selects and verifies the reader before any provider operation.
    const unsent = !scheduled && restarting() && !outcome.externalSuccesses?.length;
    if (!unsent) await lockProjectCoverage(tx, row.accountId, []);
    const participants = unsent ? null : await lockCiReadParticipants(tx, reader, fence);
    if (!unsent && !participants) return;
    const publish = await lockPinnedCiProjection(tx, [participants?.sample ?? row]);
    const [current] = await tx
      .select()
      .from(heads)
      .where(eq(heads.id, row.id))
      .for("update", { noWait: true });
    if (
      !current ||
      current.claimToken !== fence.claimToken ||
      !current.claimUntil ||
      current.claimUntil <= (await dueWorkTime(tx)) ||
      current.headSha !== row.headSha ||
      (current.demandRevision === fence.demandRevision &&
        !isDeepStrictEqual(row.authority, current.authority))
    )
      return;
    if (participants)
      await releaseUnsettled(tx, current, participants, due ?? (await dueWorkTime(tx)));
    else
      await update(tx, current.id, {
        claimToken: null,
        claimUntil: null,
        dueAt:
          current.dueAt ??
          (current.demandRevision === fence.demandRevision && !current.runtimeUnplaceableSince
            ? (due ?? (await dueWorkTime(tx)))
            : null),
      });
    await publish();
  };
  // A reconnect snapshot can hold the PR task through both the read and release.
  // The scheduler retries just this transaction under the original CI claim.
  if (scheduled) await settleResponse(db, restore);
  else await machineTransaction(db, restore);
}

/** @public Disposable, exclusively owned lane. Not registered with the live scheduler. */
export function pinnedCiJob(db: AppDb, write: PinnedCiReceiptWriter) {
  async function finishClaim(claim: Claim, outcome: DueWorkOutcome, scheduled: boolean) {
    if (deferredRead.has(outcome)) {
      await restoreDemand(db, claim, outcome, scheduled);
      return false;
    }
    if (
      scheduled &&
      coveredReads.get(outcome) === claim &&
      !("retryable" in outcome) &&
      outcome.next &&
      (await settleResponse(db, async (tx) => {
        await lockProjectCoverage(tx, claim.row.accountId, []);
        return releaseCoveredRead(tx, claim, outcome, "with-deadline");
      }))
    )
      return true;
    return settleResponse(db, (tx) => complete(tx, claim, outcome));
  }
  return {
    refresh: (id: string) => machineTransaction(db, (tx) => preflight(tx, id, "refresh")),
    rearm: (id: string) => db.transaction((tx) => preflight(tx, id, "rearm")),
    access: (tx: Tx, id: string) => preflight(tx, id, "access"),
    offline: (id: string) => machineTransaction(db, (tx) => preflight(tx, id, "offline")),
    scheduledClaim: (id: string) => machineTransaction(db, (tx) => preflight(tx, id, "scheduled")),
    claim: (id: string, now?: Date) =>
      machineTransaction(db, (tx) => preflight(tx, id, "claim", now)),
    run: (claim: Claim, scheduled = false) => run(db, claim, write, scheduled),
    scheduledComplete: (claim: Claim, outcome: DueWorkOutcome) => finishClaim(claim, outcome, true),
    async complete(claim: Claim, outcome: DueWorkOutcome, group?: RecoveryGroup) {
      if (
        deferredRead.has(outcome) ||
        !group ||
        restarting() ||
        coveredReads.get(outcome) !== claim
      ) {
        await finishClaim(claim, outcome, false);
        return;
      }

      // Ordinary polling owns the first attempt. On contention the pass keeps
      // the committed response and joins its lease-fenced release after deliveries.
      try {
        await withExpectedLockContention(() =>
          db.transaction(async (tx) => {
            await boundWait(tx);
            await complete(tx, claim, outcome);
          }),
        );
      } catch (error) {
        if (!busy(error)) throw error;
        await restartItem(async () => {
          bindCiClaim(claim, "resume");
          await settleResponse(db, (tx) => complete(tx, claim, outcome, "resume"));
        }, group);
      }
    },
  };
}

export async function recheckCiAccess(tx: Tx, id: string) {
  await preflight(tx, id, "access");
}
