import type { NotificationCard } from "@/lib/notifications";
import type { NotificationCategory, NotificationSeverity } from "@/lib/notification-categories";
import { withoutEmptyLinePlaceholders } from "@/lib/markdown-render";
import { stripMarkdownToPlainText } from "@/lib/strip-markdown";

/** Singular eyebrow labels for a card whose own title only repeats its task title. */
export const NOTIFICATION_CARD_CATEGORY: Record<NotificationCategory, string> = {
  mentioned: "Mention",
  question: "Question",
  planApproval: "Plan approval",
  taskReview: "Task ready for review",
  taskErrored: "Task errored",
  goalReached: "Goal reached",
  goalInput: "Goal needs your input",
  goalMilestone: "Goal progress",
};

export interface NotificationCardText {
  eyebrow: string;
  taskTitle: string;
  body: string | null;
}

/**
 * Uncapped: dedupe needs whole strings, and the card truncates with CSS. Takes
 * a field already passed through `withoutEmptyLinePlaceholders` whole, so the
 * remainder after a removed title is never reread as a placeholder.
 */
function plain(text: string): string {
  return stripMarkdownToPlainText(text, Infinity);
}

/**
 * The text left after removing a leading copy of the task title, or null when
 * `text` is nothing but the title. Producers build bodies from the raw title,
 * so the raw pair is checked before the normalized one.
 */
function withoutTitle(text: string, title: string): string | null {
  for (const [value, prefix] of [
    [text.trim(), title.trim()],
    [plain(text), plain(title)],
  ] as const) {
    if (prefix === "") continue;
    if (value === prefix) return null;
    if (value.startsWith(`${prefix}:`)) return value.slice(prefix.length + 1);
  }
  return text;
}

/** The card renders the task title on its own line, so no other line repeats it. */
export function notificationCardText(card: NotificationCard): NotificationCardText {
  const title = withoutEmptyLinePlaceholders(card.title);
  const taskTitle = withoutEmptyLinePlaceholders(card.taskTitle);
  const eyebrow =
    plain(title) === "" || withoutTitle(title, taskTitle) === null
      ? NOTIFICATION_CARD_CATEGORY[card.category]
      : plain(title);
  const rest = withoutTitle(withoutEmptyLinePlaceholders(card.body), taskTitle);
  const body = rest === null ? "" : plain(rest);
  return {
    eyebrow,
    taskTitle: plain(taskTitle),
    body: body === "" ? null : body,
  };
}

const SEVERITY_RANK: Record<NotificationSeverity, number> = { green: 0, amber: 1, red: 2 };

export function notificationBadge(
  cards: readonly Pick<NotificationCard, "severity">[],
): { count: number; severity: NotificationSeverity } | null {
  if (cards.length === 0) return null;
  let severity: NotificationSeverity = "green";
  for (const card of cards)
    if (SEVERITY_RANK[card.severity] > SEVERITY_RANK[severity]) severity = card.severity;
  return { count: cards.length, severity };
}
