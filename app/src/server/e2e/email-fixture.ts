import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { readSentEmails } from "@/server/email/backends";
import { createEmailOutboxJob } from "@/server/scheduler/due-work-jobs";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { publicProcedure } from "@/server/trpc/init";

const POLL_MS = 100;

/**
 * Delivers due outbox rows inline (the same claim/send/settle path as the
 * scheduler job) and returns what the `log` backend recorded for `to`. Waits up
 * to `waitMs` for a match, since the scheduler may hold a row's claim.
 */
export const emailE2eProcedures = {
  sentEmails: publicProcedure
    .input(
      z.strictObject({
        to: z.email(),
        tag: z.string().min(1).optional(),
        waitMs: z.number().int().min(0).max(30_000).default(10_000),
      }),
    )
    .query(async ({ ctx, input }) => {
      if (!e2eFixturesEnabled()) throw new TRPCError({ code: "FORBIDDEN", message: "e2e only" });
      const job = createEmailOutboxJob(ctx.db);
      const deadline = Date.now() + input.waitMs;
      for (;;) {
        for (const item of await job.claim(ctx.db, { limit: 20 }))
          await executeDueWorkItem(job, item);
        const sent = readSentEmails({ to: input.to, tag: input.tag });
        if (sent.length > 0 || Date.now() >= deadline)
          return sent.map((message) => ({
            to: message.to,
            subject: message.subject,
            tag: message.tag,
            text: message.text,
            html: message.html,
            idempotencyKey: message.idempotencyKey,
            sentAt: message.sentAt.toISOString(),
          }));
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    }),
};
