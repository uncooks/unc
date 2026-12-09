import { TaskRoute } from "@/components/task-route";

/**
 * No server work: the `(app)` layout checks the session on a full load, and
 * `TaskRoute` resolves the slugs to ids from the client cache. Task links on
 * this page switch tasks with `history.pushState`, which keeps this segment
 * mounted and makes no RSC request (`components/task-link.tsx`).
 */
export default function TaskPage() {
  return <TaskRoute />;
}
