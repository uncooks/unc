import { POST as signupWithInvitation } from "@/app/api/invitations/[token]/sign-up/route";
import * as dueWorkPoke from "@/server/scheduler/due-work-poke";
import nodemailer from "nodemailer";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import { ulid } from "ulid";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { gateEmail, emailFailureKey } from "@/server/email/failure-policy";
import net from "node:net";
import type { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetServerEnvCache } from "@/env/server";
import { getAuth, resetAuthForTests } from "@/server/auth/auth";
import { manualSignUp } from "@/server/auth/manual-signup";
import {
  credentialAccounts,
  emailOutbox,
  externalFailureCauses,
  externalFailureBlockedWork,
  invitations,
  users,
} from "@/server/db/schema";
import {
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
  clearExternalFailureCauses,
} from "@/server/external-failure";
import { decodeJwt, SignJWT } from "jose";
import {
  assertEmailBackend,
  clearSentEmails,
  emailEnabled,
  getEmailSender,
  readSentEmails,
  registerEmailBackend,
  resetEmailSendersForTests,
  SMTP_SEND_TIMEOUT_MS,
} from "@/server/email/backends";
import { renderEmail } from "@/server/email/layout";
import { EMAIL_OUTBOX_LEASE_MS, enqueueEmail, runEmailOutboxRow } from "@/server/email/outbox";
import { EmailDisabledError, EmailSendError, type EmailMessage } from "@/server/email/sender";
import { accountLogoUrl, invitationEmail } from "@/server/email/templates";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { runTasklessExpiry } from "@/server/scheduler/taskless-expiry";
import { createEmailOutboxJob } from "@/server/scheduler/due-work-jobs";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import {
  createTestDatabase,
  destroyTestDatabase,
  instrumentPgliteStatements,
  type TestDb,
} from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

vi.mock("@/server/scheduler/due-work-poke", { spy: true });

const templateFailure = vi.hoisted(() => ({ fail: false }));

vi.mock("@/server/email/templates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/email/templates")>();
  const failing = () => {
    if (templateFailure.fail) throw new Error("template failed");
  };
  return {
    ...actual,
    invitationEmail: (input: Parameters<typeof actual.invitationEmail>[0]) => {
      failing();
      return actual.invitationEmail(input);
    },
    verificationEmail: (input: Parameters<typeof actual.verificationEmail>[0]) => {
      failing();
      return actual.verificationEmail(input);
    },
  };
});

const ORIGIN = "https://unc.example.com";
const LOGO = "/api/images/7f3c9a1e-1111-4222-8333-944455556666.png";

function useEmailEnv(backend: string, extra: Record<string, string> = {}): void {
  vi.stubEnv("EMAIL_BACKEND", backend);
  vi.stubEnv("EMAIL_FROM", "unc <unc@example.com>");
  for (const [key, value] of Object.entries(extra)) vi.stubEnv(key, value);
  resetServerEnvCache();
  resetEmailSendersForTests();
  resetAuthForTests();
  clearSentEmails();
}

const message: EmailMessage = {
  to: "ada@example.com",
  subject: "Hello",
  html: "<p>Hello</p>",
  text: "Hello",
  tag: "test",
  idempotencyKey: "test.key",
};

afterEach(() => {
  vi.unstubAllEnvs();
  resetServerEnvCache();
  resetEmailSendersForTests();
  resetAuthForTests();
  templateFailure.fail = false;
});

describe("renderEmail", () => {
  it("fills every reference slot in HTML and the plain-text alternative", () => {
    const { html, text } = renderEmail(
      {
        preheader: "Maria invited you. The link expires in 7 days.",
        account: { name: "acme", logoUrl: `${ORIGIN}${LOGO}` },
        heading: "Join <acme> on unc",
        paragraphs: ["Maria invited you to the **acme** account.", "Second & last."],
        details: [
          { label: "Account", value: "acme" },
          { label: "Role", value: "Member" },
        ],
        action: { label: "Accept invitation", url: `${ORIGIN}/invitations/tok?a=1&b=2` },
      },
      ORIGIN,
    );
    expect(html).toContain(">Maria invited you. The link expires in 7 days.</div>");
    expect(html).toContain(`src="${ORIGIN}/email/wordmark-light.png"`);
    expect(html).toContain(`src="${ORIGIN}/email/wordmark-dark.png"`);
    expect(html).toContain(`src="${ORIGIN}${LOGO}"`);
    expect(html).toContain("Join &lt;acme&gt; on unc");
    expect(html).not.toContain("<acme>");
    expect(html).toContain("the <strong>acme</strong> account.");
    expect(html).toContain("Second &amp; last.");
    expect(html).toContain(">Role</td>");
    expect(html).toContain(">Member</td>");
    expect(
      html.match(/href="https:\/\/unc\.example\.com\/invitations\/tok\?a=1&amp;b=2"/g),
    ).toHaveLength(2);
    expect(html).toContain("Or paste this link into your browser:");
    expect(html).toContain("Not expecting this? Ignore it.");
    expect(html).toContain(`Sent by <a href="${ORIGIN}" class="t3"`);
    expect(html).toContain("@media (prefers-color-scheme: dark)");
    expect(html).toContain(".wm-dark { display: block !important;");
    expect(html).toContain("font: 600 20px/28px -apple-system, system-ui, &quot;Segoe UI&quot;");
    expect(html).not.toContain("var(--");
    expect(text).toBe(
      [
        "Join <acme> on unc",
        "Maria invited you to the acme account.",
        "Second & last.",
        "Account: acme\nRole: Member",
        `Accept invitation: ${ORIGIN}/invitations/tok?a=1&b=2`,
        "--\nNot expecting this? Ignore it.\nSent by unc.example.com",
      ].join("\n\n") + "\n",
    );
  });

  it("falls back to the account name and omits optional slots", () => {
    const { html, text } = renderEmail(
      { preheader: "p", account: { name: "acme" }, heading: "Hi", paragraphs: ["Body"] },
      ORIGIN,
    );
    expect(html).toMatch(/<span class="t2"[^>]*>acme<\/span>/);
    expect(html).not.toContain("Or paste this link");
    expect(html).not.toContain(">Account</td>");
    expect(text).toBe(
      "Hi\n\nBody\n\n--\nNot expecting this? Ignore it.\nSent by unc.example.com\n",
    );
  });

  it("uses only owner-image PNG paths as the account logo", () => {
    expect(accountLogoUrl(LOGO, ORIGIN)).toBe(`${ORIGIN}${LOGO}`);
    expect(accountLogoUrl("https://cdn.example.com/logo.svg", ORIGIN)).toBeNull();
    expect(accountLogoUrl(null, ORIGIN)).toBeNull();
  });
});

