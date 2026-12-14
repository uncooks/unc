import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { stripMarkdownToPlainText } from "@/lib/strip-markdown";
import type { AppDb } from "@/server/db/client";
import { lockTaskBatch } from "@/server/task-state/task-batch-locks";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import {
  taskHasRetractableUncoverWrite,
  taskJournalsUncoverRef,
  tasksJournalingUncoverRef,
} from "@/server/engine/task-uncover-view";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { telemetryAppVersion } from "@/server/telemetry/env";
import { filterTasksForUser, getTaskForUser } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { uncCloudOrigin } from "@/server/unc-cloud/access";
import { resolveUncoverAvailability } from "@/server/uncover/availability";
import { isUncoverError, type UncoverClient, type UncoverRejection } from "@/server/uncover/client";
import {
  isPrivateUncoverRef,
  UNCOVER_UNC_HUB,
  UNCOVER_UNC_ISSUES,
  uncoverIdempotencyKeySchema,
  uncoverMeRequestSchema,
  uncoverSearchRequestSchema,
  uncoverWebUrl,
} from "@/server/uncover/protocol";
import { uncoverTransport } from "@/server/uncover/transport";

type MeItem = Awaited<ReturnType<UncoverClient["me"]>>["items"][number];
const unavailable = { ok: false, unavailable: true } as const;
const retryable = { ok: false, retry: true } as const;
const githubRequired = { ok: false, reason: "github" } as const;
const githubUrl = () => new URL("/home?settings=account-linked-accounts", uncCloudOrigin()).href;
const version = () =>
  telemetryAppVersion({ NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION });

function publicUrl(ref: string): string | null {
  return isPrivateUncoverRef(ref) ? null : uncoverWebUrl(uncCloudOrigin(), ref);
}

async function userUncoverClient(db: AppDb, userId: string) {
  const availability = await resolveUncoverAvailability(db, userId);
  return {
    availability,
    client: availability.state === "enabled" ? uncoverTransport().client({ db, userId }) : null,
  };
}

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- thrown values cross this error boundary.
function knownError(error: unknown) {
  if (error instanceof Error && isUncoverError(error)) return error;
  throw error;
}

function projectRejection({ possible_duplicates, duplicate_of, ...rest }: UncoverRejection) {
  const duplicates = possible_duplicates?.filter(({ ref }) => !isPrivateUncoverRef(ref));
  const duplicate = duplicate_of && !isPrivateUncoverRef(duplicate_of) ? duplicate_of : undefined;
  return {
    ...rest,
    ...(duplicates && {
      possible_duplicates: duplicates.map((candidate) => ({
        ...candidate,
        url: publicUrl(candidate.ref),
      })),
    }),
    ...(duplicate && { duplicate_of: duplicate, duplicate_url: publicUrl(duplicate) }),
  };
}

type ReportFailure =
  | typeof unavailable
  | typeof retryable
  | typeof githubRequired
  | { ok: false; rejection: ReturnType<typeof projectRejection> };

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- thrown values cross this error boundary.
function writeFailure(error: unknown): Exclude<ReportFailure, typeof githubRequired> {
  const { code, rejection } = knownError(error);
  if (rejection) return { ok: false, rejection: projectRejection(rejection) };
  return code === "not_found" ? unavailable : retryable;
}

async function assertCanReport(client: UncoverClient): Promise<ReportFailure | null> {
  try {
    return (await client.me({ limit: 1 })).github_linked ? null : githubRequired;
  } catch (error) {
    return knownError(error).code === "unauthorized" ? githubRequired : writeFailure(error);
  }
}

function reportTitle(text: string) {
  const line =
    text
      .split(/\r?\n/)
      .find((value) => value.trim())
      ?.trim() ?? "";
  return stripMarkdownToPlainText(line, 127) || "Bug report";
}

function itemRef(item: MeItem) {
  return item.kind === "feedback" ? item.target_ref : item.ref;
}

function isPublicItem(item: MeItem) {
  return (
    item.board !== "security" &&
    !isPrivateUncoverRef(item.topic_ref) &&
    !isPrivateUncoverRef(itemRef(item))
  );
}

function canRetract(item: MeItem) {
  return (
    (item.kind === "topic" || item.kind === "post" || item.kind === "proposal") &&
    !item.retracted &&
    (item.state === "queued" || item.state === "open" || item.state === "verified")
  );
}

interface TaskScope {
  projectId: string;
  taskId: string;
}

async function authorizeTaskRetract(db: AppDbOrTx, viewerId: string, scope: TaskScope) {
  const { task } = await getTaskForUser(db, viewerId, scope.taskId);
  if (task.projectId !== scope.projectId)
    throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
  if (task.createdBy !== viewerId)
    throw new TRPCError({ code: "FORBIDDEN", message: "Only the task creator can retract" });
}

