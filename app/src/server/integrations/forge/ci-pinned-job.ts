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
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import {
  forgeAuthorityFailureKey,
  gateForgeDueDemand,
  runForgeDueUnit,
} from "@/server/git/forge-retry";
import { lockRemoteCoverage } from "@/server/git/remote-connection";
import { pinnedCiProvider } from "@/server/git/remote-credentials";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import { GITLAB_CI_EMPTY_PROOF } from "@/server/runtime/protocol";
import {
  repositoryRuntimeWaitableSql,
  REPOSITORY_RUNTIME_WAIT_MS,
} from "@/server/runtime/repository-reach";
import { claimDueRows, completeDueRow, type DueWorkOutcome } from "@/server/scheduler/due-work";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { Tx } from "@/server/task-state/tx";
import { isCurrentCiRead } from "./ci-aggregate";
import { assertCiRead, ciReadFence, type CiReadFence } from "./ci-pinned-fence";
import { ciReaderAuthority, lockedCiOwners, type PinnedOwner } from "./ci-pinned-owners";
import { settlePinnedCi, type PinnedCiReceiptWriter } from "./ci-pinned-settle";
import {
  collectCiInventory,
  forgeCiColumns,
  FORGE_CI_LEASE_MS,
  type ForgeCiHeadState,
  StaleCiRead,
} from "./ci-settle";

const table = "forge_ci_head_states";
export interface Claim {
  row: ForgeCiHeadState;
  reader: PinnedOwner["pin"];
  fence: CiReadFence;
  owners: PinnedOwner[];
}

async function placeable(tx: Tx, row: ForgeCiHeadState) {
  const required = row.provider === "gitlab" ? GITLAB_CI_EMPTY_PROOF : undefined;
  const result = await tx.execute<{ ok: boolean }>(
    sql`SELECT ${repositoryRuntimeWaitableSql(sql`${row.accountId}`, undefined, required)} AS ok`,
  );
  return result.rows[0]?.ok === true;
}

async function readerFor(tx: Tx, row: ForgeCiHeadState, owners: PinnedOwner[]) {
  const pins = new Map(owners.map((o) => [o.pin.remoteId, o.pin]));
  const preferred = [...pins.values()].sort(
    (a, b) => Number(b.projectId === row.projectIds[0]) - Number(a.projectId === row.projectIds[0]),
  );
  for (const pin of preferred) {
    const authority = ciReaderAuthority(pin);
    const blocked = async (op: string) =>
      (await externalCauseGate(tx, forgeAuthorityFailureKey(authority, "forge_ci_read", op)))
        .blocked;
    if (!(await blocked("readCommitChecks")) && !(await blocked("getPullRequestTarget")))
      return pin;
  }
  return null;
}

async function update(tx: Tx, id: string, fields: PgUpdateSetSource<typeof heads>) {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Locked manual CI aggregate scheduling only.
  await tx.update(heads).set(fields).where(eq(heads.id, id));
}

/** Refresh before the generic blocked-work filter, including heads without a due date. */
async function preflight(
  tx: Tx,
  id: string,
  rearmOnly: boolean,
  now?: Date,
): Promise<Claim | null> {
  const [sample] = await tx.select().from(heads).where(eq(heads.id, id));
  if (!sample) return null;
  await lockRemoteCoverage(tx, sample.accountId);
  const { owners, liveWitness } = await lockedCiOwners(tx, sample);
  const [row] = await tx
    .select()
    .from(heads)
    .where(eq(heads.id, id))
    .for("update", { skipLocked: true });
  const at = await dueWorkTime(tx, now);
  if (
    !row ||
    sample.demandRevision !== row.demandRevision ||
    (row.claimUntil && row.claimUntil > at)
  )
    return null;
  const blocked = row.retryLastError === "external_cause_blocked";
  if (!row.dueAt && !row.claimToken && !blocked && !row.runtimeUnplaceableSince) return null;
  if (!owners.length && liveWitness) {
    // Preserve the existing deadline, expired lease or park for a later reader.
    if (row.eligibleCheckedAt) await update(tx, id, { eligibleCheckedAt: null });
    return null;
  }
  if (!liveWitness) {
    await update(tx, id, {
      dueAt: null,
      eligibleCheckedAt: null,
      runtimeUnplaceableSince: null,
      claimUntil: null,
      claimToken: null,
    });
    return null;
  }
  const reader = await readerFor(tx, row, owners);
  if (!reader) {
    await gateForgeDueDemand(tx, table, id, undefined, true);
    return null;
  }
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
  if (parked && !(await placeable(tx, row))) return null;
  if (blocked && !changed) return null;
  await tx
    .delete(externalFailureBlockedWork)
    .where(
      and(
        eq(externalFailureBlockedWork.workKind, table),
        eq(externalFailureBlockedWork.workId, id),
        sql`${externalFailureBlockedWork.causeId} IN (SELECT id FROM external_failure_causes WHERE credential_key <> ${key})`,
      ),
    );
  await update(tx, id, {
    authority,
    projectIds: [reader.projectId, ...row.projectIds.filter((p) => p !== reader.projectId)],
    ...(changed ? { eligibleCheckedAt: null } : {}),
    ...(blocked
      ? { retryGaveUpAt: null, retryFirstFailedAt: null, retryLastError: null, retryAttempts: 0 }
      : {}),
    ...(parked || blocked ? { runtimeUnplaceableSince: null, dueAt: at } : {}),
  });
  await gateForgeDueDemand(tx, table, id);
  if (rearmOnly) return null;
  const [claimed] = await claimDueRows(tx, {
    ...forgeCiColumns,
    lockedOwnersChecked: true,
    limit: 1,
    leaseMs: FORGE_CI_LEASE_MS,
    now,
    extraPredicate: eq(heads.id, id),
  });
  return claimed ? { row: claimed, reader, owners, fence: ciReadFence(claimed, owners) } : null;
}

