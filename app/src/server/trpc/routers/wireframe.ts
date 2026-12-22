import { WIREFRAME_RATIONALE_MAX } from "@/server/engine/wireframe-rationale-limit";
import { TRPCError } from "@trpc/server";
import { assertTrpcMarkdownDiagrams, commentBodyFields } from "@/server/trpc/markdown-diagrams";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import { MAX_PG_INTEGER } from "@/lib/pg-limits";
import { parseUncRef } from "@/lib/unc-ref";
import { wireframeDocumentInputSchema } from "@/lib/wireframe/document-schema";
import {
  createWireframe,
  discardUnattachedWireframe,
  getWireframeRevision,
  hashWireframeCommand,
  listUnattachedWireframes,
  listWireframeRevisions,
  reviseWireframe,
  WireframeConflictError,
  WireframeNotFoundError,
  WireframeValidationError,
} from "@/server/engine/wireframes";
import {
  submitWireframeComments,
  WireframeCommentsError,
} from "@/server/engine/wireframe-comments";
import { getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";

const wireframeRefSchema = z.string().refine((value) => {
  const ref = parseUncRef(value);
  return ref?.kind === "wireframe" || ref?.kind === "wireframeRevision";
}, "Expected a canonical wireframe ref");
const exactWireframeRefSchema = z
  .string()
  .refine(
    (value) => parseUncRef(value)?.kind === "wireframeRevision",
    "Expected an exact canonical wireframe revision ref",
  );
const rationaleSchema = z.string().trim().min(1).max(WIREFRAME_RATIONALE_MAX);
const commandIdSchema = z.uuid();

function commandHash(value: JsonValue): string {
  return hashWireframeCommand(value);
}

function asJsonValue(value: object): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function throwWireframeError(error: Error): never {
  if (error instanceof WireframeCommentsError || error.name === "WireframeCommentsError") {
    const kind = (error as WireframeCommentsError).kind;
    throw new TRPCError({
      code:
        kind === "conflict"
          ? "CONFLICT"
          : kind === "invalid"
            ? "BAD_REQUEST"
            : kind === "unavailable"
              ? "NOT_FOUND"
              : "PRECONDITION_FAILED",
      message: error.message,
    });
  }
  if (error instanceof WireframeConflictError || error.name === "WireframeConflictError") {
    throw new TRPCError({ code: "CONFLICT", message: error.message });
  }
  if (error instanceof WireframeNotFoundError || error.name === "WireframeNotFoundError") {
    throw new TRPCError({ code: "NOT_FOUND", message: error.message });
  }
  if (error instanceof WireframeValidationError || error.name === "WireframeValidationError") {
    throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
  }
  throw error;
}

export const wireframeRouter = router({
  submitComments: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          ref: exactWireframeRefSchema,
          commandId: commandIdSchema,
          comments: z
            .array(
              z
                .object({
                  elementId: z.string().min(1).max(100),
                  offsetX: z.number().int(),
                  offsetY: z.number().int(),
                  body: z.string().min(1),
                })
                .strict(),
            )
            .max(32),
          feedback: z.string().trim().min(1).max(4096).optional(),
        })
        .strict()
        .refine((input) => input.comments.length > 0 || Boolean(input.feedback), {
          message: "Provide a comment or some feedback",
        }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertTrpcMarkdownDiagrams([
        ...commentBodyFields("comments", input.comments),
        { field: "feedback", markdown: input.feedback },
      ]);
      try {
        return await submitWireframeComments(ctx.db, {
          ...input,
          userId: ctx.session.user.id,
        });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwWireframeError(error);
      }
    }),

  create: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          document: wireframeDocumentInputSchema,
          commandId: commandIdSchema,
          rationale: rationaleSchema,
          sourceTaskId: z.string().min(1).optional(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const requestHash = commandHash(
        asJsonValue({
          operation: "create",
          projectId: input.projectId,
          document: input.document,
          rationale: input.rationale,
          sourceTaskId: input.sourceTaskId ?? null,
        }),
      );
      try {
        return await createWireframe({
          db: ctx.db,
          actor: { kind: "human", projectId: input.projectId, userId: ctx.session.user.id },
          document: input.document,
          command: { id: input.commandId, requestHash },
          rationale: input.rationale,
          ...(input.sourceTaskId === undefined ? {} : { sourceTaskId: input.sourceTaskId }),
        });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwWireframeError(error);
      }
    }),

  revise: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          baseRef: exactWireframeRefSchema,
          document: wireframeDocumentInputSchema,
          commandId: commandIdSchema,
          rationale: rationaleSchema,
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const requestHash = commandHash(
        asJsonValue({
          operation: "revise",
          projectId: input.projectId,
          baseRef: input.baseRef,
          document: input.document,
          rationale: input.rationale,
        }),
      );
      try {
        return await reviseWireframe({
          db: ctx.db,
          actor: { kind: "human", projectId: input.projectId, userId: ctx.session.user.id },
          baseRef: input.baseRef,
          document: input.document,
          command: { id: input.commandId, requestHash },
          rationale: input.rationale,
        });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwWireframeError(error);
      }
    }),

  get: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), ref: exactWireframeRefSchema }).strict())
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      try {
        return await getWireframeRevision(ctx.db, input);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwWireframeError(error);
      }
    }),

  listRevisions: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          ref: wireframeRefSchema,
          cursor: z.number().int().positive().max(MAX_PG_INTEGER).optional(),
          limit: z.number().int().min(1).max(100).default(20),
        })
        .strip(),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      try {
        return await listWireframeRevisions(ctx.db, {
          projectId: input.projectId,
          ref: input.ref,
          limit: input.limit,
          ...(input.cursor === undefined ? {} : { beforeVersion: input.cursor }),
        });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwWireframeError(error);
      }
    }),

  listUnattached: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          limit: z.number().int().min(1).max(100).default(20),
          cursor: z
            .object({
              updatedAt: z.coerce.date(),
              seq: z.number().int().positive().max(MAX_PG_INTEGER),
            })
            .strict()
            .optional(),
        })
        .strict(),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      try {
        return await listUnattachedWireframes(ctx.db, input);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwWireframeError(error);
      }
    }),

  discard: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), currentRef: exactWireframeRefSchema }).strict())
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      try {
        return await discardUnattachedWireframe(ctx.db, input);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throwWireframeError(error);
      }
    }),
});
