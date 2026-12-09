/**
 * Notification categories for web-push preferences.
 * Import-safe from both server and client — no server-only imports.
 */

export const NOTIFICATION_CATEGORIES = [
  "mentioned",
  "question",
  "planApproval",
  "taskReview",
  "taskErrored",
  // Goal-level key events (Goals B4). Goal notifications are deliberately
  // separate from the per-task categories above so a user can mute chatty
  // goal milestones while keeping the important reached / needs-input pushes.
  "goalReached",
  "goalInput",
  "goalMilestone",
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export const NOTIFICATION_CATEGORY_LABELS: Record<NotificationCategory, string> = {
  mentioned: "Mentions",
  question: "Questions",
  planApproval: "Plan approvals",
  taskReview: "Task ready for review",
  taskErrored: "Task errored",
  goalReached: "Goal reached",
  goalInput: "Goal needs your input",
  goalMilestone: "Goal progress",
};

export type NotificationPrefs = Record<NotificationCategory, boolean>;

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  mentioned: true,
  question: true,
  planApproval: true,
  taskReview: true,
  taskErrored: true,
  goalReached: true,
  goalInput: true,
  goalMilestone: true,
};

export type NotificationSeverity = "amber" | "green" | "red";

export const NOTIFICATION_SEVERITY: Record<NotificationCategory, NotificationSeverity> = {
  mentioned: "amber",
  question: "amber",
  planApproval: "amber",
  taskReview: "green",
  taskErrored: "red",
  goalReached: "green",
  goalInput: "amber",
  goalMilestone: "green",
};
