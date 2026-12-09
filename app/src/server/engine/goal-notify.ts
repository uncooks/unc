/**
 * Goal-level key-event push notifications (Goals B4).
 *
 * The goalie orchestrates a day-level goal by fanning out child tasks; the user
 * must NOT be pinged per child (the goalie handles child reviews itself — see
 * `notifyGoalieOfChild` in goal-bridge.ts, and the generic per-task review push
 * is suppressed for goal tasks/children in review-notify.ts). Instead the user
 * gets three goal-scoped signals:
 *   - `goalReached`   — the goal parked in `review` (target met, needs sign-off);
 *   - `goalInput`     — the goalie escalated a question to the human (in mcpAskUser);
 *   - `goalMilestone` — the goalie reported progress, THROTTLED per goal.
 */

/**
 * Minimum spacing between `goalMilestone` pushes for a single goal. A wave of
 * `set_task_progress` reports (or several children landing close together)
 * collapses into at most one milestone notification per window.
 */
export const GOAL_MILESTONE_THROTTLE_MS = 10 * 60 * 1000; // 10 minutes
