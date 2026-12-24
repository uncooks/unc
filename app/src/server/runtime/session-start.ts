import { dbNow } from "@/server/db/sql-clock";

export interface RuntimeSessionStart {
  id: string;
  resumable: boolean;
  replaces?: string;
}

/** Apply a new session or promote the exact provisional session under the agent lock. */
export function sessionStartedValues(
  current: { sessionId: string | null; sessionProvisional: boolean },
  session: RuntimeSessionStart,
) {
  if (current.sessionId === session.id)
    return current.sessionProvisional && session.resumable
      ? { sessionProvisional: false }
      : undefined;
  if (
    current.sessionId === null
      ? current.sessionProvisional || session.replaces !== undefined
      : !current.sessionProvisional || session.replaces !== current.sessionId
  )
    return;
  return {
    sessionId: session.id,
    sessionProvisional: !session.resumable,
    sessionStartedAt: dbNow(),
  };
}
