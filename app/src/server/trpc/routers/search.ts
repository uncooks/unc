import {
  aliasedTable,
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import {
  accounts,
  agents,
  documents,
  events,
  memories,
  memoryKinds,
  members,
  projects,
  roles,
  taskStates,
  tasks,
  users,
  workflows,
} from "@/server/db/schema";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import {
  buildSearchTsQueries,
  chatTextVec,
  headlineSql,
  normalizeSearchText,
} from "@/server/db/text-search";
import { loadDocumentAuthorityProjections, notReleasedSql } from "@/server/engine/documents";
import { protectedProcedure, router } from "@/server/trpc/init";
import {
  compositeTaskEntitySelect,
  materializeSelectedTaskEntity,
} from "@/server/task-state/card-projection";
import { taskStatePredicateOrMissing } from "@/server/task-state/query";

import {
  HL_START,
  HL_STOP,
  SEARCH_GROUPS,
  SEARCH_QUERY_MAX_CHARS,
  type SearchGroup,
} from "@/lib/search-highlight";
import { formatDocumentRevisionRef, formatTaskRef } from "@/lib/unc-ref";
import { parseTaskNumber, TASK_EVENT_ID_RE } from "@/lib/entity-urls";
import type { AppDb } from "@/server/db/client";

/**
 * `ts_headline` options, passed as a BOUND PARAMETER rather than inlined into
 * the SQL text — the sentinels are control characters, and threading them
 * through a SQL string literal would mean hand-escaping them at every call
 * site. One fragment, short enough for a single truncated line in a palette row.
 */
const HEADLINE_OPTS =
  `StartSel=${HL_START}, StopSel=${HL_STOP}, MaxWords=18, MinWords=6, ` +
  `ShortWord=3, MaxFragments=1, FragmentDelimiter= … , HighlightAll=FALSE`;

/**
 * Per-group row cap. "All" mode shows a few of each so every group stays
 * visible above the fold; narrowing to a single group trades that breadth for
 * depth. Both are well under any pagination need — the palette is a jump-to,
 * not a report.
 */
const LIMIT_ALL = 5;
const LIMIT_FOCUSED = 25;

/**
 * Task kinds the palette will surface. Mirrors `task.searchAll`: `manager`
 * tasks are excluded because a manager task is the user's private conversation
 * with their manager agent and has no sidebar row or reachable URL — a result
 * pointing there would be a dead end.
 */
export const SEARCHABLE_TASK_KINDS = ["regular", "goal", "collab"] as const;

/**
 * A task in the Archive: closed with a final outcome, or an error the user
 * archived. Reads `task_states`, so the query must join it. A task with no
 * state row is not archived.
 */
export const archivedTaskSql: SQL =
  and(
    eq(taskStates.phase, "closed"),
    or(
      inArray(taskStates.outcome, ["success", "abandoned"]),
      and(eq(taskStates.outcome, "error"), isNotNull(tasks.errorArchivedAt)),
    ),
  ) ?? sql`false`;

/**
 * Scoring bonuses for the Tasks groups, and the ceiling on how much a plan can
 * contribute. All three exist because `ts_rank` under an OR'd query barely
 * rewards covering more of the query.
 *
 * Measured against real rows for the query `update claude config`, which
 * `toOrQuery` relaxes to `update OR claude OR config`. Postgres's `calc_rank_or`
 * divides the summed per-term rank by the number of query terms, so:
 *
 * - a task whose brief holds all three words (weight B, no title) scores 0.24317;
 * - a task whose title holds only `config`, once (weight A), scores 0.20264.
 *
 * One A-weight word is worth ~2.5 B-weight ones, and covering three times as
 * much of the query is worth 20%. Meanwhile an uncapped plan rank adds +0.061
 * for a short plan and +0.097 for a long one, i.e. more than that entire gap —
 * and only tasks that have already been planned have a plan at all, so the
 * bonus quietly favours tasks that already ran.
 *
 * `PHRASE_BONUS` is the big one on purpose: the words appearing adjacent and in
 * order is the strongest evidence available that the searcher typed the thing
 * they are looking for. `COVERAGE_BONUS` is the weaker "every term is in there
 * somewhere". Both are constant for a single-word query, so they cannot disturb
 * the weight ordering within one — they only separate rows a multi-word query
 * would otherwise leave nearly tied.
 */
const PHRASE_BONUS = 0.25;
const COVERAGE_BONUS = 0.15;
const PLAN_RANK_CAP = 0.05;

/**
 * Rank added to the task whose number is the query (`1123` or `#1123`). Text
 * ranks stay well under 1, so the numbered task leads its group.
 */
const NUMBER_BONUS = 10;

/** The task number a query names: canonical decimal, optional leading `#`. */
export function searchTaskNumber(trimmed: string): number | null {
  return parseTaskNumber(trimmed.startsWith("#") ? trimmed.slice(1) : trimmed);
}

/** Event types whose payload carries chat prose in `payload.text`. Must stay in
 *  sync with the partial predicate on `events_chat_text_vec_idx`, or the
 *  Messages query silently drops to a sequential scan over the largest table in
 *  the schema. Extending the predicate is a generated migration. */
export const CHAT_EVENT_TYPES = ["UserChat", "AgentMessage"] as const;
/** The other side of a Discard: a `UserChatCancelled` naming the chat it hides. */
const cancelledChat = aliasedTable(events, "cancel");

/**
 * Chat rows the task page can still show: prose events of a searchable task
 * kind, after the task's conversation reset floor (`/clear`, `/new`), and not
 * discarded. Joins `tasks`. Shared by the palette's Messages group and the
 * page-side `messageTarget` lookup, so a hit never names a message the page
 * hides.
 *
 * The discard probe is served by `events_user_chat_cancelled_trigger_idx`.
 */
function searchableChatEventPredicate(): SQL {
  return (
    and(
      inArray(events.eventType, CHAT_EVENT_TYPES),
      inArray(tasks.kind, SEARCHABLE_TASK_KINDS),
      sql`(${tasks.eventsVisibleAfterId} IS NULL OR ${events.id} > ${tasks.eventsVisibleAfterId})`,
      sql`NOT EXISTS (SELECT 1 FROM ${events} AS ${sql.identifier("cancel")} WHERE ${cancelledChat.eventType} = 'UserChatCancelled' AND (${cancelledChat.payload}->>'triggeringEventId') = ${events.id} AND ${cancelledChat.taskId} = ${events.taskId})`,
    ) ?? sql`false`
  );
}

const NON_TASK_SEARCH_GROUPS = ["document", "memory", "message", "workflow", "role"] as const;
type NonTaskSearchGroup = (typeof NON_TASK_SEARCH_GROUPS)[number];

const everythingInputSchema = z.object({
  query: z.string().max(SEARCH_QUERY_MAX_CHARS),
  /** Absent/empty = search every group ("All" chip). */
  groups: z.array(z.enum(SEARCH_GROUPS)).max(SEARCH_GROUPS.length).optional(),
  /** Narrow every group to one project. The membership join still enforces access. */
  projectId: z.string().min(1).optional(),
});

type EverythingInput = z.infer<typeof everythingInputSchema>;

/**
 * Columns every group's hits subquery carries. `prn` is the per-project row
 * number that interleaves projects; `total` is `count(*) over ()`, evaluated
 * before LIMIT, so it is the group's full match count.
 */
const hitPrn = (order: SQL) =>
  sql<number>`row_number() over (partition by ${projects.id} order by ${order})`.as("hit_prn");
const hitTotal = () => sql<number>`count(*) over ()`.as("hit_total");

/** Splits the group total off decorated rows. Every row carries the same total. */
function withTotal<T extends { total: number | string }>(
  rows: T[],
): { rows: Omit<T, "total">[]; total: number } {
  return {
    rows: rows.map(({ total: _total, ...row }) => row),
    total: Number(rows[0]?.total ?? 0),
  };
}

function searchScope(input: EverythingInput, userId: string) {
  const trimmed = normalizeSearchText(input.query).trim();
  const active = new Set<SearchGroup>(
    input.groups && input.groups.length > 0 ? input.groups : SEARCH_GROUPS,
  );
  const limit = active.size === 1 ? LIMIT_FOCUSED : LIMIT_ALL;
  // Strict and phrase queries only affect rank. The relaxed `match` query owns
  // recall, so these bonuses cannot remove a result.
  const queries = buildSearchTsQueries(trimmed);
  const tsq = queries.match;
  const tsqStrict = queries.strict;
  const tsqPhrase = queries.phrase;
  const taskNumber = searchTaskNumber(trimmed);
  const headline = (text: SQLWrapper) => headlineSql(text, queries, HEADLINE_OPTS, HL_START);
  const memberJoin = and(
    eq(members.organizationId, projects.accountId),
    eq(members.userId, userId),
    projectAccessSql(projects.id),
  );
  const inProject = (column: PgColumn) =>
    input.projectId ? eq(column, input.projectId) : undefined;
  // Uncorrelated, so each side probes its own GIN index once. A correlated
  // `search_vec @@ q OR EXISTS (plans …)` forces a scan of every task.
  const taskMatch = and(
    inProject(tasks.projectId),
    inArray(tasks.kind, SEARCHABLE_TASK_KINDS),
    sql`${tasks.id} IN (
      SELECT search_tasks.id FROM tasks AS search_tasks
      WHERE search_tasks.search_vec @@ ${tsq}
      UNION
      SELECT plans.task_id FROM plans
      WHERE plans.content_vec @@ ${tsq}
      ${
        taskNumber === null
          ? sql``
          : // Driven from projects so each probe uses tasks_project_number_uidx.
            sql`UNION
      SELECT number_tasks.id FROM projects AS number_projects
      JOIN tasks AS number_tasks
        ON number_tasks.project_id = number_projects.id AND number_tasks.number = ${taskNumber}::int`
      }
    )`,
  );
  const taskMatchFor = (archived: boolean) =>
    and(
      taskMatch,
      taskStatePredicateOrMissing(
        archived
          ? archivedTaskSql
          : or(
              ne(taskStates.phase, "closed"),
              isNull(taskStates.outcome),
              and(eq(taskStates.outcome, "error"), isNull(tasks.errorArchivedAt)),
            ),
      ),
    );
  return {
    trimmed,
    active,
    limit,
    tsq,
    headline,
    tsqStrict,
    tsqPhrase,
    taskNumber,
    memberJoin,
    inProject,
    taskMatchFor,
  };
}

type SearchScope = ReturnType<typeof searchScope>;

async function loadTaskSearchGroups(db: AppDb, scope: SearchScope) {
  if (scope.trimmed === "") return { backlog: [], archive: [], counts: { backlog: 0, archive: 0 } };
  const countOnly = async (archived: boolean) => {
    const [row] = await db
      .select({ c: sql<number>`count(*)`.mapWith(Number) })
      .from(tasks)
      .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .innerJoin(members, scope.memberJoin)
      .where(scope.taskMatchFor(archived));
    return row?.c ?? 0;
  };
  const group = async (archived: boolean) => {
    if (!scope.active.has(archived ? "archive" : "backlog")) {
      return { rows: [], total: await countOnly(archived) };
    }
    const planRank = sql<number>`COALESCE((
      SELECT MAX(ts_rank(plans.content_vec, ${scope.tsq}))
      FROM plans
      WHERE plans.task_id = tasks.id
    ), 0)`;
    const numberMatch =
      scope.taskNumber === null
        ? sql<boolean>`false`
        : sql<boolean>`${tasks.number} = ${scope.taskNumber}::int`;
    const rank = sql<number>`(
      ts_rank(${tasks.searchVec}, ${scope.tsq})
      + CASE WHEN ${numberMatch} THEN ${NUMBER_BONUS}::float4 ELSE 0 END
      + LEAST(${planRank}, ${PLAN_RANK_CAP}::float4)
      + CASE WHEN ${tasks.searchVec} @@ ${scope.tsqStrict} THEN ${COVERAGE_BONUS}::float4 ELSE 0 END
      + CASE WHEN ${tasks.searchVec} @@ ${scope.tsqPhrase} THEN ${PHRASE_BONUS}::float4 ELSE 0 END
    )`;
    const hits = db
      .select({
        id: tasks.id,
        prn: hitPrn(sql`${rank} DESC, ${tasks.number} DESC`),
        rank: rank.as("hit_rank"),
        number: tasks.number,
        total: hitTotal(),
      })
      .from(tasks)
      .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .innerJoin(members, scope.memberJoin)
      .where(scope.taskMatchFor(archived))
      .orderBy(sql`hit_prn`, sql`hit_rank DESC`, desc(tasks.number))
      .limit(scope.limit)
      .as("hits");
    const rows = await db
      .select({
        entity: compositeTaskEntitySelect,
        projectName: projects.slug,
        accountSlug: accounts.slug,
        creatorName: users.name,
        creatorImage: users.image,
        // The title already appears on the row, so use the supporting text for
        // the one-line match excerpt. `brief` is NOT NULL and defaults to empty.
        snippet: sql<string>`${scope.headline(sql`coalesce(nullif(${tasks.brief}, ''), ${tasks.content})`)}`,
        numberMatch: numberMatch.mapWith(Boolean),
        total: hits.total,
      })
      .from(hits)
      .innerJoin(tasks, eq(tasks.id, hits.id))
      .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .innerJoin(accounts, eq(accounts.id, projects.accountId))
      .innerJoin(users, eq(users.id, tasks.createdBy))
      .orderBy(hits.prn, sql`${hits.rank} DESC`, desc(hits.number));
    return withTotal(rows);
  };
  const [backlog, archive] = await Promise.all([group(false), group(true)]);
  const materialize = (rows: typeof backlog.rows) =>
    rows.map(({ entity, ...decoration }) => ({
      ...materializeSelectedTaskEntity(entity),
      ...decoration,
    }));
  return {
    backlog: materialize(backlog.rows),
    archive: materialize(archive.rows),
    counts: { backlog: backlog.total, archive: archive.total },
  };
}

export const searchRouter = router({
  /**
   * Whether a palette message hit still names a row the task page shows. The
   * page asks on every focus request before deciding a message is gone, since
   * the transcript it holds may simply not have replayed that far yet.
   */
  messageTarget: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        eventId: z.string().regex(TASK_EVENT_ID_RE),
      }),
    )
    .query(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .select({ id: events.id })
        .from(events)
        .innerJoin(tasks, eq(tasks.id, events.taskId))
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .innerJoin(
          members,
          and(
            eq(members.organizationId, projects.accountId),
            eq(members.userId, ctx.session.user.id),
            projectAccessSql(projects.id),
          ),
        )
        .where(
          and(
            eq(events.id, input.eventId),
            eq(events.taskId, input.taskId),
            eq(tasks.projectId, input.projectId),
            searchableChatEventPredicate(),
          ),
        )
        .limit(1);
      return { visible: row !== undefined };
    }),
  /** Task-only refresh for an open search envelope after an entity mutation. */
  taskGroups: protectedProcedure
    .input(everythingInputSchema)
    .query(({ ctx, input }) =>
      loadTaskSearchGroups(ctx.db, searchScope(input, ctx.session.user.id)),
    ),
  /**
   * Cross-entity, cross-project search backing the global ⌘K palette: one
   * round trip returns a separate, independently-ranked list per entity group.
   *
   * **Why grouped and not one merged list**: `ts_rank` is only meaningful
   * WITHIN one document population. A task's rank and a chat message's rank are
   * computed over different vectors with different weighting and wildly
   * different document lengths, so ordering them against each other would
   * produce a confident-looking but arbitrary sequence.
   *
   * **One query per group, in two phases.** A `hits` subquery runs the match
   * predicate with only ids and sort keys, interleaves projects, carries the
   * group total as `count(*) over ()` and applies LIMIT. The outer query joins
   * back by id and adds headlines, entity projections and display joins for
   * those rows only, so wide values (chat payloads, task projections) never
   * ride through the window sort for every match. A group the
   * caller did not ask for gets a count-only query, so the chip counts still
   * cover all seven groups.
   *
   * Every group is scoped by the same `projects → members(userId)` join the
   * rest of the app uses, so the palette can never widen a user's reach.
   *
   * `buildSearchTsQueries` OR-joins multi-word queries for recall, keeps
   * explicit websearch operators, matches every word as typed or split at `/`,
   * `.` and camelCase, and lets the last word match as a prefix. Empty or
   * whitespace-only queries short-circuit to empty groups.
   */
  everything: protectedProcedure
    .input(
      // Keep the full and task-only refresh inputs identical.
      everythingInputSchema,
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const scope = searchScope(input, userId);
      const { trimmed, active, limit, tsq, headline, memberJoin, inProject } = scope;
      if (trimmed === "") {
        return {
          backlog: [],
          archive: [],
          documents: [],
          memories: [],
          messages: [],
          workflows: [],
          roles: [],
          counts: {
            backlog: 0,
            archive: 0,
            document: 0,
            memory: 0,
            message: 0,
            workflow: 0,
            role: 0,
          },
        };
      }

      // Match predicates, shared by each group's hits subquery and its
      // count-only query, so a chip count always describes the population its
      // rows are drawn from.
      const chatDoc = chatTextVec(events.payload);
      const documentMatch = and(
        inProject(documents.projectId),
        eq(documents.state, "live"),
        notReleasedSql(),
        sql`${documents.searchVec} @@ ${tsq}`,
      );
      const memoryMatch = and(
        inProject(memories.projectId),
        ne(memoryKinds.name, UNC_KIND_NAME),
        sql`${memories.descriptionVec} @@ ${tsq}`,
      );
      // The match expression is character-identical to the partial expression
      // index `events_chat_text_vec_idx`, so the planner can use it.
      const messageMatch = and(
        inProject(tasks.projectId),
        searchableChatEventPredicate(),
        sql`${chatDoc} @@ ${tsq}`,
      );
      const workflowMatch = and(
        inProject(workflows.projectId),
        eq(workflows.isManagerWorkflow, false),
        sql`${workflows.deletedAt} IS NULL`,
        sql`${workflows.searchVec} @@ ${tsq}`,
      );
      const roleMatch = and(
        inProject(roles.projectId),
        sql`${roles.deletedAt} IS NULL`,
        sql`${roles.searchVec} @@ ${tsq}`,
      );

      const countCol = { c: sql<number>`count(*)`.mapWith(Number) };
      const countOnly: Record<NonTaskSearchGroup, () => Promise<{ c: number }[]>> = {
        document: () =>
          ctx.db
            .select(countCol)
            .from(documents)
            .innerJoin(projects, eq(projects.id, documents.projectId))
            .innerJoin(members, memberJoin)
            .where(documentMatch),
        message: () =>
          ctx.db
            .select(countCol)
            .from(events)
            .innerJoin(tasks, eq(tasks.id, events.taskId))
            .innerJoin(projects, eq(projects.id, tasks.projectId))
            .innerJoin(members, memberJoin)
            .where(messageMatch),
        memory: () =>
          ctx.db
            .select(countCol)
            .from(memories)
            .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
            .innerJoin(projects, eq(projects.id, memories.projectId))
            .innerJoin(members, memberJoin)
            .where(memoryMatch),
        workflow: () =>
          ctx.db
            .select(countCol)
            .from(workflows)
            .innerJoin(projects, eq(projects.id, workflows.projectId))
            .innerJoin(members, memberJoin)
            .where(workflowMatch),
        role: () =>
          ctx.db
            .select(countCol)
            .from(roles)
            .innerJoin(projects, eq(projects.id, roles.projectId))
            .innerJoin(members, memberJoin)
            .where(roleMatch),
      };
      /** Rows plus total for an active group; a bare count for an inactive one. */
      const groupResult = async <T>(
        group: NonTaskSearchGroup,
        load: () => Promise<{ rows: T[]; total: number }>,
      ): Promise<{ rows: T[]; total: number }> => {
        if (active.has(group)) return load();
        const [row] = await countOnly[group]();
        return { rows: [], total: row?.c ?? 0 };
      };

      // ---- Documents: `documents.search_vec` (title A, body B).
      const documentsQuery = async () => {
        const rank = sql<number>`ts_rank(${documents.searchVec}, ${tsq})`;
        const hits = ctx.db
          .select({
            id: documents.id,
            prn: hitPrn(sql`${rank} DESC, ${documents.updatedAt} DESC, ${documents.seq}`),
            rank: rank.as("hit_rank"),
            updatedAt: documents.updatedAt,
            seq: documents.seq,
            total: hitTotal(),
          })
          .from(documents)
          .innerJoin(projects, eq(projects.id, documents.projectId))
          .innerJoin(members, memberJoin)
          .where(documentMatch)
          .orderBy(sql`hit_prn`, sql`hit_rank DESC`, desc(documents.updatedAt), documents.seq)
          .limit(limit)
          .as("hits");
        const rows = await ctx.db
          .select({
            id: documents.id,
            seq: documents.seq,
            wire: sql<string>`'doc_' || ${documents.seq}::text`,
            title: documents.title,
            kind: documents.kind,
            placement: documents.placement,
            revisionId: documents.currentRevisionId,
            version: documents.version,
            sourceTaskId: documents.sourceTaskId,
            sourceTaskNumber: documents.sourceTaskNumber,
            retentionState: documents.retentionState,
            projectId: documents.projectId,
            projectName: projects.slug,
            accountSlug: accounts.slug,
            taskNumber: tasks.number,
            taskTitle: documents.sourceTaskTitle,
            updatedAt: documents.updatedAt,
            snippet: sql<string | null>`${headline(documents.body)}`,
            total: hits.total,
          })
          .from(hits)
          .innerJoin(documents, eq(documents.id, hits.id))
          .leftJoin(tasks, eq(tasks.id, documents.sourceTaskId))
          .innerJoin(projects, eq(projects.id, documents.projectId))
          .innerJoin(accounts, eq(accounts.id, projects.accountId))
          .orderBy(hits.prn, sql`${hits.rank} DESC`, desc(hits.updatedAt), hits.seq);
        return withTotal(rows);
      };

      // ---- Memories: lexical over description keeps type-ahead searches fast.
      // The hybrid ranker (`searchMemoriesForRole`) is tuned for an agent's recall
      // over a whole corpus and costs an embedding round trip per keystroke. Mirrors
      // `memory.list`'s filter (kind != 'unc') so what the palette finds is
      // exactly what the Memory tab can show.
      const memoriesQuery = async () => {
        const rank = sql<number>`ts_rank(${memories.descriptionVec}, ${tsq})`;
        const hits = ctx.db
          .select({
            id: memories.id,
            prn: hitPrn(sql`${rank} DESC, ${memories.seq} DESC`),
            rank: rank.as("hit_rank"),
            seq: memories.seq,
            total: hitTotal(),
          })
          .from(memories)
          .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
          .innerJoin(projects, eq(projects.id, memories.projectId))
          .innerJoin(members, memberJoin)
          .where(memoryMatch)
          .orderBy(sql`hit_prn`, sql`hit_rank DESC`, desc(memories.seq))
          .limit(limit)
          .as("hits");
        const rows = await ctx.db
          .select({
            id: memories.id,
            seq: memories.seq,
            description: memories.description,
            kindName: memoryKinds.name,
            projectId: memories.projectId,
            projectName: projects.slug,
            accountSlug: accounts.slug,
            snippet: sql<string>`${headline(memories.content)}`,
            total: hits.total,
          })
          .from(hits)
          .innerJoin(memories, eq(memories.id, hits.id))
          .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
          .innerJoin(projects, eq(projects.id, memories.projectId))
          .innerJoin(accounts, eq(accounts.id, projects.accountId))
          .orderBy(hits.prn, sql`${hits.rank} DESC`, desc(hits.seq));
        return withTotal(rows);
      };

      // ---- Messages: user + agent prose out of the event log. Within each
      // project they order by created_at DESC, then id DESC.
      const messagesQuery = async () => {
        const hits = ctx.db
          .select({
            id: events.id,
            prn: hitPrn(sql`${events.createdAt} DESC, ${events.id} DESC`),
            createdAt: events.createdAt,
            total: hitTotal(),
          })
          .from(events)
          .innerJoin(tasks, eq(tasks.id, events.taskId))
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .innerJoin(members, memberJoin)
          .where(messageMatch)
          .orderBy(sql`hit_prn`, desc(events.createdAt), desc(events.id))
          .limit(limit)
          .as("hits");
        const rows = await ctx.db
          .select({
            id: events.id,
            taskId: events.taskId,
            taskNumber: tasks.number,
            taskTitle: tasks.title,
            projectId: tasks.projectId,
            projectName: projects.slug,
            accountSlug: accounts.slug,
            eventType: events.eventType,
            createdAt: events.createdAt,
            /** Agent messages are authored by a wire name ("coordinator"),
             *  user messages by a person; exactly one join resolves per row. */
            agentName: agents.wireName,
            userName: users.name,
            userImage: users.image,
            snippet: sql<string>`${headline(sql`${events.payload}->>'text'`)}`,
            total: hits.total,
          })
          .from(hits)
          .innerJoin(events, eq(events.id, hits.id))
          .innerJoin(tasks, eq(tasks.id, events.taskId))
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .innerJoin(accounts, eq(accounts.id, projects.accountId))
          .leftJoin(agents, eq(agents.id, events.agentId))
          // `payload->>'userId'` is only present on UserChat rows; on
          // AgentMessage rows it is NULL and the join simply misses.
          .leftJoin(users, sql`${users.id} = ${events.payload}->>'userId'`)
          .orderBy(hits.prn, desc(hits.createdAt), desc(hits.id));
        return withTotal(rows);
      };

      const workflowsQuery = async () => {
        const rank = sql<number>`ts_rank(${workflows.searchVec}, ${tsq})`;
        const hits = ctx.db
          .select({
            id: workflows.id,
            prn: hitPrn(sql`${rank} DESC, ${workflows.name}`),
            rank: rank.as("hit_rank"),
            name: workflows.name,
            total: hitTotal(),
          })
          .from(workflows)
          .innerJoin(projects, eq(projects.id, workflows.projectId))
          .innerJoin(members, memberJoin)
          .where(workflowMatch)
          .orderBy(sql`hit_prn`, sql`hit_rank DESC`, workflows.name)
          .limit(limit)
          .as("hits");
        const rows = await ctx.db
          .select({
            id: workflows.id,
            name: workflows.name,
            description: workflows.description,
            isGoalWorkflow: workflows.isGoalWorkflow,
            projectId: workflows.projectId,
            projectName: projects.slug,
            accountSlug: accounts.slug,
            snippet: sql<string>`${headline(workflows.description)}`,
            total: hits.total,
          })
          .from(hits)
          .innerJoin(workflows, eq(workflows.id, hits.id))
          .innerJoin(projects, eq(projects.id, workflows.projectId))
          .innerJoin(accounts, eq(accounts.id, projects.accountId))
          .orderBy(hits.prn, sql`${hits.rank} DESC`, hits.name);
        return withTotal(rows);
      };

      const rolesQuery = async () => {
        const rank = sql<number>`ts_rank(${roles.searchVec}, ${tsq})`;
        const hits = ctx.db
          .select({
            id: roles.id,
            prn: hitPrn(sql`${rank} DESC, ${roles.name}`),
            rank: rank.as("hit_rank"),
            name: roles.name,
            total: hitTotal(),
          })
          .from(roles)
          .innerJoin(projects, eq(projects.id, roles.projectId))
          .innerJoin(members, memberJoin)
          .where(roleMatch)
          .orderBy(sql`hit_prn`, sql`hit_rank DESC`, roles.name)
          .limit(limit)
          .as("hits");
        const rows = await ctx.db
          .select({
            id: roles.id,
            name: roles.name,
            description: roles.description,
            isValidator: roles.isValidator,
            projectId: roles.projectId,
            projectName: projects.slug,
            accountSlug: accounts.slug,
            snippet: sql<string>`${headline(sql`coalesce(${roles.description}, '') || ' ' || coalesce(${roles.systemPrompt}, '')`)}`,
            total: hits.total,
          })
          .from(hits)
          .innerJoin(roles, eq(roles.id, hits.id))
          .innerJoin(projects, eq(projects.id, roles.projectId))
          .innerJoin(accounts, eq(accounts.id, projects.accountId))
          .orderBy(hits.prn, sql`${hits.rank} DESC`, hits.name);
        return withTotal(rows);
      };

      // Document authority runs on the returned document ids as soon as they
      // land, overlapping the other groups instead of trailing all of them.
      const documentsWithAuthority = async () => {
        const result = await groupResult("document", documentsQuery);
        const authority = await loadDocumentAuthorityProjections(ctx.db, result.rows);
        return { ...result, authority };
      };

      const [taskGroups, documentGroup, memoryGroup, messageGroup, workflowGroup, roleGroup] =
        await Promise.all([
          loadTaskSearchGroups(ctx.db, scope),
          documentsWithAuthority(),
          groupResult("memory", memoriesQuery),
          groupResult("message", messagesQuery),
          groupResult("workflow", workflowsQuery),
          groupResult("role", rolesQuery),
        ]);

      const projectedDocumentRows = documentGroup.rows.map((row) => {
        const projection = documentGroup.authority.get(row.id);
        if (!projection) throw new Error("document authority projection missing");
        if (row.version === null || row.title === null || row.kind === null) {
          throw new Error("reserved document escaped the search gate");
        }
        return {
          ...row,
          sourceTask: {
            id: row.sourceTaskId,
            wire:
              row.sourceTaskNumber === null
                ? null
                : formatTaskRef(row.projectName, row.sourceTaskNumber),
            title: row.taskTitle,
          },
          resultRef: formatDocumentRevisionRef(row.projectName, row.seq, row.version),
          backing: projection.backing,
          attachment: projection.attachment,
          access: projection.access,
          retention: projection.retention,
        };
      });

      return {
        backlog: taskGroups.backlog,
        archive: taskGroups.archive,
        documents: projectedDocumentRows,
        memories: memoryGroup.rows,
        messages: messageGroup.rows,
        workflows: workflowGroup.rows,
        roles: roleGroup.rows,
        counts: {
          ...taskGroups.counts,
          document: documentGroup.total,
          memory: memoryGroup.total,
          message: messageGroup.total,
          workflow: workflowGroup.total,
          role: roleGroup.total,
        },
      };
    }),
});