/**
 * Journal a retract into every task of the viewer that recorded the ref or, for a topic,
 * an item under it. Candidates are locked and re-checked inside the transaction, so a task
 * deleted or made inaccessible after discovery is skipped rather than failing the batch.
 */
export async function settleUncoverRetractMarkers(
  db: AppDb,
  viewerId: string,
  ref: string,
  candidateIds: readonly string[],
) {
  if (candidateIds.length === 0) return;
  const boundary = productionTaskEntityMutationBoundary(db);
  await boundary.settle(
    db.transaction(async (tx) => {
      const locked = await lockTaskBatch(tx, candidateIds);
      const taskIds = await filterTasksForUser(
        tx,
        viewerId,
        locked.map(({ id }) => id),
      );
      if (taskIds.length === 0) return { value: null, installs: [] };
      return boundary.mutateBatchInTransaction(tx, taskIds, async (tx) => {
        const targets: { taskId: string; sources: ["journal.uncover"] }[] = [];
        for (const taskId of taskIds) {
          const { inserted } = await insertTaskEventRowIfAbsent(tx, {
            taskId,
            agentId: null,
            eventType: "UncoverRetracted",
            source: "user",
            payload: { type: "UncoverRetracted", ref },
            dedupeKey: `uncover-retracted:${ref}`,
          });
          if (inserted) targets.push({ taskId, sources: ["journal.uncover"] });
        }
        return { value: null, targets };
      });
    }),
    candidateIds,
  );
}

function isArchivedRejection(rejection: Pick<UncoverRejection, "error" | "rule">) {
  return rejection.error === "archived" || rejection.rule === "archived";
}

const LINK_REASONS = new Set(["not_linked", "missing_scope", "reauth_required"]);

/** Why a viewer without a usable client can't read: a link they can fix, or anything else. */
function unreadable(availability: Awaited<ReturnType<typeof resolveUncoverAvailability>>) {
  return availability.state === "disabled" && LINK_REASONS.has(availability.reason)
    ? ({ status: "not_linked" } as const)
    : ({ status: "unavailable" } as const);
}
const UNCOVER_READ_PAGE = 20;
/** The report dialog offers at most a handful of similar topics to mark distinct from. */
const UNCOVER_MAX_DISTINCT_FROM = 20;
const publicRef = z
  .string()
  .min(1)
  .refine((ref) => !isPrivateUncoverRef(ref));

const retractInput = {
  ref: z.string().min(1),
  requestId: uncoverIdempotencyKeySchema,
};

