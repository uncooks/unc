import { and, eq } from "drizzle-orm";
import { getDb } from "@/server/db/client";
import { events } from "@/server/db/schema";
import {
  localPtyViewers,
  publishPtyOutputLocal,
  publishUiTaskEventLocal,
  publishUiTaskRawByVerbosityLocal,
  publishUiTaskRawLocal,
  reconnectUiSockets,
} from "@/server/ui/hub";
import {
  notifyFormerMembersLocal,
  publishUserSignalLocal,
  reconnectUserSockets,
} from "@/server/ui/user-hub";
import { publishNoticesLocally } from "@/server/engine/user-signals";
import { BrowserPublications, installBrowserPublications } from "./browser";
import { replicaTransport } from "./index";

export async function startBrowserPublications(): Promise<BrowserPublications> {
  const db = getDb();
  const publications = new BrowserPublications(db, replicaTransport(), {
    async deliver(message) {
      switch (message.type) {
        case "task-event":
          return publishUiTaskEventLocal(db, {
            taskId: message.taskId,
            id: message.eventId,
            load: async () => {
              const [row] = await db
                .select()
                .from(events)
                .where(and(eq(events.id, message.eventId), eq(events.taskId, message.taskId)))
                .limit(1);
              return row;
            },
          });
        case "task-raw":
          return publishUiTaskRawLocal(db, message.taskId, message.text);
        case "task-verbosity":
          return publishUiTaskRawByVerbosityLocal(db, message.taskId, message.texts);
        case "user":
          return publishUserSignalLocal(db, message.accountId, message.signal, message.recipient);
        case "notices":
          return publishNoticesLocally(db, message.accountId);
        case "former-members":
          notifyFormerMembersLocal(message.accountId, message.userIds);
          return;
      }
    },
    pty({ source, data }) {
      publishPtyOutputLocal(source, data);
    },
    reconnect() {
      reconnectUiSockets();
      reconnectUserSockets();
    },
    localPtyViewers,
  });
  installBrowserPublications(publications);
  await publications.start();
  return publications;
}