describe("email backends", () => {
  it("destroys the active SMTP socket when the overall send deadline expires", async () => {
    const smtp = await fakeSmtpServer({ holdDataAck: true });
    const factory = vi.spyOn(nodemailer, "createTransport");
    const successfulSend = vi.fn();
    const smtpCompleted = Promise.withResolvers<Error | null>();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Forward with each concrete transport receiver.
    const send = SMTPTransport.prototype.send;
    const sendSpy = vi.spyOn(SMTPTransport.prototype, "send");
    sendSpy.mockImplementation(function (this: SMTPTransport, mail, callback) {
      send.call(this, mail, (error, info) => {
        smtpCompleted.resolve(error ?? null);
        callback(error, info);
      });
    });
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      useEmailEnv("smtp", {
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(smtp.port),
        SMTP_SECURE: "false",
      });
      const pending = getEmailSender().send(message).then(successfulSend);
      const rejected = expect(pending).rejects.toMatchObject({
        name: "EmailSendError",
        message: `SMTP sendMail exceeded ${String(SMTP_SEND_TIMEOUT_MS)}ms`,
      });
      await smtp.dataReceived;
      await vi.advanceTimersByTimeAsync(SMTP_SEND_TIMEOUT_MS);
      await rejected;
      await smtp.clientClosed;
      await expect(smtpCompleted.promise).resolves.toBeInstanceOf(Error);
      expect(smtp.acknowledgeData()).toBe(false);
      expect(successfulSend).not.toHaveBeenCalled();
      expect(smtp.messages).toHaveLength(1);
      expect(factory).toHaveBeenCalledWith(
        expect.objectContaining({
          dnsTimeout: 5_000,
          connectionTimeout: 30_000,
          greetingTimeout: 30_000,
          socketTimeout: 60_000,
        }),
      );
    } finally {
      factory.mockRestore();
      sendSpy.mockRestore();
      vi.useRealTimers();
      await smtp.close();
    }
  });

  it("none disables email and fails every send", async () => {
    useEmailEnv("none");
    expect(emailEnabled()).toBe(false);
    await expect(getEmailSender().send(message)).rejects.toBeInstanceOf(EmailDisabledError);
  });

  it("log records sends in the shared sink", async () => {
    useEmailEnv("log");
    expect(emailEnabled()).toBe(true);
    await getEmailSender().send(message);
    await getEmailSender().send({ ...message, to: "bob@example.com", tag: "other" });
    expect(readSentEmails({ to: "ADA@example.com" })).toMatchObject([{ subject: "Hello" }]);
    expect(readSentEmails({ tag: "other" })).toMatchObject([{ to: "bob@example.com" }]);
  });

  it("rejects unknown backends and accepts registered ones", async () => {
    useEmailEnv("custom-test");
    expect(() => {
      assertEmailBackend();
    }).toThrow('Unknown EMAIL_BACKEND "custom-test"');
    const send = vi.fn(() => Promise.resolve());
    registerEmailBackend("custom-test", () => ({ send }));
    assertEmailBackend();
    await getEmailSender().send(message);
    expect(send).toHaveBeenCalledWith(message);
  });

  it("requires EMAIL_FROM to send and SMTP_HOST for smtp", () => {
    vi.stubEnv("EMAIL_BACKEND", "smtp");
    resetServerEnvCache();
    expect(() => {
      assertEmailBackend();
    }).toThrow(/EMAIL_FROM, SMTP_HOST/);
  });

  it("smtp delivers with the idempotency Message-ID and classifies 5xx as permanent", async () => {
    const smtp = await fakeSmtpServer();
    try {
      useEmailEnv("smtp", {
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(smtp.port),
        SMTP_SECURE: "false",
      });
      await getEmailSender().send(message);
      expect(smtp.messages).toHaveLength(1);
      expect(smtp.messages[0]).toContain("Message-ID: <test.key@example.com>");
      expect(smtp.messages[0]).toContain("X-Unc-Tag: test");

      smtp.mailFromReply = "451 try later";
      const transient = await getEmailSender()
        .send(message)
        .catch((error: Error) => error);
      expect(transient).toBeInstanceOf(EmailSendError);
      expect(transient).toMatchObject({ permanent: false });

      smtp.mailFromReply = "550 no such sender";
      await expect(getEmailSender().send(message)).rejects.toMatchObject({ permanent: true });
    } finally {
      await smtp.close();
    }
  });
});

