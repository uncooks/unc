import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import {
  gateEmail,
  emailExternalObservation,
  emailExternalSuppressed,
  settleSuppressedEmail,
} from "./failure-policy";
import {
  externalFailureReport,
  recordExternalFailure,
  withExternalCause,
} from "@/server/external-failure";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { emailOutbox, type EmailOutboxStatus } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { publicErrorMessage } from "@/server/public-error";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { DueRowColumns, DueWorkOutcome } from "@/server/scheduler/due-work";
import { emailEnabled, getEmailSender } from "./backends";
import { EmailDisabledError } from "./sender";

export const EMAIL_OUTBOX_LEASE_MS = 2 * 60 * 1000;

export type EmailOutboxRow = typeof emailOutbox.$inferSelect;

export const emailOutboxColumns = {
  table: emailOutbox,
  idColumn: emailOutbox.id,
  dueColumn: emailOutbox.dueAt,
  claimTokenColumn: emailOutbox.claimToken,
  claimUntilColumn: emailOutbox.claimUntil,
  retryAttemptsColumn: emailOutbox.retryAttempts,
  retryNotBeforeColumn: emailOutbox.retryNotBefore,
  retryLastErrorColumn: emailOutbox.retryLastError,
  retryFirstFailedAtColumn: emailOutbox.retryFirstFailedAt,
  retryGaveUpAtColumn: emailOutbox.retryGaveUpAt,
  retryExhaustedAssignments: (
    now: Date,
    { externalCauseBlocked }: { externalCauseBlocked: boolean },
  ) => [
    { column: emailOutbox.status, value: sql`'failed'` },
    { column: emailOutbox.settledAt, value: sql`${now}::timestamptz` },
    {
      column: emailOutbox.html,
      value: externalCauseBlocked ? sql`${emailOutbox.html}` : sql`NULL`,
    },
    {
      column: emailOutbox.textBody,
      value: externalCauseBlocked ? sql`${emailOutbox.textBody}` : sql`NULL`,
    },
  ],
  get externalObservation() {
    return emailExternalObservation();
  },
  get externalSuppressed() {
    return emailExternalSuppressed();
  },
  externalSettlement: (db, row, options) => settleSuppressedEmail(db, row, options.now),
  externalAdmission: (db, row, options) => gateEmail(db, row, options.now),
  rowLock: "update",
} satisfies DueRowColumns<typeof emailOutbox>;

export interface EnqueueEmailInput {
  to: string;
  tag: string;
  subject: string;
  html: string;
  text: string;
  /** The row settles as `expired` instead of sending once this passes (e.g. the link's expiry). */
  expiresAt?: Date;
  /** Defaults to `<tag>.<ulid>`. An existing key makes the call a no-op. */
  idempotencyKey?: string;
}

/**
 * Queue one message in the caller's transaction, so it commits or rolls back
 * with the write that caused it. Throws when email is disabled.
 */
export async function enqueueEmail(
  db: AppDbOrTx,
  input: EnqueueEmailInput,
): Promise<{ id: string; idempotencyKey: string }> {
  if (!emailEnabled()) throw new EmailDisabledError();
  const id = ulid();
  const idempotencyKey = input.idempotencyKey ?? `${input.tag}.${id.toLowerCase()}`;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The email outbox is not a task entity.
  const insert = db
    .insert(emailOutbox)
    .values({
      id,
      tag: input.tag,
      toAddress: input.to,
      subject: input.subject,
      html: input.html,
      textBody: input.text,
      idempotencyKey,
      expiresAt: input.expiresAt ?? null,
      dueAt: dbNow(),
    })
    .onConflictDoNothing({ target: emailOutbox.idempotencyKey });
  const inserted = await db.execute<{ id: string; observation: boolean }>(sql`${insert.getSQL()}
    RETURNING ${emailOutbox.id} AS id, (${emailExternalObservation()}) AS observation`);
  const entry = inserted.rows[0];
  if (entry?.observation) {
    // The INSERT observation is not an operation admission and never enters a cache.
    const admission = await gateEmail(db, { id: entry.id, retryFirstFailedAt: null });
    if (admission.blocked) await settleSuppressedEmail(db, entry, admission.now);
    else if (admission.firstFailedAt)
      await db
        .update(emailOutbox)
        .set({
          retryFirstFailedAt: admission.firstFailedAt,
        })
        .where(eq(emailOutbox.id, entry.id));
  }
  if (entry) wakeDueWorkJobs(["email-outbox"]);
  return { id, idempotencyKey };
}

