import { prepareInboxAdmissionAccount } from "../routing/admission";
import { and, asc, eq, isNotNull, lte, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projectSubscriptions } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { publishLoopChanged } from "@/server/engine/user-signals";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { DueWorkPassJob } from "@/server/scheduler/due-work";
import { admitInboxOccurrence, wakeIntegrationRouting } from "../routing/admission";
import { readSchedule } from "./authority";
import { coalesceScheduleFire, scheduleConfigSchema } from "./config";
import { scheduleOccurrence } from "./provider";

function scheduleDiagnostic(code: string, scheduleId?: string): void {
  console.warn("Schedule routing diagnostic", {
    code,
    ...(scheduleId
      ? {
          scheduleId: /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(scheduleId)
            ? scheduleId
            : "invalid_identifier",
        }
      : {}),
  });
}

/** Payload-bearing database errors must not reach generic scheduler diagnostics. */
async function scheduleWorkerBoundary<T>(work: () => Promise<T>, scheduleId?: string): Promise<T> {
  try {
    return await work();
  } catch {
    scheduleDiagnostic("schedule_tick_failed", scheduleId);
    throw new Error("integration_schedule_failed");
  }
}

/** Inbox admission and cursor ownership commit together under the subscription fence. */
export function tickSchedule(
  db: AppDb,
  subscriptionId: string,
  options: { now?: Date; generation?: number } = {},
) {
  return scheduleWorkerBoundary(
    () => tickScheduleInternal(db, subscriptionId, options),
    subscriptionId,
  );
}
async function tickScheduleInternal(
  db: AppDb,
  subscriptionId: string,
  options: { now?: Date; generation?: number },
) {
  let advancedProjectId = null as string | null;
  const result = await db.transaction(async (tx) => {
    const discovered = await readSchedule(tx, subscriptionId, false);
    if (!discovered) return null;
    await prepareInboxAdmissionAccount(tx, discovered.accountId);
    const subscription = await readSchedule(tx, subscriptionId, true, true);
    if (!subscription) return null;
    if (options.generation !== undefined && options.generation !== subscription.scheduleGeneration)
      return { refused: "schedule_generation_stale" };
    const now = await dueWorkTime(tx, options.now);
    if (!subscription.nextFireAt || subscription.nextFireAt > now) return null;
    const config = scheduleConfigSchema.parse(subscription.authorityConfig);
    const { nominal, nextFireAt } = coalesceScheduleFire(
      config.cron,
      config.timezone,
      subscription.nextFireAt,
      now,
    );
    // A full delivery backlog skips this fire but still advances the cursor,
    // so the row leaves the due scan instead of holding one of its slots.
    const admitted = await admitInboxOccurrence(
      tx,
      scheduleOccurrence(subscription, nominal, now),
      { backlogFull: "return" },
    );
    if ("refused" in admitted) scheduleDiagnostic("schedule_backlog_full", subscription.id);
    await tx
      .update(projectSubscriptions)
      .set({ nextFireAt })
      .where(eq(projectSubscriptions.id, subscription.id));
    advancedProjectId = subscription.projectId;
    return admitted;
  });
  if (result && !("refused" in result)) wakeIntegrationRouting(db);
  // Routing may skip or follow up instead of creating a task, so the advanced
  // cursor announces itself to the Schedule pane's next-fire header.
  if (advancedProjectId !== null) await publishLoopChanged(db, advancedProjectId);
  return result;
}
/**
 * Admit one off-cycle run now under the same subscription fence as a tick.
 * The cron cursor stays put; overlap is decided later by routing.
 * Returns null when the schedule is missing or disabled.
 */
export async function runScheduleNow(
  db: AppDb,
  subscriptionId: string,
  options: { now?: Date } = {},
) {
  const result = await db.transaction(async (tx) => {
    const discovered = await readSchedule(tx, subscriptionId, false);
    if (!discovered) return null;
    await prepareInboxAdmissionAccount(tx, discovered.accountId);
    const subscription = await readSchedule(tx, subscriptionId, true);
    if (!subscription) return null;
    const now = await dueWorkTime(tx, options.now);
    return admitInboxOccurrence(tx, scheduleOccurrence(subscription, now, now, { manual: true }));
  });
  if (result) wakeIntegrationRouting(db);
  return result;
}
function scheduleTickCandidatesQuery(db: AppDb, now: Date, limit: number) {
  return db
    .select({ id: projectSubscriptions.id })
    .from(projectSubscriptions)
    .where(
      and(
        sql`${projectSubscriptions.provider} = 'schedule'`,
        sql`${projectSubscriptions.enabled}`,
        lte(projectSubscriptions.nextFireAt, now),
      ),
    )
    .orderBy(asc(projectSubscriptions.nextFireAt), asc(projectSubscriptions.id))
    .limit(limit);
}
function earliestScheduleCursorQuery(db: AppDb) {
  return db
    .select({ nextFireAt: projectSubscriptions.nextFireAt })
    .from(projectSubscriptions)
    .where(
      and(
        sql`${projectSubscriptions.provider} = 'schedule'`,
        sql`${projectSubscriptions.enabled}`,
        isNotNull(projectSubscriptions.nextFireAt),
      ),
    )
    .orderBy(asc(projectSubscriptions.nextFireAt))
    .limit(1);
}
/** One statement reads the clock and the earliest armed cursor, so an idle tick costs one read. */
function scheduleProbeSql(db: AppDb, clock: SQL) {
  return sql`SELECT ${clock} AS at, (${earliestScheduleCursorQuery(db)}) AS next_fire_at`;
}

export function createScheduleTickJob(db: AppDb): DueWorkPassJob {
  return {
    planCases: () => [
      {
        key: "integration-schedule-tick:probe",
        selectiveOn: ["next_fire_at"],
        orderedWorklistIndex: "project_subscriptions_schedule_due_idx",
        build: (db) => scheduleProbeSql(db, dbNow()),
      },
      {
        key: "integration-schedule-tick:claim",
        selectiveOn: ["next_fire_at"],
        build: (db) => scheduleTickCandidatesQuery(db, new Date(), 4).getSQL(),
      },
    ],
    name: "integration-schedule-tick",
    pollMs: 1000,
    concurrency: 4,
    claim: async (_connection, options, signal) => {
      const { now, next, rows } = await scheduleWorkerBoundary(async () => {
        const [probe] = (
          await db.execute<{ at: string | Date; next_fire_at: string | Date | null }>(
            scheduleProbeSql(db, options.now ? sql`${options.now}::timestamptz` : dbNow()),
          )
        ).rows;
        if (!probe) throw new Error("schedule probe returned no row");
        const now = new Date(probe.at);
        const next = probe.next_fire_at === null ? null : new Date(probe.next_fire_at);
        // An idle probe skips the scan; its earliest cursor arms the runner instead.
        if (signal?.aborted) return { now, next, rows: [] };
        const rows =
          next && next <= now ? await scheduleTickCandidatesQuery(db, now, options.limit) : [];
        return { now, next, rows };
      });
      if (rows.length === 0)
        return next && next > now
          ? { worked: false, nextDueInMs: next.getTime() - now.getTime() }
          : { worked: false };
      // Each tick is isolated so one failing schedule cannot stall the rest of the scan.
      let failed = false;
      for (const row of rows) {
        signal?.throwIfAborted();
        try {
          await tickSchedule(db, row.id, { now });
        } catch {
          failed = true;
        }
      }
      if (failed) throw new Error("integration_schedule_failed");
      // The DB-only tick commits its cursor with admission.
      return { worked: rows.length > 0 };
    },
  };
}
