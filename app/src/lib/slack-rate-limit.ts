/** A Slack Events API rate-limit envelope is "recent" for one hour. */
export const SLACK_RATE_LIMIT_RECENCY_MS = 60 * 60_000;

export function isSlackRateLimitRecent(
  rateLimitedAt: Date | null,
  now: Date = new Date(),
): boolean {
  if (!rateLimitedAt) return false;
  const age = now.getTime() - rateLimitedAt.getTime();
  return age >= 0 && age <= SLACK_RATE_LIMIT_RECENCY_MS;
}
