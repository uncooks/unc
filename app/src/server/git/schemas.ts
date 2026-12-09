import * as z from "zod";

export const forgeWireIdSchema = z.string().regex(/^[1-9][0-9]{0,19}$/);

export const pushBranchInputSchema = z
  .object({
    branchName: z.string().min(1).max(512),
    /** Existing commit SHA (40 hex) or branch name to branch from. */
    baseShaOrRef: z.string().min(1).max(256),
  })
  .strict();

export type PushBranchInput = z.infer<typeof pushBranchInputSchema>;

export const pushBranchResultSchema = z
  .object({
    branchName: z.string(),
    tipSha: z.string().min(7).max(64),
  })
  .strict();

export type PushBranchResult = z.infer<typeof pushBranchResultSchema>;

export const createPullRequestInputSchema = z
  .object({
    headBranch: z.string().min(1).max(512),
    baseBranch: z.string().min(1).max(512),
    title: z.string().min(1).max(512),
    body: z.string().max(65_536).optional(),
  })
  .strict();

export type CreatePullRequestInput = z.infer<typeof createPullRequestInputSchema>;

export const createPullRequestResultSchema = z
  .object({
    id: z.string(),
    number: z.number().int().positive(),
    webUrl: z.url(),
    /**
     * Commit the provider considers the PR's head at creation. Seeds
     * `refData.headSha` so the first CI/MR webhook compares against a real sha
     * instead of `undefined`. Live PR reconciliation preserves CI keys when
     * this recorded head matches the provider's current head.
     */
    headSha: z.string().min(1),
    sourceRepositoryId: forgeWireIdSchema.nullish(),
    targetRepositoryId: forgeWireIdSchema.nullish(),
  })
  .strict();

export type CreatePullRequestResult = z.infer<typeof createPullRequestResultSchema>;

export const pullRequestRefSchema = z
  .object({
    number: z.number().int().positive(),
    deadlineAt: z.number().int().positive().optional(),
    signal: z.custom<AbortSignal>((value) => value instanceof AbortSignal).optional(),
  })
  .strict();

export type PullRequestRef = z.infer<typeof pullRequestRefSchema>;

export const mergePullRequestInputSchema = pullRequestRefSchema
  .extend({
    expectedHeadSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
    /** The provider refuses to send the merge when the pull request targets another branch. */
    expectedBaseBranch: z.string().min(1),
    /** Local correlation only. Providers do not deduplicate merge mutations with this value. */
    traceId: z.string().min(1).max(256).optional(),
  })
  .strict();

export type MergePullRequestInput = z.infer<typeof mergePullRequestInputSchema>;

export const updatePullRequestPatchSchema = z
  .object({
    title: z.string().min(1).max(512).optional(),
    body: z.string().max(65_536).optional(),
    state: z.literal("closed").optional(),
  })
  .strict();

export type UpdatePullRequestPatch = z.infer<typeof updatePullRequestPatchSchema>;

export const pullRequestStatusSchema = z
  .object({
    id: z.string(),
    number: z.number().int().positive(),
    state: z.enum(["open", "closed", "merged"]),
    webUrl: z.url(),
    mergeable: z.boolean().nullable(),
    mergeabilityState: z.enum(["checking", "settled", "unknown"]).optional(),
    targetBranch: z.string().min(1).max(512),
    headBranch: z.string().min(1).max(512),
    sourceRepositoryId: forgeWireIdSchema.nullish(),
    targetRepositoryId: forgeWireIdSchema.nullish(),
    headSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
    mergeCommitSha: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/i)
      .nullable(),
    /** The provider's merge moment; the deterministic `occurredAt` of a merge read at rest. */
    mergedAt: z.iso.datetime({ offset: true }).nullable(),
    closedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  })
  .strict();

export type PullRequestStatus = z.infer<typeof pullRequestStatusSchema>;

export const findPullRequestsInputSchema = z
  .object({
    headBranch: z.string().min(1).max(512),
    baseBranch: z.string().min(1).max(512),
    deadlineAt: z.number().int().positive().optional(),
    signal: z.custom<AbortSignal>((value) => value instanceof AbortSignal).optional(),
  })
  .strict();

export type FindPullRequestsInput = z.infer<typeof findPullRequestsInputSchema>;
