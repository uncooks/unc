import { DOCUMENT_RATIONALE_MAX } from "@/server/engine/document-rationale-limit";
import { TRPCError } from "@trpc/server";
import { assertTrpcMarkdownDiagrams, commentBodyFields } from "@/server/trpc/markdown-diagrams";
import { and, asc, count, desc, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { z } from "zod";

function assertLiveProjection<
  T extends {
    kind: string | null;
    title: string | null;
    body?: string | null;
    version: number | null;
    currentRevisionId: string | null;
  },
>(
  row: T,
): asserts row is T & {
  kind: string;
  title: string;
  body: string;
  version: number;
  currentRevisionId: string;
} {
  if (
    row.kind === null ||
    row.title === null ||
    row.body === null ||
    row.version === null ||
    row.currentRevisionId === null
  ) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Document not found" });
  }
}
import { DOCUMENT_LIMITS } from "@/lib/document-markdown";
import { MAX_PG_INTEGER } from "@/lib/pg-limits";
import {
  formatDocumentRevisionRef,
  formatTaskRef,
  parseDocumentTaskRefSource,
  parseUncRef,
} from "@/lib/unc-ref";
import { commandIdSchema } from "@/lib/task-state/commands";
import {
  documentBindings,
  documentChangelog,
  documentKinds,
  documentObservations,
  documentRevisions,
  documents,
  projects,
  slackCanvasBindingState,
  taskStates,
  tasks,
  taskAttachments,
} from "@/server/db/schema";
import { buildSearchTsQueries } from "@/server/db/text-search";
import { isMcpToolError } from "@/server/engine/delivery";
import {
  createDocumentAsHuman,
  deleteDocumentAsHuman,
  documentUnpinnedSql,
  getExactDocumentRevision,
  loadDocumentAuthorityProjections,
  listDocumentRevisions,
  notReleasedSql,
  promoteDocumentAsHuman,
  saveDocumentAsHuman,
} from "@/server/engine/documents";
import {
  advanceDocumentAttachmentFromAuthenticatedIngress,
  grantDocumentAttachmentFromAuthenticatedIngress,
  listAttachableDocuments,
  revokeDocumentAttachmentAsHuman,
  updateDocumentAttachmentAccessAsHuman,
} from "@/server/engine/document-attachments";
import {
  DocumentDiffCommentsError,
  submitDocumentDiffComments,
} from "@/server/engine/document-diff-comments";
import {
  DocumentDiffReadUnavailableError,
  readBrowserDocumentDiff,
  resolveBrowserDocumentProposalContext,
} from "@/server/engine/document-diff-reads";
import { remirrorCanvasDocument } from "@/server/integrations/slack/canvas-mirror";
import {
  pullEditableSlackCanvas,
  pullEditableSlackCanvasOutlastingLease,
  servingStoredOnStaleAuthority,
} from "@/server/integrations/slack/canvas-round-trip-service";
import { mutateEditableSlackCanvas } from "@/server/integrations/slack/canvas-mutation-service";
import { documentKindNameSchema } from "@/server/mcp/document-schemas";
import { resolveDocumentRoute, resolveProjectRoute } from "@/server/routing/resolve";
import { assertAdminOfAccount, getProjectForUser, getTaskForUser } from "@/server/trpc/access";
import {
  projectConfigTrpcError,
  withProjectConfigErrors,
} from "@/server/trpc/project-config-errors";
import {
  assertCreatableDocumentKind,
  createDocumentKind,
  deleteDocumentKind,
  updateDocumentKind,
} from "@/server/engine/document-kinds";
import { publishDocumentChanged } from "@/server/engine/user-signals";
import { DOCUMENT_DIFF_COMMENT_QUOTE_MAX } from "@/lib/document-diff-client";
import { protectedProcedure, router } from "@/server/trpc/init";

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const rationaleSchema = z.string().trim().min(1).max(DOCUMENT_RATIONALE_MAX);
const bodySchema = z.string().max(DOCUMENT_LIMITS.body);
const sourceTaskRefSchema = z.union([
  z.number().int().positive().max(MAX_PG_INTEGER),
  z.string().refine((value) => parseUncRef(value)?.kind === "task", {
    message: "Expected a task ref or task number",
  }),
]);

const exactDocumentProposalRefSchema = z
  .string()
  .refine(
    (value) => parseDocumentTaskRefSource(value)?.kind === "documentProposal",
    "Expected a canonical document proposal ref",
  );
const exactDocumentRevisionRefSchema = z
  .string()
  .refine(
    (value) => parseDocumentTaskRefSource(value)?.kind === "documentRevision",
    "Expected a canonical document revision ref",
  );
const documentRefSchema = z
  .string()
  .refine((value) => parseUncRef(value)?.kind === "document", "Expected a canonical document ref");
const resultAttemptRefSchema = z
  .string()
  .refine(
    (value) => parseUncRef(value)?.kind === "resultAttempt",
    "Expected a canonical Result attempt ref",
  );

