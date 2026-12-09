import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { runtimes, type RuntimeStatus } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { runtimeSessionLiveSql } from "@/server/runtime/connection-lease";

/**
 * Asleep statuses: not connected, but a placement target whose demand waits
 * durably until the next handshake. `idle` is deliberately asleep and
 * wakeable; `queued` is waiting for its host to have capacity.
 */
export const ASLEEP_RUNTIME_STATUSES = [
  "idle",
  "queued",
] as const satisfies readonly RuntimeStatus[];
export type AsleepRuntimeStatus = (typeof ASLEEP_RUNTIME_STATUSES)[number];

export function isRuntimeAsleep(
  status: RuntimeStatus | null | undefined,
): status is AsleepRuntimeStatus {
  return (ASLEEP_RUNTIME_STATUSES as readonly (RuntimeStatus | null | undefined)[]).includes(
    status,
  );
}

/** `runtimes.status IN (<asleep statuses>)`. */
export function runtimeAsleepSql(): SQL {
  return sql`${runtimes.status} IN (${sql.join(
    ASLEEP_RUNTIME_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  )})`;
}

/**
 * Status written when a runtime's socket session ends. An asleep runtime
 * keeps its status so it remains placeable; any other status becomes
 * `disconnected`.
 */
export function statusAfterConnectionLossSql(): SQL<RuntimeStatus> {
  return sql<RuntimeStatus>`CASE WHEN ${runtimeAsleepSql()} THEN ${runtimes.status} ELSE 'disconnected' END`;
}

/** A fresh durable socket session, independent of this replica's socket map. */
export function runtimeConnectedSql(now?: Date | SQL): SQL {
  return sql`(${runtimes.status} = 'connected' AND ${runtimeSessionLiveSql({ now })})`;
}

/**
 * A placement target: a fresh durable session, or an asleep (`idle` or
 * `queued`) runtime. Demand placed on an asleep runtime waits durably until a
 * handshake; claims and sends still require {@link runtimeConnectedSql}.
 */
export function runtimePlaceableSql(now?: Date | SQL): SQL {
  return sql`((${runtimeConnectedSql(now)}) OR ${runtimeAsleepSql()})`;
}

export const RUNTIME_IDLE_MESSAGE = "Runtime is idle";
export const RUNTIME_QUEUED_MESSAGE = "Runtime is queued";

/** The refusal naming an asleep runtime's status, for paths that need it live now. */
export function asleepRuntimeMessage(status: RuntimeStatus): string {
  return status === "queued" ? RUNTIME_QUEUED_MESSAGE : RUNTIME_IDLE_MESSAGE;
}

export async function isRuntimePlaceableDb(
  db: AppDbOrTx,
  runtimeId: string,
  options: { now?: Date } = {},
): Promise<boolean> {
  const [row] = await db
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(and(eq(runtimes.id, runtimeId), runtimePlaceableSql(options.now)))
    .limit(1);
  return row !== undefined;
}

/**
 * The refusal for a path that needs a live runtime right now: names an asleep
 * runtime's status, otherwise returns the caller's own offline wording.
 */
export async function runtimeUnavailableMessage(
  db: AppDbOrTx,
  runtimeId: string,
  fallback: string,
): Promise<string> {
  const [row] = await db
    .select({ status: runtimes.status })
    .from(runtimes)
    .where(eq(runtimes.id, runtimeId))
    .limit(1);
  return row && isRuntimeAsleep(row.status) ? asleepRuntimeMessage(row.status) : fallback;
}

export async function isRuntimeConnectedDb(
  db: AppDbOrTx,
  runtimeId: string,
  options: { now?: Date } = {},
): Promise<boolean> {
  const [row] = await db
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(and(eq(runtimes.id, runtimeId), runtimeConnectedSql(options.now)))
    .limit(1);
  return row !== undefined;
}

export async function connectedRuntimeIdsDb(
  db: AppDbOrTx,
  options: { runtimeIds?: readonly string[]; now?: Date } = {},
): Promise<string[]> {
  if (options.runtimeIds?.length === 0) return [];
  const rows = await db
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(
      and(
        runtimeConnectedSql(options.now),
        options.runtimeIds ? inArray(runtimes.id, [...options.runtimeIds]) : undefined,
      ),
    )
    .orderBy(runtimes.id);
  return rows.map((row) => row.id);
}
