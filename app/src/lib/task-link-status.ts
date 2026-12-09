import { hasPendingUserAttention, type TaskAttentionInput } from "@/lib/task-status";
import {
  taskStatusPresentation,
  type TaskEntityStatusPresentationInput,
  type TaskStatusPresentationInput,
} from "@/lib/status-tone";

type TaskLinkStatusInput = TaskAttentionInput &
  (TaskStatusPresentationInput | TaskEntityStatusPresentationInput);

/** Status shown by the task-link drawer: canonical task-card attention wins
 * over the lifecycle-aware parked-conversation fallback. */
export function taskLinkStatusPresentation(task: TaskLinkStatusInput) {
  return taskStatusPresentation(task, hasPendingUserAttention(task));
}