function throwDocumentMutationError(error: Error): never {
  if (!isMcpToolError(error) || error.failure) throw error;
  if (/^conflict:/i.test(error.message)) {
    throw new TRPCError({ code: "CONFLICT", message: error.message });
  }
  if (/not found/i.test(error.message)) {
    throw new TRPCError({ code: "NOT_FOUND", message: error.message });
  }
  throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
}

const cursorSchema = z.object({
  updatedAt: z.coerce.date(),
  // Same integer bound as `getInputSchema.seq` — the cursor is round-tripped
  // through the client, so it is input like any other.
  seq: z.number().int().positive().max(MAX_PG_INTEGER),
});

const getInputSchema = z
  .object({
    projectId: z.string().min(1),
    documentId: z.string().min(1).optional(),
    // `documents.seq` is a Postgres `integer`. Unclamped, `seq: 3000000000`
    // passes zod, reaches `eq(documents.seq, …)` and Postgres raises "value out
    // of range for type integer" — a 500 where the answer is a validation
    // error. Canonical document refs in Markdown make the value arbitrary user
    // text, so this boundary applies the database's integer limit.
    seq: z.number().int().positive().max(MAX_PG_INTEGER).optional(),
    actingTaskId: z.string().min(1).optional(),
  })
  .refine((input) => (input.documentId === undefined) !== (input.seq === undefined), {
    message: "Provide exactly one of documentId or seq",
    path: ["documentId"],
  });

/** Every named task must be in the project and visible to the caller (manager privacy). */
async function assertVisibleTasks(
  db: AppDb,
  userId: string,
  projectId: string,
  taskIds: readonly (string | undefined)[],
): Promise<void> {
  const ids = [...new Set(taskIds.filter((id): id is string => id !== undefined))];
  if (!ids.length) return;
  const rows = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(eq(tasks.projectId, projectId), inArray(tasks.id, ids), taskVisibleToUserSql(userId)),
    );
  if (rows.length !== ids.length) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
  }
}

function taskMetadata(row: {
  taskId: string | null;
  taskNumber: number | null;
  taskTitle: string | null;
}) {
  return row.taskId !== null && row.taskNumber !== null && row.taskTitle !== null
    ? { id: row.taskId, number: row.taskNumber, title: row.taskTitle }
    : null;
}

function documentSequenceFromWire(wire: string): number {
  const ref = parseUncRef(wire);
  if (ref?.kind !== "document") {
    throw new Error(`Document engine returned an invalid document ref: ${wire}`);
  }
  return ref.documentSequence;
}

/**
 * Human-facing project document reads.
 *
 * Human writes use the same locked persistence core as agent writes, with an
 * exact document-version gate over one `title + kind + body`.
 */
