import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** The unclaimed deadline, shared by range predicates and their expression indexes. */
export function effectiveDueAtSql(due: SQLWrapper, retryNotBefore: SQLWrapper): SQL {
  return sql`greatest(${due}, coalesce(${retryNotBefore}, ${due}))`;
}

/** Deadline only for dispatched recycle-stop leases; other effects have no work on this arm. */
export function dispatchedStopLeaseDeadlineSql(columns: {
  effectKind: SQLWrapper;
  state: SQLWrapper;
  attemptState: SQLWrapper;
  leaseExpiresAt: SQLWrapper;
}): SQL {
  return sql`(CASE WHEN ${columns.effectKind} = 'runtime_stop' AND ${columns.state} = 'leased'
    AND ${columns.attemptState} = 'dispatched' THEN ${columns.leaseExpiresAt} END)`;
}

/** Closed notifications do not supply a push deadline to the claim indexes. */
export function pendingNotificationDeadlineSql(state: SQLWrapper, deadline: SQLWrapper): SQL {
  return sql`(CASE WHEN ${state} = 'pending' THEN ${deadline} END)`;
}

/** A non-live binding cannot be reclaimed by the scheduled pull lane. */
export function liveCanvasPullExpirySql(state: SQLWrapper, expiry: SQLWrapper): SQL {
  return sql`(CASE WHEN ${state} = 'live' THEN ${expiry} END)`;
}
