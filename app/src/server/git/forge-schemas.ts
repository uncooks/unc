import { z } from "zod";
import { forgeWireIdSchema, pullRequestStatusSchema } from "./schemas";
export { forgeWireIdSchema } from "./schemas";
export const forgeWireTargetSchema = z.strictObject({
  kind: z.enum(["issue", "pr"]),
  number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
const boundedText = (max: number) =>
  z
    .string()
    .min(1)
    .refine((value) => Buffer.byteLength(value, "utf8") <= max);
const refName = boundedText(512).refine((value) => !/[\x00-\x1f\x7f]/.test(value));
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i);
export const forgeWireMarkerSchema = z
  .string()
  .max(256)
  .regex(/^<!-- unc:[A-Za-z0-9:_-]+ -->$/);
export const forgeWireReactionSchema = z.enum([
  "+1",
  "-1",
  "laugh",
  "confused",
  "heart",
  "hooray",
  "rocket",
  "eyes",
]);
export const forgeWireCommentReceiptSchema = z.strictObject({
  commentId: forgeWireIdSchema,
  url: z.url(),
  authorId: forgeWireIdSchema,
});
const expectedRepositoryId = forgeWireIdSchema;
const target = forgeWireTargetSchema;
const commentId = forgeWireIdSchema;
const body = boundedText(65536);
export const forgeConversationResultSchema = z
  .strictObject({
    messages: z
      .array(
        z.strictObject({
          id: forgeWireIdSchema,
          authorId: forgeWireIdSchema.nullable(),
          authorName: z.string().max(256).nullable(),
          body: z.string().refine((value) => Buffer.byteLength(value, "utf8") <= 4096),
          createdAt: z.iso.datetime(),
          url: z.url().nullable(),
          isBot: z.boolean(),
        }),
      )
      .max(100),
    truncated: z.boolean(),
  })
  .refine(
    (value) => value.messages.reduce((n, m) => n + Buffer.byteLength(m.body, "utf8"), 0) <= 65536,
  );
const targetKind = target.shape.kind;
const page = z.number().int().min(1).max(100);
export const forgeItemsQuerySchema = z.string().refine((query) => Array.from(query).length <= 256);
export const listForgeItemsInputSchema = z.strictObject({
  targetKind,
  state: z.enum(["open", "closed", "all"]),
  query: forgeItemsQuerySchema.optional(),
  page: page.optional(),
});
export const readForgeItemInputSchema = z.strictObject({
  targetKind,
  number: target.shape.number,
  includeConversation: z.boolean(),
  allowConfidential: z.boolean(),
});
const forgeItemAuthorSchema = z.strictObject({
  id: forgeWireIdSchema.optional(),
  login: z.string(),
  name: z.string().optional(),
  bot: z.boolean(),
});
const timestamp = z.iso.datetime({ offset: true });
const itemSummary = z.strictObject({
  targetKind,
  number: target.shape.number,
  title: z.string(),
  state: z.enum(["open", "closed", "merged"]),
  author: forgeItemAuthorSchema,
  labels: z.array(z.string()),
  updatedAt: timestamp,
  url: z.url(),
});
const itemBody = z.string().refine((value) => Buffer.byteLength(value, "utf8") <= 65536);
export const listForgeItemsResultSchema = z.strictObject({
  recoveryComplete: z.boolean().optional(),
  items: z.array(itemSummary).max(50),
  nextPage: page.optional(),
});
export const readForgeItemResultSchema = z.strictObject({
  item: itemSummary.extend({
    body: itemBody,
    confidential: z.boolean(),
    createdAt: timestamp,
  }),
  conversation: z
    .array(
      z.strictObject({
        id: forgeWireIdSchema,
        kind: z.enum(["comment", "review", "review_comment"]),
        author: forgeItemAuthorSchema,
        createdAt: timestamp,
        body: itemBody,
        path: z.string().optional(),
        line: z.number().int().nonnegative().optional(),
      }),
    )
    .max(2000)
    .optional(),
  truncated: z.boolean(),
});
export const forgeOperationSchemas = [
  listForgeItemsInputSchema.extend({
    type: z.literal("listForgeItems"),
    recoveryBranch: z.string().min(1).max(512).optional(),
    expectedRepositoryId,
  }),
  readForgeItemInputSchema.extend({ type: z.literal("readForgeItem"), expectedRepositoryId }),
  z.strictObject({ type: z.literal("readConversation"), expectedRepositoryId, target }),
  z.strictObject({
    type: z.literal("getPostingIdentity"),
    expectedRepositoryId,
    appSlug: z
      .string()
      .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?$/)
      .max(100)
      .optional(),
  }),
  z.strictObject({ type: z.literal("getCommentTarget"), expectedRepositoryId, target }),
  z.strictObject({ type: z.literal("postComment"), expectedRepositoryId, target, body }),
  z.strictObject({
    type: z.literal("updateComment"),
    expectedRepositoryId,
    target,
    commentId,
    body,
  }),
  z.strictObject({ type: z.literal("deleteComment"), expectedRepositoryId, target, commentId }),
  z.strictObject({
    type: z.literal("addReaction"),
    expectedRepositoryId,
    target,
    commentId,
    reaction: forgeWireReactionSchema,
    authorId: forgeWireIdSchema,
  }),
  z.strictObject({
    type: z.literal("removeReaction"),
    expectedRepositoryId,
    target,
    commentId,
    reactionId: forgeWireIdSchema,
  }),
  z.strictObject({
    type: z.literal("findCommentByMarker"),
    expectedRepositoryId,
    target,
    marker: forgeWireMarkerSchema,
    authorId: forgeWireIdSchema,
  }),
  z.strictObject({
    type: z.literal("getPullRequestTarget"),
    expectedRepositoryId,
    number: target.shape.number,
  }),
  z.strictObject({
    type: z.literal("listOpenPullRequestsByHead"),
    expectedRepositoryId,
    headBranch: refName,
  }),
  z
    .strictObject({
      type: z.literal("resolveTagCommit"),
      expectedRepositoryId,
      tag: refName.optional(),
      objectSha: sha.optional(),
    })
    .refine(
      (v) => Boolean(v.tag) !== Boolean(v.objectSha),
      "Exactly one tag or objectSha is required",
    ),
] as const;
const deletion = z.strictObject({ status: z.enum(["deleted", "alreadyAbsent"]) });
const headRepository = z.strictObject({
  id: forgeWireIdSchema,
  fullPath: z.string().min(1).max(4096),
});
export const forgeOperationValueSchemas = {
  listForgeItems: listForgeItemsResultSchema,
  readForgeItem: readForgeItemResultSchema,
  readConversation: forgeConversationResultSchema,
  getPostingIdentity: z.strictObject({
    authorId: forgeWireIdSchema,
    login: boundedText(256).refine((value) => !/[\x00-\x1f\x7f]/.test(value)),
  }),
  getCommentTarget: z.strictObject({
    exists: z.literal(true),
    confidential: z.boolean(),
    state: z.enum(["open", "closed", "merged", "locked"]),
    locked: z.boolean().optional(),
  }),
  postComment: forgeWireCommentReceiptSchema,
  updateComment: forgeWireCommentReceiptSchema,
  deleteComment: deletion,
  addReaction: z.strictObject({ reactionId: forgeWireIdSchema }),
  removeReaction: deletion,
  findCommentByMarker: z.union([
    z.strictObject({ status: z.literal("found"), comment: forgeWireCommentReceiptSchema }),
    z.strictObject({ status: z.enum(["notFound", "ambiguous", "incomplete"]) }),
  ]),
  getPullRequestTarget: pullRequestStatusSchema
    .extend({ headRepository: headRepository.nullable() })
    .strict(),
  listOpenPullRequestsByHead: z.strictObject({
    pullRequests: z
      .array(z.strictObject({ number: target.shape.number, headSha: sha, headRepository }))
      .max(10),
    truncated: z.boolean(),
  }),
  resolveTagCommit: z.union([
    z.strictObject({ sha, annotated: z.boolean() }),
    z.strictObject({ status: z.literal("notFound") }),
  ]),
} as const;