export const documentRouter = router({
  proposalContext: protectedProcedure
    .input(
      z
        .object({
          proposalRef: exactDocumentProposalRefSchema,
          contextProjectId: z.string().min(1).optional(),
        })
        .strict(),
    )
    .query(async ({ ctx, input }) => {
      try {
        return await resolveBrowserDocumentProposalContext(ctx.db, {
          userId: ctx.session.user.id,
          proposalRef: input.proposalRef,
          ...(input.contextProjectId === undefined
            ? {}
            : { contextProjectId: input.contextProjectId }),
        });
      } catch (error) {
        if (!(error instanceof DocumentDiffReadUnavailableError)) throw error;
        throw new TRPCError({ code: "NOT_FOUND", message: error.message });
      }
    }),

  /**
   * Complete source-task options, independent of list pagination and filters.
   *
   * No UI calls this since the project documents index was removed — the Docs
   * pane lists by placement, not by source task. Kept deliberately: it is part
   * of the read contract `list`'s `sourceTaskId` filter is meant to be driven
   * with, and `tests/trpc/documents.test.ts` covers it. Not dead code.
   */
  sources: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .selectDistinctOn([documents.sourceTaskNumber], {
          id: tasks.id,
          number: documents.sourceTaskNumber,
          title: documents.sourceTaskTitle,
        })
        .from(documents)
        .leftJoin(tasks, eq(tasks.id, documents.sourceTaskId))
        .where(
          and(
            eq(documents.projectId, input.projectId),
            eq(documents.state, "live"),
            isNotNull(documents.sourceTaskNumber),
          ),
        )
        .orderBy(documents.sourceTaskNumber, desc(documents.updatedAt), desc(documents.seq));

      return rows.flatMap((row) =>
        row.number === null
          ? []
          : [
              {
                id: row.id,
                number: row.number,
                wire: formatTaskRef(project.slug, row.number),
                title: row.title,
                deleted: row.id === null,
              },
            ],
      );
    }),

  /**
   * Live document counts behind the Docs pane's group dividers: library
   * documents per kind (kinds with none are absent, ordered by name), and all
   * task-placement documents. Exact, so a collapsed group's count is the total
   * and not what one page loaded.
   */
  groupCounts: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .select({ placement: documents.placement, kind: documents.kind, count: count() })
        .from(documents)
        .where(
          and(
            eq(documents.projectId, input.projectId),
            eq(documents.state, "live"),
            notReleasedSql(),
          ),
        )
        .groupBy(documents.placement, documents.kind)
        .orderBy(asc(documents.kind));
      const library: { kind: string; count: number }[] = [];
      let task = 0;
      for (const row of rows) {
        if (row.placement === "task") task += row.count;
        else if (row.kind !== null) library.push({ kind: row.kind, count: row.count });
      }
      return { library, task };
    }),

  /**
   * A bounded, metadata-only project listing. The compound cursor mirrors the
   * complete order, so documents sharing an `updatedAt` cannot be skipped or
   * duplicated between pages.
   */
  list: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1).optional(),
          actingTaskId: z.string().min(1).optional(),
          sourceTaskId: sourceTaskRefSchema.optional(),
          placement: z.enum(["task", "library"]).optional(),
          kind: documentKindNameSchema.optional(),
          backing: z.enum(["native", "provider", "canvas"]).optional(),
          access: z.enum(["edit", "read_only"]).optional(),
          retention: z.enum(["pinned", "unpinned"]).optional(),
          verification: z.enum(["verified", "unverified", "unavailable"]).optional(),
          query: z.string().trim().max(200).optional(),
          limit: z.number().int().min(1).max(MAX_LIST_LIMIT).default(DEFAULT_LIST_LIMIT),
          cursor: cursorSchema.optional(),
        })
        .superRefine((input, context) => {
          if (input.access !== undefined && input.actingTaskId === undefined) {
            context.addIssue({
              code: "custom",
              path: ["access"],
              message: "actingTaskId is required for access filtering",
            });
          }
        }),
    )
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const actingTaskId = input.actingTaskId ?? input.taskId;
      await assertVisibleTasks(ctx.db, ctx.session.user.id, input.projectId, [
        input.taskId,
        input.actingTaskId,
      ]);

      const cursorCondition = input.cursor
        ? or(
            lt(documents.updatedAt, input.cursor.updatedAt),
            and(
              eq(documents.updatedAt, input.cursor.updatedAt),
              lt(documents.seq, input.cursor.seq),
            ),
          )
        : undefined;
      const liveBinding = sql`EXISTS (
        SELECT 1 FROM ${documentBindings} binding
        WHERE binding.document_id = ${documents.id} AND binding.state = 'live'
      )`;
      const canvasMirror = sql`EXISTS (
        SELECT 1 FROM ${documentBindings} mirror_binding
        INNER JOIN ${slackCanvasBindingState} mirror_state
          ON mirror_state.binding_id = mirror_binding.id
          AND mirror_state.project_id = mirror_binding.project_id
        WHERE mirror_binding.document_id = ${documents.id} AND mirror_binding.state <> 'removed'
      )`;
      const agentCanEdit =
        input.actingTaskId === undefined
          ? sql`false`
          : sql`NOT ${liveBinding} AND (
              EXISTS (
                SELECT 1 FROM ${taskAttachments} attachment
                WHERE attachment.document_id = ${documents.id}
                  AND attachment.task_id = ${input.actingTaskId}
                  AND attachment.kind = 'document'
                  AND attachment.revoked_at IS NULL AND NOT attachment.origin_pending
                  AND attachment.agent_access = 'edit'
              ) OR (
                ${documents.placement} = 'task'
                AND ${documents.sourceTaskId} = ${input.actingTaskId}
                AND EXISTS (
                  SELECT 1 FROM ${taskStates} acting_state
                  WHERE acting_state.task_id = ${input.actingTaskId}
                    AND acting_state.phase <> 'closed'
                )
              )
            )`;
      // The same pins the authority projection reports.
      const retained = sql`(
        ${documents.retentionState} = 'pinned' OR NOT ${documentUnpinnedSql(documents.id)}
      )`;
      const verified = sql`EXISTS (
        SELECT 1 FROM ${documentBindings} verified_binding
        INNER JOIN ${documentObservations} verified_observation
          ON verified_observation.id = verified_binding.current_observation_id
        WHERE verified_binding.document_id = ${documents.id}
          AND verified_binding.state = 'live'
          AND verified_observation.availability = 'available'
          AND verified_observation.verified_current_at IS NOT NULL
      )`;
      const unavailable = sql`EXISTS (
        SELECT 1 FROM ${documentBindings} unavailable_binding
        LEFT JOIN ${documentObservations} unavailable_observation
          ON unavailable_observation.id = unavailable_binding.current_observation_id
        WHERE unavailable_binding.document_id = ${documents.id}
          AND unavailable_binding.state = 'live'
          AND (
            unavailable_observation.id IS NULL
            OR unavailable_observation.availability IN ('unavailable', 'removed')
          )
      )`;
      const searchQuery = input.query?.trim();
      const tsq =
        searchQuery === undefined || searchQuery === ""
          ? undefined
          : buildSearchTsQueries(searchQuery).match;

      const parsedSourceTask =
        typeof input.sourceTaskId === "string" ? parseUncRef(input.sourceTaskId) : null;
      if (parsedSourceTask?.kind === "task" && parsedSourceTask.projectSlug !== project.slug) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Source task ref is not in this project",
        });
      }
      const sourceTaskNumber =
        typeof input.sourceTaskId === "number"
          ? input.sourceTaskId
          : parsedSourceTask?.kind === "task"
            ? parsedSourceTask.taskNumber
            : null;
      const rows = await ctx.db
        .select({
          id: documents.id,
          projectId: documents.projectId,
          seq: documents.seq,
          kind: documents.kind,
          title: documents.title,
          version: documents.version,
          placement: documents.placement,
          currentRevisionId: documents.currentRevisionId,
          sourceTaskId: documents.sourceTaskId,
          sourceTaskNumber: documents.sourceTaskNumber,
          sourceTaskTitle: documents.sourceTaskTitle,
          retentionState: documents.retentionState,
          createdAt: documents.createdAt,
          updatedAt: documents.updatedAt,
          taskId: tasks.id,
          taskNumber: tasks.number,
          taskTitle: tasks.title,
        })
        .from(documents)
        .leftJoin(tasks, eq(tasks.id, documents.sourceTaskId))
        .innerJoin(projects, eq(projects.id, documents.projectId))
        .where(
          and(
            eq(documents.projectId, input.projectId),
            eq(documents.state, "live"),
            input.taskId
              ? sql`(${documents.sourceTaskId} = ${input.taskId} OR EXISTS (
                  SELECT 1 FROM ${taskAttachments} a
                  WHERE a.document_id = ${documents.id} AND a.task_id = ${input.taskId} AND a.revoked_at IS NULL AND NOT a.origin_pending AND a.kind = 'document'
                ))`
              : // A task's own documents include ones a member deleted from the Library.
                notReleasedSql(),
            input.sourceTaskId !== undefined
              ? sourceTaskNumber === null
                ? sql`false`
                : eq(documents.sourceTaskNumber, sourceTaskNumber)
              : undefined,
            input.placement ? eq(documents.placement, input.placement) : undefined,
            input.kind ? eq(documents.kind, input.kind) : undefined,
            input.backing === "native" ? sql`NOT ${liveBinding}` : undefined,
            input.backing === "provider" ? liveBinding : undefined,
            input.backing === "canvas" ? canvasMirror : undefined,
            input.access === "edit" ? agentCanEdit : undefined,
            input.access === "read_only" ? sql`NOT ${agentCanEdit}` : undefined,
            input.retention === "pinned" ? retained : undefined,
            input.retention === "unpinned" ? sql`NOT ${retained}` : undefined,
            input.verification === "verified" ? verified : undefined,
            input.verification === "unverified"
              ? sql`${liveBinding} AND NOT ${verified}`
              : undefined,
            input.verification === "unavailable" ? unavailable : undefined,
            tsq === undefined ? undefined : sql`${documents.searchVec} @@ ${tsq}`,
            cursorCondition,
          ),
        )
        .orderBy(desc(documents.updatedAt), desc(documents.seq))
        .limit(input.limit + 1);

      const hasMore = rows.length > input.limit;
      const page = hasMore ? rows.slice(0, input.limit) : rows;
      const last = page.at(-1);
      const authority = await loadDocumentAuthorityProjections(ctx.db, page, actingTaskId);

      return {
        items: page.map((row) => {
          assertLiveProjection(row);
          const projection = authority.get(row.id);
          if (!projection) {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: "Document authority projection missing",
            });
          }
          return {
            id: row.id,
            projectId: row.projectId,
            seq: row.seq,
            kind: row.kind,
            title: row.title,
            version: row.version,
            placement: row.placement,
            revisionId: row.currentRevisionId,
            backing: projection.backing,
            canvasMirror: projection.canvasMirror,
            sourceTask: {
              id: row.taskId,
              wire:
                row.sourceTaskNumber === null
                  ? null
                  : formatTaskRef(project.slug, row.sourceTaskNumber),
              title: row.sourceTaskTitle,
              deleted: row.sourceTaskNumber !== null && row.taskId === null,
            },
            attachment: projection.attachment,
            access: projection.access,
            retention: projection.retention,
            resultRef: formatDocumentRevisionRef(project.slug, row.seq, row.version),
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            task: taskMetadata(row),
          };
        }),
        nextCursor:
          hasMore && last !== undefined ? { updatedAt: last.updatedAt, seq: last.seq } : null,
      };
    }),

  /** The whole body of one project-fenced document. */
  get: protectedProcedure.input(getInputSchema).query(async ({ ctx, input }) => {
    const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

    let selector;
    if (input.documentId !== undefined) {
      selector = eq(documents.id, input.documentId);
    } else if (input.seq !== undefined) {
      selector = eq(documents.seq, input.seq);
    } else {
      // `getInputSchema` rejects this before the resolver runs; retain a
      // fail-closed branch so TypeScript does not require a non-null assertion.
      throw new TRPCError({ code: "BAD_REQUEST", message: "Document identifier required" });
    }
    const documentSelect = {
      id: documents.id,
      projectId: documents.projectId,
      seq: documents.seq,
      kind: documents.kind,
      title: documents.title,
      body: documents.body,
      version: documents.version,
      placement: documents.placement,
      currentRevisionId: documents.currentRevisionId,
      sourceTaskId: documents.sourceTaskId,
      sourceTaskNumber: documents.sourceTaskNumber,
      sourceTaskTitle: documents.sourceTaskTitle,
      retentionState: documents.retentionState,
      releasedAt: documents.releasedAt,
      releaseRationale: documents.releaseRationale,
      createdAt: documents.createdAt,
      updatedAt: documents.updatedAt,
      taskId: tasks.id,
      taskNumber: tasks.number,
      taskTitle: tasks.title,
    };
    const rows = await ctx.db
      .select(documentSelect)
      .from(documents)
      .leftJoin(tasks, eq(tasks.id, documents.sourceTaskId))
      .where(and(eq(documents.projectId, input.projectId), eq(documents.state, "live"), selector))
      .limit(1);
    let document = rows[0];
    if (document === undefined) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Document not found" });
    }
    // Only an authorized task-scoped read reaches provider work.
    await assertVisibleTasks(ctx.db, ctx.session.user.id, input.projectId, [input.actingTaskId]);
    const pull = await servingStoredOnStaleAuthority(
      pullEditableSlackCanvasOutlastingLease(ctx.db, {
        projectId: input.projectId,
        documentId: document.id,
        actor: { kind: "user", userId: ctx.session.user.id },
      }),
    );
    // A pull that waited out a concurrent pull can report `unchanged` against
    // the revision that pull committed: reload whenever the revision moved.
    if (
      pull.kind === "content_changed" ||
      (pull.kind !== "busy" &&
        pull.kind !== "not_provider_backed" &&
        pull.documentRevisionId !== document.currentRevisionId)
    ) {
      const [fresh] = await ctx.db
        .select(documentSelect)
        .from(documents)
        .leftJoin(tasks, eq(tasks.id, documents.sourceTaskId))
        .where(
          and(
            eq(documents.projectId, input.projectId),
            eq(documents.id, document.id),
            eq(documents.state, "live"),
          ),
        )
        .limit(1);
      if (fresh) document = fresh;
    }
    assertLiveProjection(document);

    const [revision] = await ctx.db
      .select()
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.projectId, input.projectId),
          eq(documentRevisions.documentId, document.id),
          eq(documentRevisions.id, document.currentRevisionId),
        ),
      )
      .limit(1);
    if (!revision) {
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Current revision missing" });
    }
    const authority = (
      await loadDocumentAuthorityProjections(ctx.db, [document], input.actingTaskId)
    ).get(document.id);
    if (!authority) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Document authority projection missing",
      });
    }

    return {
      id: document.id,
      projectId: document.projectId,
      seq: document.seq,
      kind: document.kind,
      title: document.title,
      version: document.version,
      placement: document.placement,
      revision: {
        id: revision.id,
        version: revision.version,
        contentHash: revision.contentHash,
        createdAt: revision.createdAt,
      },
      sourceTask: {
        id: document.taskId,
        wire:
          document.sourceTaskNumber === null
            ? null
            : formatTaskRef(project.slug, document.sourceTaskNumber),
        title: document.sourceTaskTitle,
        deleted: document.sourceTaskNumber !== null && document.taskId === null,
      },
      backing: authority.backing,
      canvasMirror: authority.canvasMirror,
      attachment: authority.attachment,
      access: authority.access,
      retention: authority.retention,
      /** A member deleted it from the Library; it stays while something references it. */
      released:
        document.releasedAt === null
          ? null
          : { at: document.releasedAt, rationale: document.releaseRationale },
      resultRef: formatDocumentRevisionRef(project.slug, document.seq, revision.version),
      createdAt: document.createdAt,
      updatedAt: document.updatedAt,
      task: taskMetadata(document),
      body: document.body,
    };
  }),

  /**
   * Abandon this document's Slack canvas and provision a fresh one.
   *
   * The escape hatch from a terminal mirror status — `quarantined` above all,
   * which is otherwise carried forward forever and short-circuits every later
   * pass before it can recover itself. Deliberately account-member access, the
   * same as `update`/`delete`: it destroys a projection of the document, never
   * the document.
   */
  remirrorCanvas: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), documentId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const outcome = await remirrorCanvasDocument(ctx.db, input.projectId, input.documentId);
      if (outcome === "not_mirrored") {
        throw new TRPCError({ code: "NOT_FOUND", message: "This document has no Slack canvas" });
      }
      if (outcome === "busy") {
        throw new TRPCError({
          code: "CONFLICT",
          message: "The canvas is being updated right now — try again in a moment",
        });
      }
      if (outcome === "unavailable") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Canvas mirroring is being torn down for this project",
        });
      }
      return { ok: true as const };
    }),

  create: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          placement: z.enum(["task", "library"]),
          taskId: z.string().min(1).optional(),
          title: z.string().min(1).max(DOCUMENT_LIMITS.title),
          kind: documentKindNameSchema,
          body: z.string().max(DOCUMENT_LIMITS.body).optional(),
          rationale: rationaleSchema,
        })
        .superRefine((input, context) => {
          if (input.placement === "task" && input.taskId === undefined) {
            context.addIssue({ code: "custom", path: ["taskId"], message: "taskId is required" });
          }
          if (input.placement === "library" && input.taskId !== undefined) {
            context.addIssue({
              code: "custom",
              path: ["taskId"],
              message: "library documents do not take a taskId",
            });
          }
        }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertVisibleTasks(ctx.db, ctx.session.user.id, input.projectId, [input.taskId]);
      await assertTrpcMarkdownDiagrams([{ field: "body", markdown: input.body }]);
      try {
        const created = await createDocumentAsHuman(
          ctx.db,
          { projectId: input.projectId, userId: ctx.session.user.id },
          input,
        );
        return {
          id: created.id,
          seq: documentSequenceFromWire(created.wire),
          placement: created.placement,
          version: created.version,
          revisionId: created.revision.id,
          resultRef: created.resultRef,
        };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  promote: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        version: z.number().int().positive(),
        rationale: rationaleSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      try {
        const promoted = await promoteDocumentAsHuman(
          ctx.db,
          { projectId: input.projectId, userId: ctx.session.user.id },
          input,
        );
        return {
          id: promoted.id,
          placement: promoted.placement,
          version: promoted.version,
          revisionId: promoted.revision.id,
          resultRef: promoted.resultRef,
        };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  attach: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        taskId: z.string().min(1),
        revisionId: z.string().min(1),
        role: z.enum(["reference", "dependency"]),
        agentAccess: z.enum(["read", "edit"]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await getTaskForUser(ctx.db, ctx.session.user.id, input.taskId);
      try {
        return (
          await grantDocumentAttachmentFromAuthenticatedIngress(
            ctx.db,
            { projectId: input.projectId, userId: ctx.session.user.id },
            input,
          )
        ).attachment;
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  /** Change role/access of an existing attachment. `attach` keeps an existing grant as is. */
  updateAttachmentAccess: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        taskId: z.string().min(1),
        role: z.enum(["reference", "dependency"]),
        agentAccess: z.enum(["read", "edit"]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await getTaskForUser(ctx.db, ctx.session.user.id, input.taskId);
      try {
        return (
          await updateDocumentAttachmentAccessAsHuman(
            ctx.db,
            { projectId: input.projectId, userId: ctx.session.user.id },
            input,
          )
        ).attachment;
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  detach: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        taskId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await getTaskForUser(ctx.db, ctx.session.user.id, input.taskId);
      try {
        await revokeDocumentAttachmentAsHuman(
          ctx.db,
          { projectId: input.projectId, userId: ctx.session.user.id },
          input,
        );
        return { detached: true as const };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  revoke: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        taskId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await getTaskForUser(ctx.db, ctx.session.user.id, input.taskId);
      try {
        return await revokeDocumentAttachmentAsHuman(
          ctx.db,
          { projectId: input.projectId, userId: ctx.session.user.id },
          input,
        );
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  advance: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        taskId: z.string().min(1),
        revisionId: z.string().min(1),
        expectedConsumedRevisionId: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await getTaskForUser(ctx.db, ctx.session.user.id, input.taskId);
      try {
        return await advanceDocumentAttachmentFromAuthenticatedIngress(
          ctx.db,
          { projectId: input.projectId, userId: ctx.session.user.id },
          input,
        );
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  listAttachable: protectedProcedure
    .input(
      z.union([
        z
          .object({
            taskId: z.string().min(1),
            query: z.string().max(200).optional(),
            limit: z.number().int().min(1).max(100).optional(),
          })
          .strict(),
        z
          .object({
            projectId: z.string().min(1),
            query: z.string().max(200).optional(),
            limit: z.number().int().min(1).max(100).optional(),
          })
          .strict(),
      ]),
    )
    .query(async ({ ctx, input }) => {
      try {
        return await listAttachableDocuments(ctx.db, {
          userId: ctx.session.user.id,
          ...input,
        });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  diff: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          target: z.discriminatedUnion("kind", [
            z
              .object({
                kind: z.literal("proposal_diff"),
                proposalRef: exactDocumentProposalRefSchema,
              })
              .strict(),
            z
              .object({
                kind: z.literal("revision_diff"),
                documentRef: documentRefSchema,
                fromRef: exactDocumentRevisionRefSchema.nullable(),
                toRef: exactDocumentRevisionRefSchema,
              })
              .strict(),
          ]),
          resultAttemptRef: resultAttemptRefSchema.optional(),
        })
        .strict(),
    )
    .query(async ({ ctx, input }) => {
      try {
        return await readBrowserDocumentDiff(ctx.db, {
          ...input,
          userId: ctx.session.user.id,
        });
      } catch (error) {
        if (!(error instanceof DocumentDiffReadUnavailableError)) throw error;
        throw new TRPCError({ code: "NOT_FOUND", message: error.message });
      }
    }),

  submitDiffComments: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          commandId: commandIdSchema,
          target: z.discriminatedUnion("kind", [
            z
              .object({
                kind: z.literal("proposal_diff"),
                proposalRef: exactDocumentProposalRefSchema,
              })
              .strict(),
            z
              .object({
                kind: z.literal("revision_diff"),
                documentRef: documentRefSchema,
                fromRef: exactDocumentRevisionRefSchema.nullable(),
                toRef: exactDocumentRevisionRefSchema,
              })
              .strict(),
          ]),
          resultAttemptRef: resultAttemptRefSchema.optional(),
          feedback: z
            .string()
            .trim()
            .max(8192)
            .optional()
            .transform((value) => (value === "" ? undefined : value)),
          comments: z
            .array(
              z
                .object({
                  field: z.enum(["title", "kind", "body"]),
                  /** Comments anchor to the revised document only. */
                  side: z.literal("after"),
                  line: z.number().int().positive().max(MAX_PG_INTEGER).optional(),
                  quote: z.string().min(1).max(DOCUMENT_DIFF_COMMENT_QUOTE_MAX),
                  body: z.string().min(1).max(8192),
                })
                .strict(),
            )
            .max(200),
        })
        .strict()
        .refine((input) => input.comments.length > 0 || Boolean(input.feedback), {
          message: "Provide a comment or some feedback",
        }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertTrpcMarkdownDiagrams([
        { field: "feedback", markdown: input.feedback },
        ...commentBodyFields("comments", input.comments),
      ]);
      try {
        return await submitDocumentDiffComments(ctx.db, {
          ...input,
          userId: ctx.session.user.id,
        });
      } catch (error) {
        if (!(error instanceof DocumentDiffCommentsError)) throw error;
        if (error.kind === "conflict") {
          throw new TRPCError({ code: "CONFLICT", message: error.message });
        }
        if (error.kind === "no_coordinator") {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message });
        }
        throw new TRPCError({ code: "NOT_FOUND", message: error.message });
      }
    }),

  revisions: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        actingTaskId: z.string().min(1).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertVisibleTasks(ctx.db, ctx.session.user.id, input.projectId, [input.actingTaskId]);
      try {
        return await listDocumentRevisions(
          ctx.db,
          input.projectId,
          input.documentId,
          input.actingTaskId,
          project.slug,
        );
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  revision: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        revisionId: z.string().min(1),
        actingTaskId: z.string().min(1).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [doc] = await ctx.db
        .select({ seq: documents.seq, currentRevisionId: documents.currentRevisionId })
        .from(documents)
        .where(
          and(
            eq(documents.projectId, input.projectId),
            eq(documents.id, input.documentId),
            eq(documents.state, "live"),
          ),
        )
        .limit(1);
      if (!doc) throw new TRPCError({ code: "NOT_FOUND", message: "Document not found" });
      await assertVisibleTasks(ctx.db, ctx.session.user.id, input.projectId, [input.actingTaskId]);
      try {
        const exact = await getExactDocumentRevision(ctx.db, {
          projectId: input.projectId,
          projectSlug: project.slug,
          documentWire: `doc_${String(doc.seq)}`,
          revisionId: input.revisionId,
          actingTaskId: input.actingTaskId,
        });
        // Still the document's head: a drawer opened on an exact ref badges it
        // "Historical revision" only once a newer revision exists.
        return { ...exact, current: doc.currentRevisionId === exact.revisionId };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  /**
   * A revision page URL → its canonical document-revision ref.
   *
   * The URL carries the account and project slugs, so this resolves them the
   * way the revision page does. A non-member, a foreign account, a revision of
   * another document and an unknown id all get the same NOT_FOUND, so the
   * answer says nothing about what exists outside the caller's projects.
   */
  revisionRef: protectedProcedure
    .input(
      z
        .object({
          accountSlug: z.string().min(1).max(128),
          projectSlug: z.string().min(1).max(128),
          documentSeq: z.number().int().positive().max(MAX_PG_INTEGER),
          revisionId: z.string().min(1).max(128),
        })
        .strict(),
    )
    .query(async ({ ctx, input }) => {
      const notFound = () =>
        new TRPCError({ code: "NOT_FOUND", message: "Document revision not found" });
      const project = await resolveProjectRoute(
        ctx.db,
        ctx.session.user.id,
        input.accountSlug,
        input.projectSlug,
      );
      if (!project) throw notFound();
      const document = await resolveDocumentRoute(ctx.db, project.id, input.documentSeq);
      if (!document) throw notFound();
      const [revision] = await ctx.db
        .select({ version: documentRevisions.version })
        .from(documentRevisions)
        .where(
          and(
            eq(documentRevisions.projectId, project.id),
            eq(documentRevisions.documentId, document.id),
            eq(documentRevisions.id, input.revisionId),
          ),
        )
        .limit(1);
      if (!revision) throw notFound();
      return formatDocumentRevisionRef(project.slug, document.seq, revision.version);
    }),

  update: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        version: z.number().int().positive(),
        title: z.string().min(1).max(DOCUMENT_LIMITS.title),
        kind: documentKindNameSchema,
        body: bodySchema,
        rationale: rationaleSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTrpcMarkdownDiagrams([{ field: "body", markdown: input.body }]);
      try {
        const saved = await saveDocumentAsHuman(
          ctx.db,
          { projectId: input.projectId, userId: ctx.session.user.id },
          input,
        );
        return {
          id: saved.id,
          projectId: input.projectId,
          seq: documentSequenceFromWire(saved.wire),
          title: saved.title,
          kind: saved.kind,
          version: saved.version,
          body: saved.body,
          createdAt: saved.createdAt,
          updatedAt: saved.updatedAt,
        };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  providerPull: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return servingStoredOnStaleAuthority(
        pullEditableSlackCanvas(ctx.db, {
          ...input,
          force: true,
          actor: { kind: "user", userId: ctx.session.user.id },
        }),
      );
    }),

  providerUpdate: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        revisionId: z.string().min(1),
        observationId: z.string().min(1),
        commandId: z.string().min(1).max(256),
        title: z.string().min(1).max(DOCUMENT_LIMITS.title),
        body: bodySchema,
        rationale: rationaleSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTrpcMarkdownDiagrams([{ field: "body", markdown: input.body }]);
      try {
        // A conflict result carries `{base, slackLatest, proposed}` as
        // `{title, body}` plus the merge `conflicts`, so the editor can run
        // the same three-way merge it runs on a poll.
        return await mutateEditableSlackCanvas(ctx.db, {
          projectId: input.projectId,
          documentId: input.documentId,
          baseRevisionId: input.revisionId,
          baseObservationId: input.observationId,
          commandId: input.commandId,
          rationale: input.rationale,
          proposed: { title: input.title, body: input.body },
          actor: { kind: "user", userId: ctx.session.user.id },
        });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  delete: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        version: z.number().int().positive(),
        // Optional: a blank delete records a default rationale.
        rationale: z.string().trim().max(DOCUMENT_RATIONALE_MAX).default(""),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      try {
        const deleted = await deleteDocumentAsHuman(
          ctx.db,
          { projectId: input.projectId, userId: ctx.session.user.id },
          input,
        );
        return { ok: true as const, id: deleted.id, seq: deleted.seq, released: deleted.released };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwDocumentMutationError(error);
      }
    }),

  changelog: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        documentId: z.string().min(1),
        limit: z.number().int().min(1).max(100).default(50),
      }),
    )
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, project.accountId);
      // Rows carry the body change as a unified patch in `diff.body.patch`.
      return ctx.db
        .select()
        .from(documentChangelog)
        .where(
          and(
            eq(documentChangelog.projectId, input.projectId),
            eq(documentChangelog.documentIdSnapshot, input.documentId),
          ),
        )
        .orderBy(desc(documentChangelog.createdAt), desc(documentChangelog.documentVersion))
        .limit(input.limit);
    }),

  /* ——— Kinds ——— */

  kinds: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return ctx.db
        .select()
        .from(documentKinds)
        .where(eq(documentKinds.projectId, input.projectId))
        .orderBy(documentKinds.name);
    }),

  createKind: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        name: documentKindNameSchema,
        description: z.string().min(1).max(500),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Before the auth gate, as `memory.createKind` does: a reserved name is
      // wrong regardless of who is asking.
      try {
        assertCreatableDocumentKind(input.name);
      } catch (error) {
        throw projectConfigTrpcError(error);
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const created = await withProjectConfigErrors(() =>
        createDocumentKind(ctx.db, input.projectId, input),
      );
      await publishDocumentChanged(ctx.db, input.projectId);
      return created;
    }),

  /** Description only; see `engine/document-kinds.ts` for why kinds are not renameable. */
  updateKind: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        id: z.string().min(1),
        description: z.string().min(1).max(500),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const updated = await withProjectConfigErrors(() =>
        updateDocumentKind(ctx.db, input.projectId, input.id, input.description),
      );
      await publishDocumentChanged(ctx.db, input.projectId);
      return updated;
    }),

  deleteKind: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await withProjectConfigErrors(() => deleteDocumentKind(ctx.db, input.projectId, input.id));
      await publishDocumentChanged(ctx.db, input.projectId);
      return { ok: true as const };
    }),
});