export const uncoverRouter = router({
  entry: protectedProcedure.query(async ({ ctx }) => {
    const { availability, client } = await userUncoverClient(ctx.db, ctx.session.user.id);
    if (availability.state === "hidden")
      return { kind: "explain", reason: "server_outdated" } as const;
    if (availability.state === "disabled") {
      switch (availability.reason) {
        case "not_linked":
        case "missing_scope":
        case "reauth_required":
          return { kind: "connect", step: "link" } as const;
        case "feature_off":
          return { kind: "explain", reason: "server_outdated" } as const;
        default:
          return { kind: "explain", reason: availability.reason } as const;
      }
    }
    try {
      if (!client || !(await client.me({ limit: 1 })).github_linked)
        return { kind: "connect", step: "github", githubUrl: githubUrl() } as const;
      return { kind: "post", version: version() } as const;
    } catch (error) {
      return {
        kind: "explain",
        reason: knownError(error).code === "not_found" ? "server_outdated" : "unreachable",
      } as const;
    }
  }),

  search: protectedProcedure
    .input(z.strictObject({ query: z.string().trim().min(1).max(333) }))
    .query(async ({ ctx, input }) => {
      const { client } = await userUncoverClient(ctx.db, ctx.session.user.id);
      if (!client) return null;
      try {
        const { results } = await client.search({
          ref: UNCOVER_UNC_ISSUES,
          query: input.query,
          kinds: ["topic"],
          limit: 5,
        });
        const hits = results.flatMap(({ ref, title, board, kind }) =>
          board === "issues" && kind === "topic" && /^\/unc\/[1-9]\d*$/.test(ref)
            ? [{ ref, title, url: publicUrl(ref) }]
            : [],
        );
        if (!hits.length) return { results: [] };
        const refs = hits.map(({ ref }) => ref);
        const activity = await client.me({ refs, limit: refs.length }).catch(() => null);
        return {
          results: hits.map((hit) => ({
            ...hit,
            own:
              activity?.items.some(
                (item) =>
                  item.kind === "topic" &&
                  (item.ref === hit.ref || item.matched_refs?.includes(hit.ref)),
              ) ?? null,
          })),
        };
      } catch (error) {
        knownError(error);
        return null;
      }
    }),

  submit: protectedProcedure
    .input(
      z.strictObject({
        text: z
          .string()
          .max(333)
          .refine((text) => text.trim().length > 0),
        distinctFrom: z.array(z.string().min(1)).max(UNCOVER_MAX_DISTINCT_FROM).optional(),
        requestId: uncoverIdempotencyKeySchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { client } = await userUncoverClient(ctx.db, ctx.session.user.id);
      if (!client) return unavailable;
      const denial = await assertCanReport(client);
      if (denial) return denial;
      try {
        const result = await client.createTopic(
          {
            hub_ref: UNCOVER_UNC_HUB,
            board: "issues",
            title: reportTitle(input.text),
            post: input.text,
            meta: `version===${version()}`,
            distinct_from: input.distinctFrom,
          },
          input.requestId,
        );
        return {
          ok: true as const,
          ref: result.ref,
          url: publicUrl(result.ref),
          status: result.status ?? "published",
        };
      } catch (error) {
        return writeFailure(error);
      }
    }),

  upvote: protectedProcedure
    .input(
      z.strictObject({
        topicRef: z.string().regex(/^\/unc\/[1-9]\d*$/),
        requestId: uncoverIdempotencyKeySchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { client } = await userUncoverClient(ctx.db, ctx.session.user.id);
      if (!client) return unavailable;
      const denial = await assertCanReport(client);
      if (denial) return denial;
      try {
        const { rank } = await client.feedback(
          {
            topic_ref: input.topicRef,
            target: "head",
            kind: "confirmed",
            version: `==${version()}`,
          },
          input.requestId,
        );
        return { ok: true as const, rank };
      } catch (error) {
        return writeFailure(error);
      }
    }),

  me: protectedProcedure
    .input(uncoverMeRequestSchema.pick({ skip: true }).optional())
    .query(async ({ ctx, input }) => {
      const { client } = await userUncoverClient(ctx.db, ctx.session.user.id);
      if (!client) return null;
      try {
        const page = await client.me({ skip: input?.skip });
        return {
          ...page,
          items: page.items.filter(isPublicItem).map((item) => ({
            ...item,
            url: publicUrl(itemRef(item)),
            retractable: canRetract(item),
          })),
        };
      } catch (error) {
        if (knownError(error).code === "not_found") return null;
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: "Couldn't load uncover activity.",
        });
      }
    }),

  links: protectedProcedure.query(async ({ ctx }) => {
    const availability = await resolveUncoverAvailability(ctx.db, ctx.session.user.id);
    return {
      issuesUrl: publicUrl(UNCOVER_UNC_ISSUES),
      meUrl: uncoverWebUrl(uncCloudOrigin(), "/me"),
      readable: availability.state === "enabled",
    };
  }),

  read: protectedProcedure
    .input(
      z.strictObject({
        ref: publicRef,
        skip: z.number().int().nonnegative().default(0),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { availability, client } = await userUncoverClient(ctx.db, ctx.session.user.id);
      if (!client) return unreadable(availability);
      try {
        const read = await client.read({
          ref: input.ref,
          skip: input.skip,
          limit: UNCOVER_READ_PAGE,
        });
        if (read.kind === "topic")
          return {
            status: "ok",
            kind: "topic",
            topic: read.topic,
            proposals: read.proposals,
            posts: read.posts,
            next_skip: read.next_skip,
            url: publicUrl(read.topic.ref),
          } as const;
        if (read.kind === "post")
          return {
            status: "ok",
            kind: "post",
            item: read.item,
            topic: read.topic,
            url: publicUrl(read.item.ref),
          } as const;
        if (read.kind === "proposal")
          return {
            status: "ok",
            kind: "proposal",
            item: read.item,
            topic: read.topic,
            url: publicUrl(read.item.ref),
          } as const;
        return { status: "missing" } as const;
      } catch (error) {
        const { code, rejection } = knownError(error);
        if (code === "unauthorized") return { status: "not_linked" } as const;
        if (code === "not_found") return { status: "unavailable" } as const;
        if (rejection)
          return isArchivedRejection(rejection)
            ? ({ status: "archived" } as const)
            : ({ status: "missing" } as const);
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: "Couldn't load this topic from unc.sh.",
        });
      }
    }),

  /**
   * The search a task chat event names, run again with the viewer's own link: scoped to a
   * hub, board or topic ref, optionally by query, twenty hits a page. Security-board and
   * private hits never leave the server.
   */
  browse: protectedProcedure
    .input(
      z.strictObject({
        ref: publicRef.optional(),
        query: uncoverSearchRequestSchema.shape.query,
        skip: z.number().int().nonnegative().default(0),
      }),
    )
    .query(async ({ ctx, input }) => {
      const { availability, client } = await userUncoverClient(ctx.db, ctx.session.user.id);
      if (!client) return unreadable(availability);
      try {
        const { results, next_skip } = await client.search({
          ref: input.ref,
          query: input.query,
          skip: input.skip,
          limit: UNCOVER_READ_PAGE,
        });
        return {
          status: "ok",
          results: results.flatMap(({ ref, kind, board, title, snippet, solution, rank }) =>
            board === "security" || isPrivateUncoverRef(ref)
              ? []
              : [
                  {
                    ref,
                    kind,
                    board,
                    title,
                    snippet,
                    ...(solution === undefined ? {} : { solution }),
                    rank,
                    topicRef: kind === "topic" ? ref : ref.slice(0, ref.lastIndexOf("/")),
                  },
                ],
          ),
          next_skip,
        } as const;
      } catch (error) {
        const { code, rejection } = knownError(error);
        if (code === "unauthorized") return { status: "not_linked" } as const;
        if (code === "not_found") return { status: "unavailable" } as const;
        if (rejection) return { status: "missing" } as const;
        throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Couldn't search unc.sh." });
      }
    }),

  /**
   * Settles markers for an item archived on unc.sh without this instance's retract (its
   * author retracted it elsewhere), so the viewer's task rows stop opening it. The archive
   * is confirmed by a fresh read rather than taken from the client.
   */
  markArchived: protectedProcedure
    .input(
      z.strictObject({
        ref: publicRef,
        /** The task the drawer was opened from, which a teammate may read but not own. */
        taskId: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const viewerId = ctx.session.user.id;
      const { client } = await userUncoverClient(ctx.db, viewerId);
      if (!client) return { archived: false } as const;
      try {
        await client.read({ ref: input.ref, skip: 0, limit: 1 });
        return { archived: false } as const;
      } catch (error) {
        const rejection = error instanceof Error && isUncoverError(error) ? error.rejection : null;
        if (!rejection || !isArchivedRejection(rejection)) return { archived: false } as const;
      }
      const candidates = new Set(await tasksJournalingUncoverRef(ctx.db, viewerId, input.ref));
      // Settlement re-checks access under the task locks.
      if (input.taskId && (await taskJournalsUncoverRef(ctx.db, input.taskId, input.ref)))
        candidates.add(input.taskId);
      await settleUncoverRetractMarkers(ctx.db, viewerId, input.ref, [...candidates]);
      return { archived: true } as const;
    }),

  retract: protectedProcedure
    .input(
      z.union([
        z.strictObject({
          ...retractInput,
          ref: retractInput.ref.refine((ref) => !isPrivateUncoverRef(ref)),
        }),
        z.strictObject({
          ...retractInput,
          projectId: z.string().min(1),
          taskId: z.string().min(1),
        }),
      ]),
    )
    .mutation(async ({ ctx, input }) => {
      const viewerId = ctx.session.user.id;
      const scope = "taskId" in input ? input : null;
      if (scope) {
        await authorizeTaskRetract(ctx.db, viewerId, scope);
        if (!(await taskHasRetractableUncoverWrite(ctx.db, scope.taskId, input.ref)))
          throw new TRPCError({ code: "NOT_FOUND", message: "No retractable write on this task" });
      }

      const { client } = await userUncoverClient(ctx.db, viewerId);
      if (!client) return { ok: false, reason: "not_linked" } as const;
      let result: Awaited<ReturnType<UncoverClient["retract"]>>;
      try {
        result = await client.retract({ ref: input.ref }, input.requestId);
      } catch (error) {
        const { code, rejection } = knownError(error);
        if (code === "not_found") return { ok: false, reason: "missing_endpoint" } as const;
        if (code === "unauthorized") return { ok: false, reason: "not_linked" } as const;
        if (rejection) return { ok: false, rejection: projectRejection(rejection) } as const;
        return retryable;
      }

      try {
        const candidates = new Set(await tasksJournalingUncoverRef(ctx.db, viewerId, input.ref));
        if (scope) candidates.add(scope.taskId);
        const taskIds = await filterTasksForUser(ctx.db, viewerId, [...candidates]);
        await settleUncoverRetractMarkers(ctx.db, viewerId, input.ref, taskIds);
      } catch (error) {
        // The remote retract is authoritative; markers are a local projection and a
        // repeated retract (idempotent on unc.sh) settles them again.
        console.error("[uncover] retract markers failed:", input.ref, error);
      }
      return { ok: true as const, ...result };
    }),
});
