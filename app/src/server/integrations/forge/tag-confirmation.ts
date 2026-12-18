import { returningForgeDueObservation } from "@/server/git/forge-due-sql";
import {
  runForgeDueUnit,
  forgeDueCall,
  gateForgeDueDemand,
  forgeDueAdmission,
} from "@/server/git/forge-retry";
import {
  repositoryReachAccounts,
  repositoryRuntimeNotHeldSql,
  repositoryRuntimeWait,
} from "@/server/runtime/repository-reach";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { codeOwnershipRecords, forgeTagConfirmations, tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import {
  claimDueRows,
  defineDueClaim,
  completeDueRow,
  type DueWorkJob,
  type DueWorkOutcome,
} from "@/server/scheduler/due-work";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { resolveCodeOwnership } from "../routing/code-ownership";
import type { InboxOccurrence } from "../routing/registry";
import { fullGitShaSchema } from "../routing/registry";
import { eligibleForgeProjects } from "./authority";
import {
  forgeFrozenAuthoritySchema,
  forgePayloadSchema,
  type ForgeFrozenAuthority,
} from "./contracts";
import { defaultForgeClientFactory, type ForgeClientFactory } from "./runtime-client";
import { lockForgeStateProjects } from "./state-facts";

type Confirmation = typeof forgeTagConfirmations.$inferSelect;
export async function armForgeTagConfirmationInTransaction(
  tx: Tx,
  input: { inbox: InboxOccurrence; authority: ForgeFrozenAuthority },
): Promise<void> {
  const payload = forgePayloadSchema.parse(input.inbox.payload);
  if (
    payload.kind !== "tag" ||
    !payload.headSha ||
    payload.tag.length > 512 ||
    /[\x00-\x1f\x7f]/.test(payload.tag)
  )
    return;
  const insert = tx
    .insert(forgeTagConfirmations)
    .values({
      id: ulid(),
      inboxId: input.inbox.id,
      occurrenceKey: JSON.stringify([
        input.inbox.accountId,
        input.inbox.provider,
        input.inbox.connectionKey,
        input.inbox.occurrenceId,
      ]),
      accountId: input.inbox.accountId,
      provider: input.authority.provider,
      authority: input.authority,
      tag: payload.tag,
      objectSha: payload.headSha,
      dueAt: sql`date_trunc('milliseconds', now())`,
    })
    .onConflictDoNothing();
  const [confirmation] = await returningForgeDueObservation(
    insert,
    "forge_tag_confirmations",
    forgeTagConfirmations.id,
  );
  if (confirmation)
    await gateForgeDueDemand(
      tx,
      "forge_tag_confirmations",
      confirmation.id,
      undefined,
      confirmation.observed,
    );
}

/** All provider I/O precedes source/project/job/task fences and the ownership insert. */
async function runForgeTagConfirmationInner(
  db: AppDb,
  row: Confirmation,
  now?: Date,
  clientFactory: ForgeClientFactory = defaultForgeClientFactory,
): Promise<DueWorkOutcome> {
  if (row.outcome) return { next: null };
  const authority = forgeFrozenAuthoritySchema.parse(row.authority);
  let commitSha: string | null = null;
  let moved = false;
  if ((await eligibleForgeProjects(db, authority)).length) {
    const client = await forgeDueCall(
      () => Promise.resolve(clientFactory(db, authority, { deadlineAt: Date.now() + 20_000 })),
      () => false,
    );
    let object: Awaited<ReturnType<typeof client.resolveTagCommit>> | { sha: string };
    let current: Awaited<ReturnType<typeof client.resolveTagCommit>>;
    try {
      object =
        authority.provider === "github"
          ? await forgeDueCall(() => client.resolveTagCommit({ objectSha: row.objectSha }))
          : { sha: row.objectSha };
      current = await forgeDueCall(() => client.resolveTagCommit({ tag: row.tag }));
    } catch (error) {
      const wait = await repositoryRuntimeWait(
        db,
        row.accountId,
        error instanceof Error ? error : null,
        now,
      );
      if (wait) return wait;
      throw error;
    }
    if ("sha" in object && "sha" in current) {
      const expected = fullGitShaSchema.parse(object.sha.toLowerCase());
      const actual = fullGitShaSchema.parse(current.sha.toLowerCase());
      moved = expected !== actual;
      if (!moved) commitSha = actual;
    } else moved = true;
  }
  const applied = await db.transaction(async (tx) => {
    const eligible = await lockForgeStateProjects(tx, authority);
    const [live] = await tx
      .select()
      .from(forgeTagConfirmations)
      .where(eq(forgeTagConfirmations.id, row.id))
      .for("update");
    const at = await dueWorkTime(tx, now);
    if (
      !live ||
      live.claimToken !== row.claimToken ||
      !live.claimUntil ||
      live.claimUntil <= at ||
      live.outcome
    )
      return false;
    let outcome: NonNullable<Confirmation["outcome"]> =
      !eligible.length || !commitSha ? (moved ? "moved" : "revoked") : "unowned";
    let taskId: string | null = null;
    if (eligible.length && commitSha) {
      const input = {
        accountId: authority.accountId,
        provider: authority.provider,
        host: authority.repository.host,
        repoId: authority.repository.id,
        repoUrl: authority.repository.url,
        headSha: commitSha,
        tagName: row.tag,
      };
      let owner = await resolveCodeOwnership(tx, input);
      if (owner.kind === "owner") {
        const [task] = await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(
            and(
              eq(tasks.id, owner.taskId),
              inArray(
                tasks.projectId,
                eligible.map((project) => project.id),
              ),
            ),
          )
          .for(TASK_ROW_LOCK);
        owner = task ? await resolveCodeOwnership(tx, input) : { kind: "none" };
      }
      if (owner.kind === "owner") {
        taskId = owner.taskId;
        await tx
          .insert(codeOwnershipRecords)
          .values({
            accountId: authority.accountId,
            host: authority.repository.host,
            forgeRepoId: authority.repository.id,
            commitSha,
            kind: "tag",
            refName: row.tag,
            taskId,
            evidenceRef: row.id,
          })
          .onConflictDoNothing();
        outcome = "confirmed";
      } else if (owner.kind === "ambiguous") outcome = "ambiguous";
    }
    await tx
      .update(forgeTagConfirmations)
      .set({ outcome, taskId, confirmedSha: commitSha })
      .where(
        and(
          eq(forgeTagConfirmations.id, row.id),
          eq(forgeTagConfirmations.claimToken, row.claimToken ?? ""),
        ),
      );
    return true;
  });
  return applied ? { next: null } : { retryable: "tag_confirmation_lease_lost" };
}
export const forgeTagConfirmationColumns = {
  externalAdmission: (
    db: import("@/server/runtime/session-authority").AppDbOrTx,
    row: Confirmation,
    options: { now: Date },
  ) => forgeDueAdmission(db, "forge_tag_confirmations", row.id, options.now),
  table: forgeTagConfirmations,
  idColumn: forgeTagConfirmations.id,
  dueColumn: forgeTagConfirmations.dueAt,
  claimTokenColumn: forgeTagConfirmations.claimToken,
  claimUntilColumn: forgeTagConfirmations.claimUntil,
  rowLock: "update" as const,
  retryAttemptsColumn: forgeTagConfirmations.retryAttempts,
  retryFirstFailedAtColumn: forgeTagConfirmations.retryFirstFailedAt,
  retryNotBeforeColumn: forgeTagConfirmations.retryNotBefore,
  retryGaveUpAtColumn: forgeTagConfirmations.retryGaveUpAt,
  retryLastErrorColumn: forgeTagConfirmations.retryLastError,
};
export function createForgeTagConfirmationJob(
  db: AppDb,
  clientFactory: ForgeClientFactory = defaultForgeClientFactory,
): DueWorkJob<{ row: Confirmation; now?: Date }> {
  const claim = defineDueClaim({
    ...forgeTagConfirmationColumns,
    name: "forge-tag-confirmation",
    extraPredicate: (now) =>
      repositoryRuntimeNotHeldSql(repositoryReachAccounts.forgeTagConfirmation, now),
  });
  return {
    planCases: () => claim.planCases(),
    name: "forge-tag-confirmation",
    pollMs: 1000,
    concurrency: 2,
    claim: async (connection, { limit, now }) =>
      (await claimDueRows(connection, claim, { limit, now, leaseMs: 90_000 })).map((row) => ({
        row,
        now,
      })),
    run: ({ row, now }) => runForgeTagConfirmation(db, row, now, clientFactory),
    complete: async ({ row, now }, outcome) => {
      if (!row.claimToken) throw new Error("tag_confirmation_claim_missing");
      await completeDueRow(db, {
        ...forgeTagConfirmationColumns,
        id: row.id,
        token: row.claimToken,
        now,
        outcome,
      });
    },
  };
}

export async function runForgeTagConfirmation(
  db: AppDb,
  row: Confirmation,
  now?: Date,
  clientFactory: ForgeClientFactory = defaultForgeClientFactory,
): Promise<DueWorkOutcome> {
  return runForgeDueUnit(
    db,
    "forge_tag_confirmations",
    row.id,
    () => runForgeTagConfirmationInner(db, row, now, clientFactory),
    now,
    { leaseToken: row.claimToken ?? undefined },
  );
}
