/**
 * The app's compact "how long ago" ladder: `45s ago`, `12m ago`, `3h ago`,
 * `5d ago`, `2mo ago`, `1y ago`.
 *
 * `now` is a parameter rather than an implicit `Date.now()`: callers that keep
 * a table open thread it from their own tick so the value re-renders instead of
 * freezing at first paint. Months are approximated as 30 days and years as 12
 * such months — this is a glanceable age, not an interval calculation.
 */
export function formatRelativeAgo(instant: Date, now: Date): string {
  const diff = now.getTime() - instant.getTime();
  // Clock skew, or an instant stamped a beat into the future.
  if (diff < 0) return "now";
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${String(s)}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${String(m)}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${String(h)}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${String(d)}d ago`;
  const mo = Math.floor(d / 30);
  if (mo < 12) return `${String(mo)}mo ago`;
  return `${String(Math.floor(mo / 12))}y ago`;
}

/** `formatRelativeAgo` against the current clock, with an em dash for "never". */
export function formatRelativeAgoOrNever(instant: Date | null, now = new Date()): string {
  if (!instant) return "—";
  return formatRelativeAgo(instant, now);
}
