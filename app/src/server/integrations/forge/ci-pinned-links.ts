import { and, eq, isNotNull, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import {
  accounts,
  forgeCiHeadStates as heads,
  externalFailureBlockedWork as links,
  externalFailureCauses as causes,
} from "@/server/db/schema";
import { busy, retired } from "@/server/git/forge-recovery";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { lockProjectCoverage } from "@/server/git/remote-connection";
import { forgeAuthorityFailureKey, forgeDueAdmission } from "@/server/git/forge-retry";
import {
  markUnblockPending,
  type BlockedExternalWork,
  type ExternalCause,
} from "@/server/external-failure";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { lockPinnedCiProjection } from "./ci-handoff";
import { ciReaderAuthority, lockedCiOwners } from "./ci-pinned-owners";
import { readerFor, ciOperations } from "./ci-pinned-job";

const table = "forge_ci_head_states";
type Head = typeof heads.$inferSelect;
function matches(authority: Head["authority"], cause: ExternalCause) {
  const operation = cause.workKind.split(":")[1];
  if (!operation) return false;
  const key = forgeAuthorityFailureKey(authority, "forge_ci_read", operation);
  return (
    key.accountId === cause.accountId &&
    key.system === cause.system &&
    key.scopeKey === cause.scopeKey &&
    key.workKind === cause.workKind &&
    key.credentialKey === cause.credentialKey
  );
}

// A busy witness rolls back only the owner-prefix savepoint. The parent
// cause reset and other heads sharing the credential can proceed.
export async function pinnedHead(tx: AppDbOrTx, id: string, projection = false) {
  if ("$client" in tx) throw Error("Pinned CI requires a transaction");
  try {
    return await tx.transaction(async (child) => {
      const [sample] = await child.select().from(heads).where(eq(heads.id, id));
      if (!sample) return null;
      await lockProjectCoverage(child, sample.accountId, [], { nonWaiting: true });
      // Coverage holds the account. A disappearing project invalidates the
      // candidate set. Witnesses on surviving sibling projects remain valid.
      const { owners, liveWitness, loopReaders, loopWitnesses } = await lockedCiOwners(
        child,
        sample,
        "retain",
      ).catch((error: Error) => {
        if (retired(error)) throw new RowLockBusyError("CI participants changed");
        throw error;
      });
      const witnessed = liveWitness || loopWitnesses.length > 0;
      const publish =
        projection && witnessed ? await lockPinnedCiProjection(tx, [sample]) : undefined;
      const [head] = await child
        .select()
        .from(heads)
        .where(eq(heads.id, id))
        .for("update", { noWait: true });
      if (!head) return null;
      if (!isDeepStrictEqual(sample, head)) throw new RowLockBusyError("CI owner changed");
      if (!witnessed) return null;
      return { head, owners, readers: owners.length ? owners : loopReaders, publish };
    });
  } catch (error) {
    if (busy(error)) return "busy" as const;
    if (retired(error)) return null;
    throw error;
  }
}

export async function protectPinnedLink(tx: Tx, id: string, cause: ExternalCause) {
  const current = await pinnedHead(tx, id);
  if (current === "busy") return true;
  return !!current && matches(current.head.authority, cause);
}

export async function pinnedProjectCauses(tx: Tx, account: string, project: string) {
  const blocked = await tx
    .select({ cause: causes, head: heads })
    .from(links)
    .innerJoin(causes, eq(causes.id, links.causeId))
    .innerJoin(
      accounts,
      and(eq(accounts.id, causes.accountId), sql`${accounts.deletionStartedAt} is null`),
    )
    .innerJoin(heads, and(eq(links.workKind, table), sql`${heads.id}::text=${links.workId}`))
    .where(
      and(
        eq(causes.accountId, account),
        eq(heads.accountId, account),
        isNotNull(causes.blockedAt),
        sql`${project} = ANY(${heads.projectIds})`,
      ),
    );
  const result = new Set<string>();
  for (const { head, cause } of blocked) {
    if (!matches(head.authority, cause)) continue;
    const current = await lockedCiOwners(tx, head, "status");
    if (
      ciOperations(current.owners).some((op) => cause.workKind === "forge_ci_read:" + op) &&
      [...current.owners, ...current.loopReaders].some(
        (o) => o.pin.projectId === project && matches(ciReaderAuthority(o.pin), cause),
      )
    )
      result.add(cause.id);
  }
  return [...result];
}

export async function resumePinned(tx: AppDbOrTx, link: BlockedExternalWork) {
  if ("$client" in tx) throw Error("Pinned Retry requires a transaction");
  const current = await pinnedHead(tx, link.workId, true);
  if (!current) return;
  if (current === "busy") return markUnblockPending(tx, [link]);
  const { head, owners, readers, publish } = current;
  const [cause] = await tx.select().from(causes).where(eq(causes.id, link.causeId));
  if (!cause || cause.blockedAt || !matches(head.authority, cause)) return;
  const now = await dueWorkTime(tx);
  if (head.claimUntil && head.claimUntil > now) return markUnblockPending(tx, [link]);
  if (
    head.retryLastError !== "external_cause_blocked" &&
    !(
      head.dueAt &&
      head.retryFirstFailedAt &&
      cause.resetAt &&
      head.retryFirstFailedAt <= cause.resetAt
    )
  )
    return;
  const ops = ciOperations(owners);
  const selected = await readerFor(tx, head, readers, ops);
  if (!selected) return markUnblockPending(tx, [link]);
  const pin = selected.pin;
  const authority = ciReaderAuthority(pin);
  const credential = forgeAuthorityFailureKey(
    authority,
    "forge_ci_read",
    ops[0] ?? "readCommitChecks",
  ).credentialKey;
  // Do not seed a new credential's episode with the previous reader's failure.
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The pinned owner and all affected cards are locked through re-admission.
  await tx
    .update(heads)
    .set({
      authority,
      projectIds: [pin.projectId, ...head.projectIds.filter((id) => id !== pin.projectId)],
      retryFirstFailedAt: null,
      retryAttempts: 0,
      eligibleCheckedAt: null,
      runtimeUnplaceableSince: null,
      // An old verdict does not answer a Retry, so the claim must not take this
      // read of an unowned commit for a late follow-up.
      ...(owners.length ? {} : { coveredDemandRevision: null }),
    })
    .where(eq(heads.id, head.id));
  let blocked = false,
    first: Date | null = null;
  for (const op of ops) {
    const admission = await forgeDueAdmission(tx, table, head.id, now, op, credential);
    if (!admission || admission.key.credentialKey !== credential)
      throw Error("Pinned CI admission changed");
    blocked ||= admission.blocked;
    if (admission.firstFailedAt && (!first || admission.firstFailedAt < first))
      first = admission.firstFailedAt;
  }
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Re-admitted work publishes its exact projection in this transaction.
  await tx
    .update(heads)
    .set({
      dueAt: blocked ? null : now,
      claimToken: null,
      claimUntil: null,
      retryLastError: blocked ? "external_cause_blocked" : null,
      retryGaveUpAt: blocked ? now : null,
      retryFirstFailedAt: first,
      retryNotBefore: null,
    })
    .where(eq(heads.id, head.id));
  await publish?.();
}
