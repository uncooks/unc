import { sql, type SQL } from "drizzle-orm";
import { tasks } from "@/server/db/schema";

/** The three columns `tasks.text_seq` counts edits of. */
export interface TaskText {
  title: string;
  brief: string;
  content: string;
}

/**
 * Advance `tasks.text_seq` when a post-creation write changes the task's text.
 *
 * Spread into the `.set()` of every writer that edits `title`, `brief` or
 * `content` after the task exists. The Tasks pane compares the result against
 * `user_task_seen.seen_seq`, so a draft whose text moved since the user last
 * opened it reads as unseen. A patch that rewrites a field with its current
 * value bumps nothing.
 */
export function textSeqBump(
  current: TaskText,
  patch: Partial<TaskText>,
): { textSeq: SQL<number> } | Record<string, never> {
  const changed =
    (patch.title !== undefined && patch.title !== current.title) ||
    (patch.brief !== undefined && patch.brief !== current.brief) ||
    (patch.content !== undefined && patch.content !== current.content);
  return changed ? textSeqIncrement() : {};
}

/** Unconditional bump, for writers whose text change is never a no-op (an append). */
export function textSeqIncrement(): { textSeq: SQL<number> } {
  return { textSeq: sql<number>`${tasks.textSeq} + 1` };
}
