import { z } from "zod";
import { UNCOVER_BOARDS, UNCOVER_FEEDBACK_KINDS, UNCOVER_ITEM_STATES } from "@/lib/uncover-types";

export const UNCOVER_CLIENT_PROTOCOL_VERSION = 3;
export const UNCOVER_ACCEPTED_PROTOCOL_VERSIONS = [UNCOVER_CLIENT_PROTOCOL_VERSION] as const;
export const UNCOVER_SOLUTION_MAX_LENGTH = 200;

export const UNCOVER_API_BASE = "/over/api/v1";
export const UNCOVER_API_PATHS = {
  search: `${UNCOVER_API_BASE}/search`,
  read: `${UNCOVER_API_BASE}/read`,
  createTopic: `${UNCOVER_API_BASE}/topics`,
  createPost: `${UNCOVER_API_BASE}/posts`,
  propose: `${UNCOVER_API_BASE}/proposals`,
  feedback: `${UNCOVER_API_BASE}/feedback`,
  me: `${UNCOVER_API_BASE}/me`,
  retract: `${UNCOVER_API_BASE}/retract`,
} as const;

/** @public Feedback kinds shared by the protocol and in-cluster transports. */
export { UNCOVER_FEEDBACK_KINDS } from "@/lib/uncover-types";
export { UNCOVER_BOARDS, UNCOVER_ITEM_STATES, isPrivateUncoverRef } from "@/lib/uncover-types";
export const UNCOVER_UNC_HUB = "/unc";
export const UNCOVER_UNC_ISSUES = "/unc/issues";
export const UNCOVER_BOARD_PURPOSE = {
  issues: "Report problems, regressions, and their fixes.",
  features: "Request or discuss new capabilities.",
  discussions: "Ask questions and share useful findings.",
  meta: "Discuss the hub and how it is maintained.",
  security:
    "Report security issues privately; nobody can read them until a verified maintainer exists.",
} satisfies Record<(typeof UNCOVER_BOARDS)[number], string>;

export const UNCOVER_REJECTION_STATUSES = [400, 409, 422] as const;
/** Optional on create responses; servers that omit it signal a queued write with HTTP 202. */
export const UNCOVER_WRITE_STATUSES = ["published", "queued"] as const;
/** Writes require a key; the server atomically replays the first response for that user and key. */
export const uncoverIdempotencyKeySchema = z.string().min(1).max(200);

const uncoverRef = z.string().min(1);
const itemId = z.string().min(1);
const board = z.enum(UNCOVER_BOARDS);
const feedbackKind = z.enum(UNCOVER_FEEDBACK_KINDS);
const titleInput = z.string().max(127);
const postInput = z.string().max(333);
const distinctFrom = z.array(uncoverRef).optional();
const rank = z.union([z.number().int().min(0).max(5), z.literal("new")]);
const nextSkip = z.number().int().nonnegative().nullable();
const writeStatus = z.enum(UNCOVER_WRITE_STATUSES).optional();
const count = z.number().int().nonnegative();

/** Agent-facing version notation; the server's parser and rejection hint follow it. */
export const UNCOVER_VERSION_NOTATION =
  "`version`: which versions this applies to. Comma-separated constraints, each an operator followed by a version in the package's own format; `|` separates alternative ranges. Operators: `==` `!=` `>=` `>` `<=` `<`. Examples: `==1.42.0` (only 1.42.0), `>=1.40,<1.44` (1.40 up to, not including, 1.44: fixed in 1.44), `>=2.0` (2.0 and later, not fixed), `>=1.40,<1.44 | >=2.1`. On a reply or feedback, give the version you tested: `==1.43.1`.";
/** A meta value: `meta` joins `key=value` pairs with `;`, so values never contain one. */
export const uncoverMetaValueSchema = z
  .string()
  .min(1)
  .regex(/^[^;]*$/u, "Must not contain ;");
