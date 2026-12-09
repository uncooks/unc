import * as z from "zod";

/**
 * The one client-to-server message on `/ws/user`: background warm-up sends the
 * newest stored event id of each journal it would refresh, and the server
 * answers which of those tasks have events the `/ws/ui` catch-up would deliver
 * above it. Only those are fetched from `/api/task-events`.
 */

/** Journals per request, matching `WARMUP_MAX_TASKS`. */
export const JOURNAL_HEADS_MAX_TASKS = 50;

export const journalHeadsRequestSchema = z
  .object({
    type: z.literal("journalHeads"),
    requestId: z.string().min(1).max(64),
    verbosity: z.enum(["verbose", "concise"]),
    cursors: z
      .array(
        z
          .object({
            taskId: z.string().min(1).max(64),
            cursor: z.string().min(1).max(64).nullable(),
          })
          .strict(),
      )
      .max(JOURNAL_HEADS_MAX_TASKS),
  })
  .strict();

export type JournalHeadsRequest = z.infer<typeof journalHeadsRequestSchema>;

/**
 * `stale` lists the requested tasks with something to deliver above their
 * cursor. A task left out is current, or not visible to the user.
 */
export const journalHeadsResultSchema = z
  .object({
    type: z.literal("journalHeadsResult"),
    requestId: z.string().min(1).max(64),
    stale: z.array(z.string()),
  })
  .strict();

export type JournalHeadsResult = z.infer<typeof journalHeadsResultSchema>;