/** Token-fenced terminal write; a replaced or expired claim changes nothing. */
async function settleEmail(
  db: AppDbOrTx,
  row: EmailOutboxRow,
  status: Exclude<EmailOutboxStatus, "pending">,
  preservePayload = false,
): Promise<boolean> {
  if (!row.claimToken) return false;
  const settled = await db
    .update(emailOutbox)
    .set({ status, settledAt: dbNow(), ...(preservePayload ? {} : { html: null, textBody: null }) })
    .where(
      and(
        eq(emailOutbox.id, row.id),
        eq(emailOutbox.claimToken, row.claimToken),
        eq(emailOutbox.status, "pending"),
      ),
    )
    .returning({ id: emailOutbox.id });
  return settled.length > 0;
}

/** One claimed row: expire, send, or report a retryable failure. */
export async function runEmailOutboxRow(
  db: AppDbOrTx,
  row: EmailOutboxRow,
  now?: Date,
): Promise<DueWorkOutcome> {
  if (row.status !== "pending" || row.html === null || row.textBody === null) return { next: null };
  const admission = await gateEmail(db, row, now);
  const at = admission.now;
  if (row.expiresAt && row.expiresAt.getTime() <= at.getTime()) {
    await settleEmail(db, row, "expired");
    return { next: null };
  }
  const html = row.html;
  const textBody = row.textBody;
  if (admission.blocked) {
    await settleEmail(db, row, "failed", true);
    return {
      retryable: "external_cause_blocked",
      external: externalFailureReport(admission, { errorClass: "forbidden" }),
    };
  }
  try {
    await withExternalCause(admission, () =>
      getEmailSender().send({
        to: row.toAddress,
        subject: row.subject,
        html,
        text: textBody,
        tag: row.tag,
        idempotencyKey: row.idempotencyKey,
      }),
    );
  } catch (error) {
    const cause = error instanceof Error ? error : new Error(String(error));
    const external = externalFailureReport(admission, cause);
    if (external.failure.disposition === "unknown")
      external.failure = {
        ...external.failure,
        disposition: "transient",
        errorClass: "transient",
        message: "Email provider temporarily unavailable",
      };
    if (["access", "unit"].includes(external.failure.disposition)) {
      const accepted = await db.transaction(async (tx) => {
        const [owned] = await tx
          .select()
          .from(emailOutbox)
          .where(
            and(
              eq(emailOutbox.id, row.id),
              eq(emailOutbox.claimToken, row.claimToken ?? ""),
              eq(emailOutbox.status, "pending"),
            ),
          )
          .for("update");
        if (!owned) return false;
        const cause = await recordExternalFailure(tx, external, {
          now: at,
          firstFailedAt: external.admission.firstFailedAt,
          owner: { workKind: "email_outbox", workId: owned.id },
        });
        if (cause?.blockedAt)
          external.admission = {
            ...external.admission,
            blocked: true,
            firstFailedAt: cause.firstFailedAt,
          };
        await settleEmail(tx, row, "failed", Boolean(cause?.blockedAt));
        return true;
      });
      if (!accepted) return { next: null };
      console.warn("[email-outbox]", {
        id: row.id,
        tag: row.tag,
        reason: "permanent_failure",
        error: publicErrorMessage(cause),
      });
      return { retryable: external.failure.message, external };
    }
    return { retryable: external.failure.message, external };
  }
  await settleEmail(db, row, "sent");
  return { next: null, externalSuccess: admission };
}