describe("email outbox", () => {
  let db: TestDb;
  let pglite: PGlite;
  let send: ReturnType<typeof vi.fn<(message: EmailMessage) => Promise<void>>>;

  beforeEach(async () => {
    send = vi.fn<(message: EmailMessage) => Promise<void>>(() => Promise.resolve());
    registerEmailBackend("outbox-test", () => ({ send }));
    useEmailEnv("outbox-test");
    ({ db, pglite } = await createTestDatabase());
  });

  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  const later = (ms: number) => new Date(Date.now() + ms);

  async function deliver(now: Date) {
    const job = createEmailOutboxJob(db);
    const items = await job.claim(db, { limit: 10, now });
    for (const item of items) await executeDueWorkItem(job, item);
    return items.length;
  }

  async function onlyRow() {
    const rows = await db.select().from(emailOutbox);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error("outbox row missing");
    return row;
  }

  async function retryBlockedEmail() {
    const [cause] = await db
      .select()
      .from(externalFailureCauses)
      .where(eq(externalFailureCauses.system, "email"));
    if (!cause?.blockedAt) throw new Error("email cause is not blocked");
    await clearExternalFailureCauses(db, { accountId: null, causeId: cause.id }, "operator_retry");
  }

  const input = { to: "ada@example.com", tag: "test", subject: "S", html: "<p>H</p>", text: "T" };
  it("blocks a rejected SMTP credential across new email keys", async () => {
    send.mockRejectedValue(Object.assign(new Error("SMTP credential refused"), { code: "EAUTH" }));
    await enqueueEmail(db, { ...input, idempotencyKey: "first" });
    await deliver(new Date());
    expect(await onlyRow()).toMatchObject({
      status: "failed",
      html: input.html,
      textBody: input.text,
      retryLastError: "external_cause_blocked",
    });
    await enqueueEmail(db, { ...input, idempotencyKey: "second" });
    expect(await deliver(later(1000))).toBe(0);
    expect(send).toHaveBeenCalledOnce();
    expect(
      (await db.select().from(emailOutbox)).every(
        (row) => row.status === "failed" && row.html === input.html && row.textBody === input.text,
      ),
    ).toBe(true);
    send.mockResolvedValue(undefined);
    await retryBlockedEmail();
    expect((await db.select().from(emailOutbox)).every((row) => row.status === "pending")).toBe(
      true,
    );
    expect(await deliver(later(2000))).toBe(2);
    expect(send).toHaveBeenCalledTimes(3);
    expect(
      (await db.select().from(emailOutbox)).every(
        (row) => row.status === "sent" && row.html === null && row.textBody === null,
      ),
    ).toBe(true);
  });

  it.each(["run", "claim"] as const)(
    "preserves a blocked live sibling at %s and sends it after Retry",
    async (boundary) => {
      await enqueueEmail(db, { ...input, idempotencyKey: "first" });
      await enqueueEmail(db, { ...input, idempotencyKey: "sibling" });
      const job = createEmailOutboxJob(db);
      const now = later(1000);
      const [first, sibling] = await job.claim(db, { limit: 2, now });
      if (!first || !sibling) throw new Error("email claims missing");
      send.mockRejectedValueOnce(
        Object.assign(new Error("SMTP credential refused"), { code: "EAUTH" }),
      );
      await executeDueWorkItem(job, first);
      if (boundary === "run") await executeDueWorkItem(job, sibling);
      else
        expect(
          await job.claim(db, {
            limit: 2,
            now: new Date(now.getTime() + EMAIL_OUTBOX_LEASE_MS + 1000),
          }),
        ).toEqual([]);
      expect(send).toHaveBeenCalledOnce();
      const blocked = await db.select().from(emailOutbox);
      expect(blocked).toHaveLength(2);
      for (const row of blocked)
        expect(row).toMatchObject({
          status: "failed",
          html: input.html,
          textBody: input.text,
          retryLastError: "external_cause_blocked",
          claimToken: null,
          dueAt: null,
        });
      await retryBlockedEmail();
      expect(await deliver(later(2 * EMAIL_OUTBOX_LEASE_MS + 3000))).toBe(2);
      expect(send).toHaveBeenCalledTimes(3);
      expect((await db.select().from(emailOutbox)).every((row) => row.status === "sent")).toBe(
        true,
      );
    },
  );

  it.each(
    (["absent", "reset"] as const).flatMap((state) =>
      [true, false].map((injected) => ({ state, injected })),
    ),
  )(
    "keeps healthy $state email enqueue/claim/send at one fresh read (clock $injected)",
    async ({ state, injected }) => {
      if (state === "reset") {
        await enqueueEmail(db, { ...input, idempotencyKey: "setup" });
        send.mockRejectedValueOnce(Object.assign(new Error("SMTP rejected"), { code: "EAUTH" }));
        await deliver(later(1000));
        await retryBlockedEmail();
        await deliver(later(2000));
        send.mockClear();
      }
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      const tag = { key: JSON.stringify(emailFailureKey()), lease: "email-budget" };
      try {
        await counter.run(tag, () => enqueueEmail(db, { ...input, idempotencyKey: "budget" }));
        expect(counter.counts(tag)).toMatchObject({
          statements: 1,
          writes: 1,
          reads: 0,
          locks: 0,
          transactions: 0,
          savepoints: 0,
        });
        counter.reset();
        const job = createEmailOutboxJob(db);
        const [item] = await counter.run(tag, () =>
          job.claim(db, { limit: 1, now: injected ? later(3000) : undefined }),
        );
        if (!item) throw new Error("budget email missing");
        expect(counter.counts(tag)).toMatchObject({
          statements: injected ? 5 : 6,
          transactions: 1,
          commits: 1,
          savepoints: 0,
        });
        counter.reset();
        const outcome = await counter.run(tag, () => job.run(item));
        expect(counter.counts(tag)).toMatchObject({
          statements: 2,
          reads: 1,
          writes: 1,
          locks: 0,
          transactions: 0,
          savepoints: 0,
        });
        counter.reset();
        await counter.run(tag, () => job.complete(item, outcome));
        expect(counter.counts(tag)).toMatchObject({
          statements: injected ? 4 : 5,
          reads: injected ? 1 : 2,
          writes: 1,
          locks: 1,
          transactions: 1,
          commits: 1,
          savepoints: 0,
        });
        expect(send).toHaveBeenCalledOnce();
      } finally {
        restore();
      }
    },
  );

  it("keeps pending-unblock email durable without claiming or sending it", async () => {
    const { id } = await enqueueEmail(db, input);
    const causeId = ulid();
    await db
      .insert(externalFailureCauses)
      .values({ id: causeId, ...emailFailureKey(), episode: 2, resetAt: new Date() });
    await db.insert(externalFailureBlockedWork).values({
      blockedAt: new Date(),
      causeId,
      workKind: "email_outbox",
      workId: id,
      unblockEpisode: 2,
      unblockPendingAt: new Date(),
    });
    expect(await deliver(later(1000))).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(await onlyRow()).toMatchObject({
      status: "pending",
      html: input.html,
      claimToken: null,
    });
  });

  it("refuses to enqueue while email is disabled", async () => {
    useEmailEnv("none");
    await expect(enqueueEmail(db, input)).rejects.toBeInstanceOf(EmailDisabledError);
    expect(await db.select().from(emailOutbox)).toEqual([]);
  });

  it("sends once, settles as sent and clears the bodies", async () => {
    vi.mocked(dueWorkPoke.wakeDueWorkJobs).mockClear();
    const { idempotencyKey } = await enqueueEmail(db, input);
    expect(dueWorkPoke.wakeDueWorkJobs).toHaveBeenCalledWith(["email-outbox"]);
    expect(idempotencyKey).toMatch(/^test\.[0-9a-z]{26}$/);
    expect(await deliver(later(1000))).toBe(1);
    expect(send).toHaveBeenCalledWith({
      to: "ada@example.com",
      subject: "S",
      html: "<p>H</p>",
      text: "T",
      tag: "test",
      idempotencyKey,
    });
    expect(await onlyRow()).toMatchObject({
      status: "sent",
      html: null,
      textBody: null,
      dueAt: null,
      claimToken: null,
      settledAt: expect.any(Date) as Date,
    });
    expect(await deliver(later(10_000))).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("treats a repeated explicit idempotency key as a no-op", async () => {
    await enqueueEmail(db, { ...input, idempotencyKey: "test.fixed" });
    await enqueueEmail(db, { ...input, subject: "other", idempotencyKey: "test.fixed" });
    expect(await onlyRow()).toMatchObject({ subject: "S" });
  });

  it("retries a transient failure with the same idempotency key", async () => {
    send.mockRejectedValueOnce(new EmailSendError("451 later", { permanent: false }));
    await enqueueEmail(db, input);
    await deliver(later(1000));
    const failed = await onlyRow();
    expect(failed).toMatchObject({
      status: "pending",
      retryAttempts: 1,
      retryLastError: expect.any(String) as string,
      html: "<p>H</p>",
    });
    expect(failed.retryNotBefore).not.toBeNull();
    expect(await deliver(later(1500))).toBe(0);
    expect(await deliver(later(5000))).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
    const keys = send.mock.calls.map(([sent]) => sent.idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(await onlyRow()).toMatchObject({ status: "sent", retryAttempts: 0, html: null });
  });

  it("settles a permanent failure as failed without retrying", async () => {
    send.mockRejectedValueOnce(new EmailSendError("550 rejected", { permanent: true }));
    await enqueueEmail(db, input);
    await deliver(later(1000));
    expect(await onlyRow()).toMatchObject({ status: "failed", html: null, textBody: null });
    expect(await deliver(later(60_000))).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("expires a row whose link expired before delivery", async () => {
    await enqueueEmail(db, { ...input, expiresAt: later(500) });
    await deliver(later(1000));
    expect(send).not.toHaveBeenCalled();
    expect(await onlyRow()).toMatchObject({ status: "expired", html: null });
  });

  it("preserves bodies when the 24h retry window blocks the shared cause", async () => {
    await enqueueEmail(db, input);
    const start = new Date(Date.now() - 25 * 3600 * 1000);
    const admission = await externalCauseGate(db, emailFailureKey(), { now: start });
    await recordExternalFailure(db, externalFailureReport(admission, { errorClass: "transient" }), {
      now: start,
    });
    expect(await deliver(later(1000))).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(await onlyRow()).toMatchObject({
      status: "failed",
      html: input.html,
      textBody: input.text,
      retryGaveUpAt: expect.any(Date) as Date,
      settledAt: expect.any(Date) as Date,
    });
    await enqueueEmail(db, { ...input, idempotencyKey: "after-expired-budget" });
    expect(await deliver(later(2000))).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect((await db.select().from(emailOutbox)).every((row) => row.status === "failed")).toBe(
      true,
    );
  });

  it("does not seed a shared failure from email lease-expiry history", async () => {
    await enqueueEmail(db, input);
    const start = new Date(Date.now() - 3600_000);
    await db
      .update(emailOutbox)
      .set({ retryFirstFailedAt: start, retryLastError: "lease_expired" });
    const row = await onlyRow();
    const admission = await gateEmail(db, row, later(1000));
    expect(admission.firstFailedAt).toBeNull();
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
    expect((await onlyRow()).retryFirstFailedAt).toEqual(start);
  });

  it("erases bodies on 24h exhaustion without an external cause block", async () => {
    await enqueueEmail(db, input);
    const job = createEmailOutboxJob(db);
    const now = later(1000);
    const [item] = await job.claim(db, { limit: 1, now });
    if (!item) throw new Error("email claim missing");
    await db
      .update(emailOutbox)
      .set({
        retryAttempts: 12,
        retryFirstFailedAt: new Date(now.getTime() - 25 * 3600 * 1000),
      })
      .where(eq(emailOutbox.id, item.row.id));
    await job.complete(item, { retryable: "execution_failed" });
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
    expect(await onlyRow()).toMatchObject({
      status: "failed",
      html: null,
      textBody: null,
      dueAt: null,
    });
    expect(send).not.toHaveBeenCalled();
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
  });

  it("recovers an expired lease, resends with the same key and fences the stale claim", async () => {
    await enqueueEmail(db, input);
    const job = createEmailOutboxJob(db);
    const t0 = later(1000);
    const [stale] = await job.claim(db, { limit: 10, now: t0 });
    if (!stale) throw new Error("first claim missing");
    // The first process dies after the provider accepted, before settling.
    const t1 = new Date(t0.getTime() + EMAIL_OUTBOX_LEASE_MS + 1000);
    expect(await job.claim(db, { limit: 10, now: t1 })).toEqual([]);
    expect(await onlyRow()).toMatchObject({
      status: "pending",
      retryAttempts: 1,
      retryLastError: "lease_expired",
      claimToken: null,
    });
    const [replacement] = await job.claim(db, { limit: 10, now: new Date(t1.getTime() + 5000) });
    if (!replacement) throw new Error("replacement claim missing");
    expect(replacement.row.claimToken).not.toBe(stale.row.claimToken);

    // The stale run finishes late: its settlement and completion change nothing.
    await runEmailOutboxRow(db, stale.row, new Date(t1.getTime() + 5000));
    await job.complete(stale, { next: null });
    expect(await onlyRow()).toMatchObject({
      status: "pending",
      html: "<p>H</p>",
      textBody: "T",
      claimToken: replacement.row.claimToken,
    });

    await executeDueWorkItem(job, replacement);
    expect(await onlyRow()).toMatchObject({ status: "sent", html: null, claimToken: null });
    const keys = new Set(send.mock.calls.map(([sent]) => sent.idempotencyKey));
    expect(send).toHaveBeenCalledTimes(2);
    expect(keys.size).toBe(1);
  });

  it("expires old pending and sent email rows but keeps live claims and recent rows", async () => {
    const now = new Date();
    const old = new Date(now.getTime() - 24 * 3600_000);
    for (const kind of ["sent", "recent", "pending", "claimed"])
      await enqueueEmail(db, { ...input, idempotencyKey: `test.${kind}` });
    await db
      .update(emailOutbox)
      .set({
        status: "sent",
        html: null,
        textBody: null,
        dueAt: null,
        settledAt: now,
        createdAt: old,
      })
      .where(eq(emailOutbox.idempotencyKey, "test.sent"));
    await db
      .update(emailOutbox)
      .set({ createdAt: old })
      .where(eq(emailOutbox.idempotencyKey, "test.pending"));
    await db
      .update(emailOutbox)
      .set({
        createdAt: old,
        claimToken: "in-flight",
        claimUntil: new Date(now.getTime() + 60_000),
      })
      .where(eq(emailOutbox.idempotencyKey, "test.claimed"));
    await runTasklessExpiry(db, { tables: ["email_outbox"], now });
    const left = await db.select({ key: emailOutbox.idempotencyKey }).from(emailOutbox);
    expect(left.map((row) => row.key).sort()).toEqual(["test.claimed", "test.recent"]);
  });
});

describe("email call sites", () => {
  let db: TestDb;
  let pglite: PGlite;

  beforeEach(async () => {
    useEmailEnv("log");
    ({ db, pglite } = await createTestDatabase());
  });

  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  async function deliverAll() {
    const job = createEmailOutboxJob(db);
    for (const item of await job.claim(db, { limit: 20, now: new Date(Date.now() + 1000) }))
      await executeDueWorkItem(job, item);
  }

  async function signedIn(email: string, handle: string) {
    const auth = await getAuth();
    const session = await signUpAndCreateOrganization({
      auth,
      email,
      password: "password12345",
      handle,
      organizationHandle: "acme",
    });
    const ctx = await createTRPCContext(session.headers);
    ctx.db = db;
    return { ...session, caller: appRouter.createCaller(ctx) };
  }

  function owner() {
    return signedIn("owner@example.com", "owner");
  }

  async function emailOf(userId: string) {
    const [row] = await db
      .select({ email: users.email, emailVerified: users.emailVerified })
      .from(users)
      .where(eq(users.id, userId));
    return row;
  }

  /** Newest link in the last message of `tag` to `to`, delivered first. */
  async function linkTo(to: string, tag: string, label: string): Promise<string> {
    await deliverAll();
    const sent = readSentEmails({ to, tag });
    const url = new RegExp(`^${label}: (\\S+)$`, "m").exec(sent.at(-1)?.text ?? "")?.[1];
    if (!url) throw new Error(`no ${tag} link for ${to}`);
    return url;
  }

  async function open(url: string, headers?: Headers) {
    const response = await (await getAuth()).handler(new Request(url, { headers }));
    return { status: response.status, location: response.headers.get("location") };
  }

  function tokenOf(url: string): string {
    const token = new URL(url).searchParams.get("token");
    if (!token) throw new Error("token missing");
    return token;
  }

  describe("login email change", () => {
    it("verifies the new address before it applies, then signs in with it", async () => {
      const { caller, userId } = await owner();
      await expect(
        caller.user.changeEmail({ newEmail: "New@Example.com", currentPassword: "password12345" }),
      ).resolves.toEqual({ status: "verification_sent" });
      expect(await emailOf(userId)).toEqual({ email: "owner@example.com", emailVerified: true });

      const url = await linkTo("new@example.com", "email-change", "Confirm email");
      const [mail] = readSentEmails({ to: "new@example.com", tag: "email-change" });
      expect(mail?.subject).toBe("Confirm your new email for unc");
      expect(readSentEmails({ to: "owner@example.com" })).toEqual([]);

      expect(await open(url)).toEqual({ status: 302, location: "/email-change" });
      expect(await emailOf(userId)).toEqual({ email: "new@example.com", emailVerified: true });
      const auth = await getAuth();
      await expect(
        auth.api.signInEmail({ body: { email: "owner@example.com", password: "password12345" } }),
      ).rejects.toMatchObject({ statusCode: 401 });
      const signedInAgain = await auth.api.signInEmail({
        body: { email: "new@example.com", password: "password12345" },
      });
      expect(signedInAgain.user.id).toBe(userId);
    });

    it("requires the current password when the user has one, and not otherwise", async () => {
      const { caller, userId } = await owner();
      await expect(caller.user.changeEmail({ newEmail: "new@example.com" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "password_required",
      });
      await expect(
        caller.user.changeEmail({
          newEmail: "new@example.com",
          currentPassword: "wrong-password1",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "invalid_password" });
      await expect(
        caller.user.changeEmail({
          newEmail: "owner@example.com",
          currentPassword: "password12345",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "email_unchanged" });
      expect(await db.select().from(emailOutbox)).toEqual([]);

      await db
        .update(credentialAccounts)
        .set({ password: null })
        .where(eq(credentialAccounts.userId, userId));
      await expect(caller.user.changeEmail({ newEmail: "new@example.com" })).resolves.toEqual({
        status: "verification_sent",
      });
    });

    it("answers an existing address like a free one and sends nothing", async () => {
      await signedIn("taken@example.com", "taken");
      const { caller } = await owner();
      await expect(
        caller.user.changeEmail({
          newEmail: "taken@example.com",
          currentPassword: "password12345",
        }),
      ).resolves.toEqual({ status: "verification_sent" });
      expect(await db.select().from(emailOutbox)).toEqual([]);
    });

    it("refuses an allowlisted instance-admin address at request and at verification", async () => {
      vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", "root@example.com");
      const { caller, userId } = await owner();
      await expect(
        caller.user.changeEmail({ newEmail: "root@example.com", currentPassword: "password12345" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: "instance_admin_email" });

      vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", "");
      await caller.user.changeEmail({
        newEmail: "later@example.com",
        currentPassword: "password12345",
      });
      const url = await linkTo("later@example.com", "email-change", "Confirm email");
      vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", "later@example.com");
      expect((await open(url)).location).toBe("/email-change?error=INSTANCE_ADMIN_EMAIL");
      expect((await emailOf(userId))?.email).toBe("owner@example.com");
    });

    it("refuses a target another user took after the request", async () => {
      const { caller, userId } = await owner();
      await caller.user.changeEmail({
        newEmail: "race@example.com",
        currentPassword: "password12345",
      });
      const url = await linkTo("race@example.com", "email-change", "Confirm email");
      await signedIn("race@example.com", "race");
      expect(await open(url)).toEqual({
        status: 302,
        location: "/email-change?error=EMAIL_TAKEN",
      });
      expect((await emailOf(userId))?.email).toBe("owner@example.com");
    });

    it("gives forged and expired links the same answer whether or not the target exists", async () => {
      const { userId } = await owner();
      await signedIn("taken@example.com", "taken");
      const forge = (secret: string, updateTo: string, exp: number) =>
        new SignJWT({ email: "owner@example.com", updateTo, uid: userId })
          .setProtectedHeader({ alg: "HS256" })
          .setIssuedAt()
          .setExpirationTime(exp)
          .sign(new TextEncoder().encode(secret));
      const linkFor = (token: string) =>
        `http://localhost:3000/api/auth/verify-email?token=${token}&callbackURL=%2Femail-change`;
      const hour = Math.floor(Date.now() / 1000) + 3600;
      const wrongSecret = "x".repeat(40);
      const forged = await Promise.all(
        ["taken@example.com", "free@example.com"].map(async (to) =>
          open(linkFor(await forge(wrongSecret, to, hour))),
        ),
      );
      expect(forged[0]).toEqual(forged[1]);
      expect(forged[0]?.location).toContain("error=INVALID_TOKEN");

      const secret = process.env.BETTER_AUTH_SECRET ?? "";
      const past = Math.floor(Date.now() / 1000) - 60;
      const expired = await Promise.all(
        ["taken@example.com", "free@example.com"].map(async (to) =>
          open(linkFor(await forge(secret, to, past))),
        ),
      );
      expect(expired[0]).toEqual(expired[1]);
      expect(expired[0]?.location).toContain("error=TOKEN_EXPIRED");
      expect((await emailOf(userId))?.email).toBe("owner@example.com");
    });

    it("a retained change link cannot act on whoever holds the old address later", async () => {
      const a = await owner();
      await a.caller.user.changeEmail({
        newEmail: "pending@example.com",
        currentPassword: "password12345",
      });
      const retained = await linkTo("pending@example.com", "email-change", "Confirm email");
      await a.caller.user.changeEmail({
        newEmail: "other@example.com",
        currentPassword: "password12345",
      });
      await open(await linkTo("other@example.com", "email-change", "Confirm email"));
      expect((await emailOf(a.userId))?.email).toBe("other@example.com");

      const b = await signedIn("b@example.com", "bee");
      await db.update(users).set({ email: "owner@example.com" }).where(eq(users.id, b.userId));
      const opened = await open(retained);
      expect(opened.location).toBe("/email-change?error=INVALID_TOKEN");
      expect(await emailOf(b.userId)).toEqual({ email: "owner@example.com", emailVerified: true });
      expect((await emailOf(a.userId))?.email).toBe("other@example.com");
    });

    it("a retained signup link cannot verify or sign into a re-provisioned address", async () => {
      const first = await manualSignUp(db, {
        email: "old@example.com",
        password: "password12345",
        handle: "first",
        onboarding: true,
      });
      const retained = await linkTo("old@example.com", "email-verification", "Verify email");
      expect((await open(retained)).location).toBe("/login");
      await db.update(users).set({ email: "moved@example.com" }).where(eq(users.id, first.userId));

      vi.stubEnv("E2E_DB", "pglite");
      const b = await manualSignUp(db, {
        email: "old@example.com",
        handle: "bee",
        password: "password12345",
        onboarding: true,
      });
      const opened = await open(retained);
      expect(opened).toEqual({ status: 302, location: "/login?error=INVALID_TOKEN" });
      expect(await emailOf(b.userId)).toEqual({
        email: "old@example.com",
        emailVerified: false,
      });

      const own = await open(await linkTo("old@example.com", "email-verification", "Verify email"));
      expect(own.location).toBe("/login");
      expect((await emailOf(b.userId))?.emailVerified).toBe(true);
    });

    it("binds Better Auth's resend links to the account", async () => {
      const { userId } = await manualSignUp(db, {
        email: "first@example.com",
        password: "password12345",
        handle: "first",
        onboarding: true,
      });
      await expect(
        (await getAuth()).api.signInEmail({
          body: { email: "first@example.com", password: "password12345", callbackURL: "/login" },
        }),
      ).rejects.toMatchObject({ body: { code: "EMAIL_NOT_VERIFIED" } });
      const resent = await linkTo("first@example.com", "email-verification", "Verify email");
      expect(decodeJwt(tokenOf(resent)).uid).toBe(userId);
    });

    it("keeps POST /api/auth/change-email closed", async () => {
      const { headers } = await owner();
      headers.set("content-type", "application/json");
      headers.set("origin", "http://localhost:3000");
      const response = await (
        await getAuth()
      ).handler(
        new Request("http://localhost:3000/api/auth/change-email", {
          method: "POST",
          headers,
          body: JSON.stringify({ newEmail: "new@example.com" }),
        }),
      );
      expect(response.status).toBe(404);
    });

    it("EMAIL_BACKEND=none changes the address at once and refuses a taken one", async () => {
      useEmailEnv("none");
      await signedIn("taken@example.com", "taken");
      const { caller, userId } = await owner();
      await expect(
        caller.user.changeEmail({
          newEmail: "taken@example.com",
          currentPassword: "password12345",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT", message: "email_taken" });
      await expect(
        caller.user.changeEmail({ newEmail: "New@Example.com", currentPassword: "password12345" }),
      ).resolves.toEqual({ status: "changed" });
      expect(await emailOf(userId)).toEqual({ email: "new@example.com", emailVerified: true });
      expect(await db.select().from(emailOutbox)).toEqual([]);
    });
  });

  it("password reset: email link → new password, sessions revoked, new sign-in works", async () => {
    const { headers } = await owner();
    const auth = await getAuth();
    await auth.api.requestPasswordReset({ body: { email: "owner@example.com" } });
    await deliverAll();
    const [mail] = readSentEmails({ to: "owner@example.com", tag: "password-reset" });
    expect(mail?.subject).toBe("Reset your unc password");
    const token = /\/reset-password\?token=([^\s"&]+)/.exec(mail?.text ?? "")?.[1];
    if (!token) throw new Error("reset link missing");
    expect(mail?.idempotencyKey).not.toContain(token);

    await auth.api.resetPassword({ body: { newPassword: "brand-new-password-1", token } });
    expect(await auth.api.getSession({ headers })).toBeNull();
    await expect(
      auth.api.signInEmail({ body: { email: "owner@example.com", password: "password12345" } }),
    ).rejects.toMatchObject({ statusCode: 401 });
    const signedIn = await auth.api.signInEmail({
      body: { email: "owner@example.com", password: "brand-new-password-1" },
    });
    expect(signedIn.user.email).toBe("owner@example.com");
  });

  it("onboarding signup starts unverified; sign-in is refused and re-sends; the re-sent link verifies, signs in and keeps next", async () => {
    const { userId, verificationRequired } = await manualSignUp(db, {
      email: "First@Example.com",
      password: "password12345",
      handle: "first",
      onboarding: true,
    });
    expect(verificationRequired).toBe(true);
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    expect(user?.emailVerified).toBe(false);
    expect(await db.select({ tag: emailOutbox.tag }).from(emailOutbox)).toEqual([
      { tag: "email-verification" },
    ]);

    // The login form's callback for `/login?next=/oauth/consent?request=abc`.
    const callbackURL = "/login?next=%2Foauth%2Fconsent%3Frequest%3Dabc";
    const auth = await getAuth();
    await expect(
      auth.api.signInEmail({
        body: { email: "first@example.com", password: "password12345", callbackURL },
      }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: "EMAIL_NOT_VERIFIED" } });
    expect(await db.select().from(emailOutbox)).toHaveLength(2);

    await deliverAll();
    const sent = readSentEmails({ to: "first@example.com", tag: "email-verification" });
    expect(sent).toHaveLength(2);
    const urls = sent.map((mail) => /^Verify email: (\S+)$/m.exec(mail.text)?.[1]);
    for (const url of urls) expect(url).toContain("/api/auth/verify-email?token=");
    expect(urls.filter((url) => url?.endsWith("callbackURL=%2Flogin"))).toHaveLength(1);
    const resent = urls.find((url) =>
      url?.includes(`callbackURL=${encodeURIComponent(callbackURL)}`),
    );
    if (!resent) throw new Error("re-sent verification link missing");
    const verified = await auth.handler(new Request(resent));
    expect(verified.status).toBe(302);
    expect(verified.headers.get("location")).toBe(callbackURL);
    expect(verified.headers.get("set-cookie")).toContain("better-auth.session_token=");
    const [after] = await db.select().from(users).where(eq(users.id, userId));
    expect(after?.emailVerified).toBe(true);
  });

  it("invitation.create queues the invitation email in its transaction and rolls back with it", async () => {
    const { caller, organizationId } = await owner();
    const created = await caller.invitation.create({
      accountId: organizationId,
      identifier: "new@example.com",
      role: "member",
    });
    expect(created.emailed).toBe(true);
    await deliverAll();
    const [mail] = readSentEmails({ to: "new@example.com", tag: "invitation" });
    expect(mail?.subject).toBe("Join acme on unc");
    expect(mail?.text).toContain("owner invited you to the acme account as a member.");
    const url = await linkTo("new@example.com", "invitation", "Accept invitation");
    const token = new URL(url).pathname.split("/").at(-1);
    if (!token) throw new Error("Missing invitation token");
    expect(token).not.toBe(created.id);
    const listed = await caller.invitation.list({ accountId: organizationId });
    expect(listed).toContainEqual(expect.objectContaining({ id: created.id, copyable: false }));
    expect(JSON.stringify({ created, listed })).not.toContain(token);
    useEmailEnv("none");
    expect(await caller.invitation.list({ accountId: organizationId })).toEqual(listed);
    await expect(caller.invitation.accept({ token: created.id })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    useEmailEnv("log");
    const redeemed = await signupWithInvitation(
      new Request(url, {
        method: "POST",
        body: JSON.stringify({ handle: "new-user", password: "own-password123" }),
      }),
      { params: Promise.resolve({ token }) },
    );
    expect(redeemed.status).toBe(200);
    expect(await redeemed.json()).toMatchObject({ slug: "acme" });
    expect(mail?.text).toContain("Role: Member");

    templateFailure.fail = true;
    await expect(
      caller.invitation.create({
        accountId: organizationId,
        identifier: "other@example.com",
        role: "admin",
      }),
    ).rejects.toThrow("template failed");
    expect(
      await db.select().from(invitations).where(eq(invitations.email, "other@example.com")),
    ).toEqual([]);
    expect(
      await db.select().from(emailOutbox).where(eq(emailOutbox.toAddress, "other@example.com")),
    ).toEqual([]);
  });

  it("onboarding signup rolls back its user when the verification email cannot be queued", async () => {
    templateFailure.fail = true;
    await expect(
      manualSignUp(db, {
        email: "first@example.com",
        password: "password12345",
        handle: "first",
        onboarding: true,
      }),
    ).rejects.toThrow();
    expect(await db.select().from(users)).toEqual([]);
    expect(await db.select().from(emailOutbox)).toEqual([]);
  });

  it("EMAIL_BACKEND=none queues nothing and keeps users verified", async () => {
    useEmailEnv("none");
    const first = await manualSignUp(db, {
      email: "first@example.com",
      password: "password12345",
      handle: "first",
      onboarding: true,
    });
    expect(first.verificationRequired).toBe(false);
    const { caller, organizationId } = await owner();
    const invite = await caller.invitation.create({
      accountId: organizationId,
      identifier: "new@example.com",
      role: "member",
    });
    expect(invite.emailed).toBe(false);
    await expect(
      (await getAuth()).api.requestPasswordReset({ body: { email: "owner@example.com" } }),
    ).rejects.toMatchObject({ body: { code: "RESET_PASSWORD_DISABLED" } });
    expect(await db.select().from(emailOutbox)).toEqual([]);
  });
});

/** Minimal SMTP server: records DATA and lets a test pick the MAIL FROM reply. */
async function fakeSmtpServer(options: { holdDataAck?: boolean } = {}) {
  const dataReceived = Promise.withResolvers<undefined>();
  const clientClosed = Promise.withResolvers<undefined>();
  let acknowledgeData = () => false;
  const sockets = new Set<net.Socket>();
  const messages: string[] = [];
  const state = { mailFromReply: "250 OK" };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      clientClosed.resolve(undefined);
    });
    let buffer = "";
    let data: string[] | null = null;
    socket.write("220 fake ESMTP\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let index: number;
      while ((index = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (data) {
          if (line === ".") {
            messages.push(data.join("\r\n"));
            data = null;
            acknowledgeData = () => {
              if (socket.destroyed) return false;
              socket.write("250 queued\r\n");
              return true;
            };
            dataReceived.resolve(undefined);
            if (!options.holdDataAck) acknowledgeData();
          } else data.push(line);
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === "EHLO") socket.write("250-fake\r\n250 8BITMIME\r\n");
        else if (verb === "MAIL") socket.write(`${state.mailFromReply}\r\n`);
        else if (verb === "DATA") {
          data = [];
          socket.write("354 go\r\n");
        } else if (verb === "QUIT") socket.end("221 bye\r\n");
        else socket.write("250 OK\r\n");
      }
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    dataReceived: dataReceived.promise,
    clientClosed: clientClosed.promise,
    acknowledgeData: () => acknowledgeData(),
    messages,
    get mailFromReply() {
      return state.mailFromReply;
    },
    set mailFromReply(value: string) {
      state.mailFromReply = value;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => {
          resolve();
        });
      }),
  };
}

it.each([
  ["http://localhost:3000", "false", "http://localhost:3000"],
  ["https://unc.test", "true", "https://acme.unc.test"],
])("renders invitation links for %s with account subdomains %s", (origin, flag, expected) => {
  vi.stubEnv("UNC_PUBLIC_URL", origin);
  vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", flag);
  const result = invitationEmail({
    invitationId: "inv-1",
    inviterName: "Ada",
    account: { slug: "acme", logo: null },
    role: "member",
    expiresAt: new Date("2026-12-05"),
    ttlDays: 7,
  });
  expect(result.text).toContain(`${expected}/invitations/inv-1`);
});
