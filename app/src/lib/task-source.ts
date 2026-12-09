import { z } from "zod";

export const TASK_SOURCES = ["user", "slack", "github", "gitlab", "webhook", "schedule"] as const;
export const taskSourceSchema = z.enum(TASK_SOURCES);
export type TaskSource = z.infer<typeof taskSourceSchema>;

/** Five source slots fit beside Docs and Search at the sidebar floor. */
export function splitSourceRail(sources: ReadonlySet<TaskSource>) {
  const ordered = TASK_SOURCES.filter((source) => source === "user" || sources.has(source));
  return ordered.length > 5
    ? { visible: ordered.slice(0, 4), overflow: ordered.slice(4) }
    : { visible: ordered, overflow: [] };
}
