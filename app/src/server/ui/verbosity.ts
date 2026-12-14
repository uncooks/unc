import type { AppDb } from "@/server/db/client";
import { readUiPrefs } from "@/server/ui/ui-prefs";
import type { ChatVerbosity } from "@/lib/transcript-verbosity";
import type { Tx } from "@/server/task-state/tx";

/**
 * The task-chat verbosity stored for a user.
 *
 * Used where the server must decide on its own — `resolveTaskSnapshot`'s
 * `latestEventId`, which has to be filtered the same way the socket is or the
 * chat's catch-up check waits forever for an event it will never be sent.
 *
 * NOT used for the socket itself: that takes the mode from the client's query
 * string. The journal is keyed by what the client believes, and a server that
 * re-reads the DB opens a window where the two disagree and holes get written.
 * There is no security angle either way — `verbose` only reveals more of the
 * user's own already-authorized task events.
 */
export async function resolveChatVerbosity(db: AppDb | Tx, userId: string): Promise<ChatVerbosity> {
  return (await readUiPrefs(db, userId)).chatVerbose ? "verbose" : "concise";
}
