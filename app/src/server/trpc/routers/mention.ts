import { listProjectForgeItems, ForgeItemsError } from "@/server/integrations/forge/items";
import { channelAttachmentBoundary } from "@/server/integrations/routing/manual-attachment";
import { forgeItemsQuerySchema } from "@/server/git/forge-schemas";
import { forgeLogicalCoordinatesSchema } from "@/server/integrations/forge/contracts";
import { and, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { parseStoredSeq } from "@/lib/pg-limits";
import { formatTaskRef, formatWireframeRef } from "@/lib/unc-ref";
import { tasks, taskStates, wireframes } from "@/server/db/schema";
import { containsPattern, mentionTitleTier } from "@/server/db/text-search";
import { getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { archivedTaskSql, SEARCHABLE_TASK_KINDS } from "@/server/trpc/routers/search";

/** One popover section's worth. The client ranks and caps again. */
export const MENTION_LIMIT_MAX = 20;
const MENTION_LIMIT_DEFAULT = 10;

const mentionInputSchema = z
  .object({
    projectId: z.string().min(1),
    query: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(MENTION_LIMIT_MAX).optional(),
  })
  .strict();

/** `12` or `#12` names a task by number. */
function taskNumberQuery(query: string): number | null {
  const match = /^#?(\d+)$/.exec(query);
  return match?.[1] === undefined ? null : parseStoredSeq(match[1]);
}

/**
 * `#` suggestions for entities that have no other title search. Both are
 * scoped to one project the caller is a member of, and match on title only:
 * a mention picks a thing by name, so body text is not a match.
 */
export const mentionRouter = router({
  forgeItems: protectedProcedure
    .input(z.strictObject({ projectId: z.string().min(1), query: forgeItemsQuerySchema }))
    .query(({ ctx, input, signal }) =>
      channelAttachmentBoundary(async () => {
        const userId = ctx.session.user.id;
        await getProjectForUser(ctx.db, userId, input.projectId);
        try {
          const result = await listProjectForgeItems(
            { db: ctx.db, projectId: input.projectId, signal },
            {
              state: "all",
              query: input.query.trim() || undefined,
            },
          );
          await getProjectForUser(ctx.db, userId, input.projectId);
          return {
            items: result.items
              .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
              .slice(0, MENTION_LIMIT_MAX)
              .map(({ channel, ref, title, url, updatedAt, state }) => ({
                ...forgeLogicalCoordinatesSchema.parse(channel.destination),
                provider: channel.provider,
                ref,
                title,
                url,
                updatedAt,
                state,
              })),
          };
        } catch (error) {
          if (error instanceof ForgeItemsError && error.code === "forge_not_connected")
            return { items: [] };
          throw error;
        }
      }),
    ),
  /**
   * Tasks by title, or by number for `12` / `#12`. The exact number match
   * ranks first, then title tiers and most recently updated. Manager tasks are excluded for the same reason the search palette
   * excludes them: they have no reachable page.
   */
  tasks: protectedProcedure.input(mentionInputSchema).query(async ({ ctx, input }) => {
    const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
    const query = input.query?.trim() ?? "";
    const number = taskNumberQuery(query);
    const archived = sql<boolean>`coalesce(${archivedTaskSql}, false)`;
    const rows = await ctx.db
      .select({ number: tasks.number, title: tasks.title, archived, updatedAt: tasks.updatedAt })
      .from(tasks)
      .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(
        and(
          eq(tasks.projectId, project.id),
          inArray(tasks.kind, SEARCHABLE_TASK_KINDS),
          query === ""
            ? undefined
            : or(
                and(
                  ilike(tasks.title, containsPattern(query)),
                  query.length === 1 ? sql`${mentionTitleTier(tasks.title, query)} < 3` : undefined,
                ),
                number === null ? undefined : eq(tasks.number, number),
              ),
        ),
      )
      .orderBy(
        ...(number === null ? [] : [sql`(${tasks.number} = ${number}) desc`]),
        ...(query ? [mentionTitleTier(tasks.title, query)] : []),
        desc(tasks.updatedAt),
        desc(tasks.number),
      )
      .limit(input.limit ?? MENTION_LIMIT_DEFAULT);
    return rows.map((row) => ({
      ref: formatTaskRef(project.slug, row.number),
      number: row.number,
      title: row.title,
      archived: row.archived,
      updatedAt: row.updatedAt,
    }));
  }),

  /** Wireframes by title, most recently updated first. */
  wireframes: protectedProcedure.input(mentionInputSchema).query(async ({ ctx, input }) => {
    const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
    const query = input.query?.trim() ?? "";
    const rows = await ctx.db
      .select({ seq: wireframes.seq, title: wireframes.title, updatedAt: wireframes.updatedAt })
      .from(wireframes)
      .where(
        and(
          eq(wireframes.projectId, project.id),
          query === ""
            ? undefined
            : and(
                ilike(wireframes.title, containsPattern(query)),
                query.length === 1
                  ? sql`${mentionTitleTier(wireframes.title, query)} < 3`
                  : undefined,
              ),
        ),
      )
      .orderBy(
        ...(query ? [mentionTitleTier(wireframes.title, query)] : []),
        desc(wireframes.updatedAt),
        desc(wireframes.seq),
      )
      .limit(input.limit ?? MENTION_LIMIT_DEFAULT);
    return rows.map((row) => ({
      ref: formatWireframeRef(project.slug, row.seq),
      seq: row.seq,
      updatedAt: row.updatedAt,
      title: row.title,
    }));
  }),
});