async function waitForRuntime(db: AppDb, claim: Claim): Promise<DueWorkOutcome> {
  return db.transaction(async (tx) => {
    await lockRemoteCoverage(tx, claim.row.accountId);
    const { row } = await assertCiRead(tx, claim.reader, claim.fence);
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
  });
}

async function run(db: AppDb, claim: Claim, write: PinnedCiReceiptWriter): Promise<DueWorkOutcome> {
  const { row, reader, owners, fence } = claim;
  const client = () => pinnedCiProvider(db, reader, fence);
  try {
    return await runForgeDueUnit(
      db,
      table,
      row.id,
      async () => {
        try {
          const ready = await db.transaction(async (tx) => {
            await lockRemoteCoverage(tx, row.accountId);
            await assertCiRead(tx, reader, fence);
            await update(tx, row.id, { eligibleCheckedAt: null });
            return placeable(tx, row);
          });
          if (!ready) return await waitForRuntime(db, claim);
          const prs = owners.flatMap((o) => o.prs);
          const numbers =
            row.provider === "gitlab"
              ? [...new Set(prs.flatMap((a) => (a.prNumber ? [a.prNumber] : [])))].sort(
                  (a, b) => a - b,
                )
              : [];
          const read = await collectCiInventory(db, row, await client(), numbers, prs);
          return await settlePinnedCi(db, claim, read, client, write);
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

async function complete(tx: Tx, { row }: Claim, outcome: DueWorkOutcome) {
  const [current] = await tx.select().from(heads).where(eq(heads.id, row.id)).for("update");
  if (!current || current.claimToken !== row.claimToken) return;
  const now = await dueWorkTime(tx);
  if (!isCurrentCiRead(current, row, now) || !isDeepStrictEqual(row.authority, current.authority)) {
    if (
      current.claimUntil &&
      current.claimUntil > now &&
      "retryable" in outcome &&
      outcome.external?.failure.disposition === "access" &&
      outcome.external.admission.key.credentialKey !==
        forgeAuthorityFailureKey(current.authority, "forge_ci_read", "readCommitChecks")
          .credentialKey
    )
      await recordExternalFailure(tx, outcome.external);
    await update(tx, row.id, {
      claimToken: null,
      claimUntil: null,
      ...(!current.dueAt && !current.runtimeUnplaceableSince ? { dueAt: now } : {}),
    });
    return;
  }
  await completeDueRow(tx, { ...forgeCiColumns, id: row.id, token: row.claimToken ?? "", outcome });
  if (current.runtimeUnplaceableSince) await update(tx, row.id, { dueAt: null });
}

/** @public Disposable, exclusively owned lane. Not registered with the live scheduler. */
export function pinnedCiJob(db: AppDb, write: PinnedCiReceiptWriter) {
  return {
    rearm: (id: string) => db.transaction((tx) => preflight(tx, id, true)),
    claim: (id: string, now?: Date) => db.transaction((tx) => preflight(tx, id, false, now)),
    run: (claim: Claim) => run(db, claim, write),
    complete: (claim: Claim, outcome: DueWorkOutcome) =>
      db.transaction((tx) => complete(tx, claim, outcome)),
  };
}
