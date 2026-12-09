/**
 * Countdown to a subscription's next fire, trailing a Schedule-source task
 * row: `in 45m`, `in 2h`, `in 3d`; overdue as `5m late`, `2h late`, `1d late`.
 * Minutes round up so a fire less than a minute away still reads `in 1m`.
 */
export function formatScheduleCountdown(nextFireAt: Date, now: Date): string {
  const deltaMs = nextFireAt.getTime() - now.getTime();
  if (deltaMs < 0) {
    const lateMin = Math.floor(-deltaMs / 60_000);
    if (lateMin < 60) return `${String(Math.max(lateMin, 1))}m late`;
    const lateHours = Math.floor(lateMin / 60);
    if (lateHours < 24) return `${String(lateHours)}h late`;
    return `${String(Math.floor(lateHours / 24))}d late`;
  }
  if (deltaMs < 3_600_000) return `in ${String(Math.max(Math.ceil(deltaMs / 60_000), 1))}m`;
  const hours = Math.floor(deltaMs / 3_600_000);
  if (hours < 24) return `in ${String(hours)}h`;
  return `in ${String(Math.floor(hours / 24))}d`;
}

/** Explicit zone and offset keep DST-shifted preview instants unambiguous. */
export function formatScheduleFireAt(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "shortOffset",
  }).format(instant);
}