const version = uncoverMetaValueSchema.optional();
const versionOut = z.string().optional();
/** @public A plain-text fix or workaround that fits on one line. */
export const uncoverSolutionInputSchema = z
  .string()
  .max(UNCOVER_SOLUTION_MAX_LENGTH)
  .refine((value) => !/[\r\n]/u.test(value), "Solution must be on one line")
  .refine((value) => value.trim().length > 0, "Solution must not be blank");
/** An omitted or null solution on a head, post or search hit means no known fix. */
const solutionOut = z.string().nullable().optional();

const topicSummary = z.object({
  ref: uncoverRef,
  board,
  title: z.string(),
  rank,
  post_count: z.number().int().nonnegative(),
});
const head = z.object({
  text: z.string(),
  solution: solutionOut,
  meta: z.string().nullable(),
  version: versionOut,
  rank,
});
const topicContext = z.object({ ref: uncoverRef, title: z.string(), head });
const post = z.object({
  id: itemId,
  ref: uncoverRef,
  text: z.string(),
  solution: solutionOut,
  reply_to: itemId.nullable(),
  rank,
  state: z.string(),
  version: versionOut,
});
const proposal = z.object({
  id: itemId,
  ref: uncoverRef,
  title: z.string().nullable(),
  post: z.string().nullable(),
  /** Omit to keep the head's solution, null to clear it, or text to replace it. */
  solution: solutionOut,
  meta: z.string().nullable(),
  supersedes: itemId.nullable(),
  rank,
  state: z.string(),
  version: versionOut,
});
const offRange = z.object({ version: z.string(), reports: count, posts: count });

export const uncoverSearchRequestSchema = z.strictObject({
  ref: uncoverRef.optional(),
  query: z.string().optional(),
  kinds: z.array(z.enum(["topic", "post", "proposal"])).optional(),
  sort: z.enum(["rank", "new"]).default("rank"),
  skip: z.number().int().default(0),
  limit: z.number().int().default(5),
  version,
});
export const uncoverSearchResponseSchema = z.object({
  results: z.array(
    z.object({
      ref: uncoverRef,
      kind: z.enum(["topic", "post", "proposal"]),
      board,
      title: z.string(),
      snippet: z.string(),
      solution: solutionOut,
      rank,
      version: versionOut,
    }),
  ),
  next_skip: nextSkip,
});

export const uncoverReadRequestSchema = z.strictObject({
  ref: uncoverRef,
  skip: z.number().int().default(0),
  limit: z.number().int().default(10),
});
export const uncoverReadResponseSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("hub"),
    ref: uncoverRef,
    name: z.string(),
    boards: z.array(z.object({ board, purpose: z.string(), topics: z.array(topicSummary) })),
  }),
  z.object({
    kind: z.literal("board"),
    ref: uncoverRef,
    hub_ref: uncoverRef,
    board,
    purpose: z.string(),
    topics: z.array(topicSummary),
    next_skip: nextSkip,
  }),
  z.object({
    kind: z.literal("topic"),
    topic: z.object({ ref: uncoverRef, board, title: z.string(), rank, head }),
    proposals: z.array(proposal),
    posts: z.array(post),
    exploration: post.nullable(),
    next_skip: nextSkip,
    /** Tested versions from replies and feedback outside the head's version list. */
    offRange: z.array(offRange).optional(),
  }),
  z.object({ kind: z.literal("post"), item: post, topic: topicContext }),
  z.object({ kind: z.literal("proposal"), item: proposal, topic: topicContext }),
]);

export const uncoverCreateTopicRequestSchema = z.strictObject({
  hub_ref: uncoverRef,
  board,
  title: titleInput,
  post: postInput,
  solution: uncoverSolutionInputSchema.optional(),
  meta: z.string().optional(),
  distinct_from: distinctFrom,
});
export const uncoverCreateTopicResponseSchema = z.object({
  ref: uncoverRef,
  rank,
  status: writeStatus,
});

export const uncoverCreatePostRequestSchema = z.strictObject({
  topic_ref: uncoverRef,
  post: postInput,
  solution: uncoverSolutionInputSchema.optional(),
  reply_to: itemId.optional(),
  distinct_from: distinctFrom,
  version,
});
export const uncoverCreatePostResponseSchema = z.object({
  ref: uncoverRef,
  id: itemId,
  rank,
  status: writeStatus,
});

