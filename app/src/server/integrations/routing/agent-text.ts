import type { TaskIntegrationProvenance } from "@/server/db/json-types";
import { formatForAgent } from "./template-language/render";

interface TaskAgentText {
  title: string;
  brief: string;
  content: string;
  integrationProvenance: TaskIntegrationProvenance | null;
  loopRevisionId: string | null;
}

export function isIntegrationTaskText(
  task: Pick<TaskAgentText, "integrationProvenance" | "loopRevisionId">,
): boolean {
  return task.integrationProvenance !== null || task.loopRevisionId !== null;
}

/** Snapshots cannot prove which spans still match the source text. */
export function composeTaskTitleSnapshotForAgent(
  title: string,
  source: Pick<TaskAgentText, "integrationProvenance" | "loopRevisionId"> | null,
): string {
  return source === null || isIntegrationTaskText(source)
    ? formatForAgent([{ text: title, trusted: false }])
    : title;
}

/** Equality is field-local: an edit must never restore obsolete rendered segments. */
export function composeTaskFieldForAgent(
  task: TaskAgentText,
  field: "title" | "brief" | "content",
): string {
  const text = task[field];
  const segments = task.integrationProvenance?.[field];
  if (segments?.map((segment) => segment.text).join("") === text) return formatForAgent(segments);
  return isIntegrationTaskText(task) ? formatForAgent([{ text, trusted: false }]) : text;
}
