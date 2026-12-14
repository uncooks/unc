import { and, desc, eq, or, sql, type SQL } from "drizzle-orm";
import { uncoverTitleIndex } from "@/lib/uncover-copy";
import {
  isPrivateUncoverRef,
  UNCOVER_WRITE_OPS,
  type UncoverToolMetadata,
  type UncoverWriteOp,
} from "@/lib/uncover-types";
import { events, tasks } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

type WriteRecord = UncoverToolMetadata & { op: UncoverWriteOp };
type ActivityRow = Pick<
  WriteRecord,
  "op" | "ref" | "board" | "title" | "excerpt" | "target" | "feedback"
> & {
  /** Canonical topic ref: the returned ref (topic) or its parent (post/proposal); feedback keeps its call's topic ref. */
  topicRef?: string;
  url: string | null;
  state?: "published" | "queued" | "archived";
  retracted: boolean;
  retractable: boolean;
};

function isPrivateRecord(record: UncoverToolMetadata) {
  return (
    record.private === true ||
    record.board === "security" ||
    [record.ref, record.topicRef, record.targetRef].some(
      (ref) => ref !== undefined && isPrivateUncoverRef(ref),
    )
  );
}

function isPublishedWrite(record: UncoverToolMetadata) {
  return record.outcome === "published" || record.outcome === "queued";
}

function isRetractableWrite(record: UncoverToolMetadata) {
  return (
    (record.op === "topic" || record.op === "post" || record.op === "proposal") &&
    isPublishedWrite(record) &&
    !!record.ref &&
    !isPrivateRecord(record)
  );
}

/** Only what actually happened on uncover: successful public writes and feedback. */
function isActivityRecord(record: UncoverToolMetadata): record is WriteRecord {
  if (!UNCOVER_WRITE_OPS.some((op) => op === record.op) || isPrivateRecord(record)) return false;
  return record.op === "feedback"
    ? record.outcome === "ok" && !!(record.targetRef ?? record.ref)
    : isPublishedWrite(record) && !!record.ref;
}

function parentRef(ref: string) {
  return ref.slice(0, ref.lastIndexOf("/"));
}

function canonicalTopicRef(record: WriteRecord) {
  if (record.op === "topic") return record.ref;
  if (record.op === "feedback") return record.topicRef;
  return record.ref ? parentRef(record.ref) : record.topicRef;
}

const recordRef = (record: WriteRecord) =>
  record.op === "feedback" ? (record.targetRef ?? record.ref) : record.ref;

async function taskRecords(db: AppDbOrTx, taskId: string, ref?: string) {
  const eventsWithMetadata = await db
    .select({ uncover: sql<UncoverToolMetadata>`${events.payload}->'uncover'` })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.eventType, "McpToolCall"),
        eq(events.source, "agent"),
        sql`jsonb_typeof(${events.payload}->'uncover') = 'object'`,
        ref === undefined ? undefined : sql`${events.payload}->'uncover'->>'ref' = ${ref}`,
      ),
    )
    .orderBy(desc(events.id));
  return eventsWithMetadata.map(({ uncover }) => uncover);
}

function latestWrites(records: UncoverToolMetadata[]) {
  const seen = new Set<string>();
  const writes: WriteRecord[] = [];
  for (const record of records) {
    if (!isActivityRecord(record)) continue;
    const key = JSON.stringify([record.op, recordRef(record), record.feedback]);
    if (seen.has(key)) continue;
    seen.add(key);
    writes.push(record);
    if (writes.length === 100) break;
  }
  return writes;
}

/** Authorize against exact writes across the journal, not the capped display rows. */
export async function taskHasRetractableUncoverWrite(db: AppDbOrTx, taskId: string, ref: string) {
  const records = await taskRecords(db, taskId, ref);
  return records.some(isRetractableWrite);
}

/**
 * Tasks matching `scope` whose journal holds a public activity row on `ref`: a successful
 * write of it, feedback on it, or a post/proposal/feedback directly under it (a retracted
 * topic archives its items). Exact string comparisons only: refs may contain LIKE
 * metacharacters.
 */
async function tasksWithUncoverActivityOn(db: AppDbOrTx, scope: SQL, ref: string) {
  const uncover = sql`${events.payload}->'uncover'`;
  const rows = await db
    .selectDistinct({ taskId: events.taskId })
    .from(events)
    .innerJoin(tasks, eq(tasks.id, events.taskId))
    .where(
      and(
        scope,
        eq(events.eventType, "McpToolCall"),
        eq(events.source, "agent"),
        sql`jsonb_typeof(${uncover}) = 'object'`,
        sql`coalesce((${uncover}->>'private')::boolean, false) = false`,
        or(
          and(
            sql`${uncover}->>'op' <> 'feedback'`,
            sql`${uncover}->>'outcome' in ('published', 'queued')`,
            or(
              sql`${uncover}->>'ref' = ${ref}`,
              and(
                sql`${uncover}->>'op' in ('post', 'proposal')`,
                sql`regexp_replace(${uncover}->>'ref', '/[^/]+$', '') = ${ref}`,
              ),
            ),
          ),
          and(
            sql`${uncover}->>'op' = 'feedback'`,
            sql`${uncover}->>'outcome' = 'ok'`,
            or(
              sql`coalesce(${uncover}->>'targetRef', ${uncover}->>'ref') = ${ref}`,
              sql`${uncover}->>'topicRef' = ${ref}`,
            ),
          ),
        ),
      ),
    );
  return rows.map(({ taskId }) => taskId);
}

/** Tasks `viewerId` created that hold activity on `ref`: where its archive marker lands. */
export function tasksJournalingUncoverRef(db: AppDbOrTx, viewerId: string, ref: string) {
  return tasksWithUncoverActivityOn(db, eq(tasks.createdBy, viewerId), ref);
}

/** Whether `taskId` holds activity on `ref`, whoever created the task. */
export async function taskJournalsUncoverRef(db: AppDbOrTx, taskId: string, ref: string) {
  return (await tasksWithUncoverActivityOn(db, eq(tasks.id, taskId), ref)).length > 0;
}

export async function resolveTaskUncover(db: AppDbOrTx, taskId: string, isTaskUser: boolean) {
  const records = await taskRecords(db, taskId);
  const writes = latestWrites(records);
  if (writes.length === 0) return [];
  const markers = await db
    .select({ ref: sql<string>`${events.payload}->>'ref'` })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.eventType, "UncoverRetracted"),
        eq(events.source, "user"),
      ),
    );
  const retractedRefs = new Set(markers.map(({ ref }) => ref));
  const titles = uncoverTitleIndex(records.filter((record) => !isPrivateRecord(record)));
  return writes.map<ActivityRow>((record) => {
    const { op, target, feedback } = record;
    const ref = recordRef(record);
    const topicRef = canonicalTopicRef(record);
    const archived =
      (ref !== undefined && retractedRefs.has(ref)) ||
      (topicRef !== undefined && retractedRefs.has(topicRef));
    const writeState =
      op === "feedback" || (record.outcome !== "published" && record.outcome !== "queued")
        ? undefined
        : record.outcome;
    return {
      op,
      ref,
      topicRef,
      url: ref ? (record.url ?? null) : null,
      board: record.board,
      title:
        op === "topic"
          ? record.title
          : ((topicRef ? titles.get(topicRef) : undefined) ??
            (record.topicRef ? titles.get(record.topicRef) : undefined)),
      excerpt: record.excerpt,
      target,
      feedback,
      state: op === "feedback" ? undefined : archived ? "archived" : writeState,
      retracted: archived,
      retractable: isTaskUser && !archived && isRetractableWrite(record),
    };
  });
}
