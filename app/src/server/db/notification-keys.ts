import { sql, type SQLWrapper } from "drizzle-orm";

/** Only pending notifications supply a key to subject probes and their index. */
export function pendingNotificationSubjectSql(state: SQLWrapper, subject: SQLWrapper) {
  return sql<string | null>`(CASE WHEN ${state} = 'pending' THEN ${subject} END)`;
}
