import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { and, eq, inArray } from "drizzle-orm";
import type { RawData, WebSocket } from "ws";
import type { AppDb } from "@/server/db/client";
import { members, projects, tasks } from "@/server/db/schema";
import { hasUndeliveredUiEvents } from "@/server/ui/catch-up";
import {
  journalHeadsRequestSchema,
  type JournalHeadsRequest,
  type JournalHeadsResult,
} from "@/lib/journal-heads-wire";

/**
 * The tasks among `cursors` whose `/ws/ui` catch-up above the given cursor is
 * non-empty under `verbosity`. A task the user cannot see (the membership rule
 * of `getTaskForUser`) or that does not exist is left out, the same as a
 * current one.
 */
export async function readStaleJournals(
  db: AppDb,
  userId: string,
  { verbosity, cursors }: Pick<JournalHeadsRequest, "verbosity" | "cursors">,
): Promise<string[]> {
  if (cursors.length === 0) return [];
  const visible = await db
    .select({ id: tasks.id, eventsVisibleAfterId: tasks.eventsVisibleAfterId })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, userId)),
    )
    .where(
      and(
        projectAccessSql(tasks.projectId),
        taskVisibleToUserSql(userId),
        inArray(
          tasks.id,
          cursors.map((entry) => entry.taskId),
        ),
      ),
    );
  const floors = new Map(visible.map((row) => [row.id, row.eventsVisibleAfterId]));
  const stale: string[] = [];
  const seen = new Set<string>();
  for (const { taskId, cursor } of cursors) {
    if (!floors.has(taskId) || seen.has(taskId)) continue;
    seen.add(taskId);
    const undelivered = await hasUndeliveredUiEvents(db, {
      taskId,
      after: cursor,
      eventsVisibleAfterId: floors.get(taskId) ?? null,
      verbosity,
    });
    if (undelivered) stale.push(taskId);
  }
  return stale;
}

function rawToText(raw: RawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

function parseJournalHeadsRequest(raw: RawData): JournalHeadsRequest | null {
  try {
    const parsed = journalHeadsRequestSchema.safeParse(JSON.parse(rawToText(raw)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Queued `journalHeads` requests per socket before new ones are dropped. */
const JOURNAL_HEADS_MAX_PENDING = 4;

export interface UserSocketInbound {
  /** Auth succeeded: queued and later requests run as `userId`. */
  authorize(userId: string): void;
  /** Auth failed or the socket is closing: queued requests are dropped. */
  refuse(): void;
}

/**
 * Inbound `/ws/user` messages. Attached right at upgrade, before the async
 * session lookup, so a request the client sends as soon as the socket opens is
 * queued instead of lost. Requests run one at a time in arrival order once
 * `authorize` is called. Unparseable or invalid messages are ignored. When the
 * stale read throws, the reply lists every requested task, so the client
 * fetches them all as it would without this check.
 */
export function attachUserSocketInbound(ws: WebSocket, db: () => AppDb): UserSocketInbound {
  let settle: ((userId: string | null) => void) | undefined;
  const auth = new Promise<string | null>((resolve) => {
    settle = resolve;
  });
  let queue: Promise<void> = Promise.resolve();
  let pending = 0;
  const send = (result: JournalHeadsResult) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(result));
  };
  ws.on("message", (raw) => {
    const request = parseJournalHeadsRequest(raw);
    // Warm-up keeps one request in flight; a client queueing more is dropped
    // past this bound and its requester times out.
    if (request === null || pending >= JOURNAL_HEADS_MAX_PENDING) return;
    pending += 1;
    queue = queue.then(async () => {
      try {
        const userId = await auth;
        if (userId === null || ws.readyState !== ws.OPEN) return;
        let stale: string[];
        try {
          stale = await readStaleJournals(db(), userId, request);
        } catch (err) {
          console.error("[ws-user] journalHeads read failed:", err);
          stale = request.cursors.map((entry) => entry.taskId);
        }
        send({ type: "journalHeadsResult", requestId: request.requestId, stale });
      } finally {
        pending -= 1;
      }
    });
  });
  ws.on("close", () => {
    settle?.(null);
  });
  return {
    authorize: (userId) => {
      settle?.(userId);
    },
    refuse: () => {
      settle?.(null);
    },
  };
}
