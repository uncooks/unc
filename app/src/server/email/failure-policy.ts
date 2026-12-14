import { and, eq, sql } from "drizzle-orm";
import { serverEnv } from "@/env/server";
import { emailOutbox, externalFailureCauses } from "@/server/db/schema";
import {
  externalCauseGate,
  externalCauseKeyPredicate,
  externalCauseBlockedSql,
  externalBlockedWorkSql,
  type ExternalCauseKey,
} from "@/server/external-failure";
import { registerExternalRowOwner } from "@/server/external-failure/row-owner";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
/** Without `backend`, the configured one. */
export function emailFailureKey(backend: string = serverEnv().EMAIL_BACKEND): ExternalCauseKey {
  return {
    accountId: null,
    system: "email",
    scopeKey: `email:${backend}`,
    credentialKey: "none",
    workKind: "email_delivery:sendMail",
  };
}
registerExternalRowOwner({
  kind: "email_delivery",
  table: emailOutbox,
  id: emailOutbox.id,
  ownerKind: "email_outbox",
  error: emailOutbox.retryLastError,
  match: () => eq(emailOutbox.status, "pending"),
  eligible: sql`${emailOutbox.claimToken} IS NULL OR ${emailOutbox.claimUntil} <= clock_timestamp()`,
  settle: {
    status: "failed",
    settledAt: sql`clock_timestamp()`,
    dueAt: null,
    retryGaveUpAt: sql`clock_timestamp()`,
    retryLastError: "external_cause_blocked",
    claimToken: null,
    claimUntil: null,
  },
  reviveEligible: sql`${emailOutbox.html} IS NOT NULL AND ${emailOutbox.textBody} IS NOT NULL AND (${emailOutbox.expiresAt} IS NULL OR ${emailOutbox.expiresAt} > clock_timestamp())`,
  revive: {
    status: "pending",
    settledAt: null,
    dueAt: sql`clock_timestamp()`,
    retryFirstFailedAt: null,
    retryAttempts: 0,
    retryNotBefore: null,
    retryGaveUpAt: null,
    retryLastError: null,
    claimToken: null,
    claimUntil: null,
  },
});
export function gateEmail(
  db: AppDbOrTx,
  row: Pick<typeof emailOutbox.$inferSelect, "id" | "retryFirstFailedAt">,
  now?: Date,
) {
  return externalCauseGate(db, emailFailureKey(), {
    now,
    owner: { workKind: "email_outbox", workId: row.id },
  });
}

/** Early SQL observation only; the send boundary obtains its own fresh admission. */
export function emailExternalObservation(backend?: string) {
  const key = emailFailureKey(backend);
  return sql<boolean>`EXISTS (SELECT 1 FROM ${externalFailureCauses} WHERE ${externalCauseKeyPredicate(key)}
    AND (${externalFailureCauses.firstFailedAt} IS NOT NULL OR ${externalFailureCauses.blockedAt} IS NOT NULL))
    OR ${externalBlockedWorkSql("email_outbox", sql`${emailOutbox.id}`)}`;
}
export function emailExternalSuppressed(backend?: string) {
  return sql<boolean>`${externalCauseBlockedSql(emailFailureKey(backend))} OR ${externalBlockedWorkSql("email_outbox", sql`${emailOutbox.id}`)}`;
}
export async function settleSuppressedEmail(
  db: AppDbOrTx,
  row: Pick<typeof emailOutbox.$inferSelect, "id">,
  now: Date,
) {
  await db.transaction(async (tx) => {
    const [owned] = await tx
      .select()
      .from(emailOutbox)
      .where(
        and(
          eq(emailOutbox.id, row.id),
          eq(emailOutbox.status, "pending"),
          sql`${emailOutbox.claimToken} IS NULL OR ${emailOutbox.claimUntil} <= ${now}::timestamptz`,
        ),
      )
      .for("update", { skipLocked: true });
    if (!owned) return;
    const admission = await gateEmail(tx, owned, now);
    if (admission.blocked)
      await tx
        .update(emailOutbox)
        .set({
          status: "failed",
          settledAt: now,
          dueAt: null,
          claimToken: null,
          claimUntil: null,
          retryFirstFailedAt: admission.firstFailedAt,
          retryGaveUpAt: now,
          retryLastError: "external_cause_blocked",
        })
        .where(eq(emailOutbox.id, owned.id));
  });
}