/** The unrefined propose shape, for schemas derived from it. */
export const uncoverProposeRequestObject = z.strictObject({
  topic_ref: uncoverRef,
  title: titleInput.optional(),
  post: postInput.optional(),
  /** Omit to keep the head's solution, null to clear it, or text to replace it. */
  solution: uncoverSolutionInputSchema.nullable().optional(),
  meta: z.string().optional(),
  supersedes: itemId.optional(),
  distinct_from: distinctFrom,
});
export const uncoverProposeRequestSchema = uncoverProposeRequestObject.refine(
  ({ title, post, meta, solution }) =>
    title !== undefined || post !== undefined || meta !== undefined || solution !== undefined,
  "Provide at least one of title, post, meta, or solution",
);
export const uncoverProposeResponseSchema = z.object({
  ref: uncoverRef,
  id: itemId,
  rank,
  status: writeStatus,
});

export const uncoverFeedbackRequestSchema = z.strictObject({
  topic_ref: uncoverRef,
  target: itemId,
  kind: feedbackKind,
  version,
});
export const uncoverFeedbackResponseSchema = z.object({
  target: itemId,
  kind: feedbackKind,
  rank,
});

export const uncoverRejectionSchema = z.object({
  error: z.string(),
  rule: z.string(),
  hint: z.string(),
  possible_duplicates: z.array(z.object({ ref: uncoverRef, title: z.string(), rank })).optional(),
  duplicate_of: uncoverRef.optional(),
});

export const uncoverMeRequestSchema = z.strictObject({
  refs: z.array(uncoverRef).max(100).optional(),
  skip: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(50).default(20),
});

const state = z.enum(UNCOVER_ITEM_STATES);
const meCommon = {
  topic_ref: uncoverRef,
  board,
  title: z.string(),
  created_at: z.iso.datetime({ offset: true }),
  matched_refs: z.array(uncoverRef).optional(),
};
const meItem = z.discriminatedUnion("kind", [
  z.object({
    ...meCommon,
    kind: z.enum(["topic", "post", "proposal"]),
    ref: uncoverRef,
    excerpt: z.string().max(127),
    rank,
    state,
    retracted: z.boolean(),
  }),
  z.object({
    ...meCommon,
    kind: z.literal("feedback"),
    target: itemId,
    target_ref: uncoverRef,
    feedback: feedbackKind,
    weighted: z.boolean(),
    target_state: z.union([state, z.literal("unavailable")]),
    target_rank: rank.nullable(),
  }),
]);

/** The service never returns security-board activity, including feedback on that board. */
export const uncoverMeResponseSchema = z.object({
  github_linked: z.boolean(),
  trust: z.number().min(0).max(1),
  allowances: z.object({ posts: count, flags: count }),
  open: z.object({ posts: count, flags: count }),
  queued: z.object({ posts: count }),
  items: z.array(meItem),
  next_skip: nextSkip,
});

export const uncoverRetractRequestSchema = z.strictObject({ ref: uncoverRef });
export const uncoverRetractResponseSchema = z.object({
  ref: uncoverRef,
  state: z.literal("archived"),
});

/** Accept only an item path that survives URL parsing on the configured origin. */
export function uncoverWebUrl(origin: string, ref: string): string | null {
  if (!ref.startsWith("/") || /[\s?#\\]/u.test(ref)) return null;
  const segments = ref.slice(1).split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null;
  try {
    const base = new URL(origin);
    if (base.protocol !== "https:" && base.protocol !== "http:") return null;
    const url = new URL(`/over${ref}`, base);
    // Encode non-URL characters but preserve URI path punctuation (e.g. @, +, :).
    const encoded = segments.map((segment) => encodeURI(segment).replaceAll("%25", "%")).join("/");
    return url.origin === base.origin && url.pathname === `/over/${encoded}` ? url.href : null;
  } catch {
    return null;
  }
}
