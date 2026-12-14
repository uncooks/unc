import { CronExpressionParser } from "cron-parser";
import { z } from "zod";

function expression(cron: string, timezone: string, now: Date) {
  return CronExpressionParser.parse(cron, { tz: timezone, currentDate: now });
}
export function nextScheduleFire(cron: string, timezone: string, now: Date): Date {
  return expression(cron, timezone, now).next().toDate();
}
/** Coalesce from the durable forward cursor, including DST-shifted occurrences. */
export function coalesceScheduleFire(
  cron: string,
  timezone: string,
  due: Date,
  now: Date,
): { nominal: Date; nextFireAt: Date } {
  if (due > now) throw new Error("schedule_cursor_not_due");
  const forward = expression(cron, timezone, due);
  let nominal = due;
  let nextFireAt = forward.next().toDate();
  while (nextFireAt <= now) {
    nominal = nextFireAt;
    nextFireAt = forward.next().toDate();
  }
  return { nominal, nextFireAt };
}
export const scheduleConfigSchema = z
  .strictObject({
    cron: z.string().trim().min(1).max(256),
    timezone: z.string().min(1).max(100),
    overlapPolicy: z.enum(["parallel", "skip", "follow_up"]).default("skip"),
  })
  .superRefine((config, ctx) => {
    const numeric = config.cron.replace(
      /\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|SUN|MON|TUE|WED|THU|FRI|SAT)\b/gi,
      "1",
    );
    try {
      if (config.cron.split(/\s+/).length !== 5 || !/^[\d\s*,/\-]+$/.test(numeric))
        throw new Error("invalid_cron");
      nextScheduleFire(config.cron, "UTC", new Date("2024-01-01T00:00:00Z"));
    } catch {
      ctx.addIssue({
        code: "custom",
        path: ["cron"],
        message: "Cron: enter a valid five-field expression",
      });
    }
    try {
      // Intl also accepts numeric UTC offsets; schedules require a named IANA zone.
      if (!/^[A-Za-z][A-Za-z0-9_+./-]*$/.test(config.timezone)) throw new Error("invalid_timezone");
      new Intl.DateTimeFormat("en", { timeZone: config.timezone }).format();
    } catch {
      ctx.addIssue({
        code: "custom",
        path: ["timezone"],
        message: "Timezone: choose a valid IANA timezone",
      });
    }
  });
export type ScheduleConfig = z.infer<typeof scheduleConfigSchema>;

/** Describe the parser's fields; occurrence computation stays in nextScheduleFire. */
function scheduleSummary(config: ScheduleConfig, now: Date): string {
  const { minute, hour, dayOfMonth, month, dayOfWeek } = expression(
    config.cron,
    config.timezone,
    now,
  ).fields;
  const weekdays = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
  ];
  const months = [
    "",
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];
  const pad = (value: number) => String(value).padStart(2, "0");
  const at =
    minute.values.length === 1 && hour.values.length === 1
      ? `At ${pad(hour.values[0] ?? 0)}:${pad(minute.values[0] ?? 0)}`
      : `${minute.isWildcard ? "Every minute" : `At minutes ${minute.values.join(", ")}`} ${hour.isWildcard ? "of every hour" : `during hours ${hour.values.map(pad).join(", ")}`}`;
  const days =
    dayOfMonth.isWildcard && dayOfWeek.isWildcard
      ? "every day"
      : [
          ...(!dayOfMonth.isWildcard
            ? [`on days ${dayOfMonth.values.join(", ")} of the month`]
            : []),
          ...(!dayOfWeek.isWildcard
            ? [
                `on ${dayOfWeek.values.map((value) => (typeof value === "number" ? (weekdays[value] ?? String(value)) : value)).join(", ")}`,
              ]
            : []),
        ].join(" or ");
  const inMonths = month.isWildcard
    ? ""
    : ` in ${month.values.map((value) => months[value] ?? String(value)).join(", ")}`;
  return `${at}, ${days}${inMonths} (${config.timezone}).`;
}

export function previewSchedule(cron: string, timezone: string, from: Date) {
  const parsed = scheduleConfigSchema.safeParse({ cron, timezone });
  const errors: { cron?: string; timezone?: string } = {};
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      if (issue.path[0] === "cron") errors.cron = issue.message;
      if (issue.path[0] === "timezone") errors.timezone = issue.message;
    }
    return { ok: false as const, errors };
  }
  const config = parsed.data;
  const fireTimes: Date[] = [];
  try {
    let cursor = from;
    for (let i = 0; i < 3; i++) {
      cursor = nextScheduleFire(config.cron, config.timezone, cursor);
      fireTimes.push(cursor);
    }
    return { ok: true as const, fireTimes, summary: scheduleSummary(config, from) };
  } catch {
    return { ok: false as const, errors: { cron: "Cron: no upcoming runs could be computed" } };
  }
}
