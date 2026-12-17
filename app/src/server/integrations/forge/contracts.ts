import { createHash } from "node:crypto";
import type { PullRequestStatus } from "@/server/git/schemas";
import { z } from "zod";
import type {
  listForgeItemsInputSchema,
  listForgeItemsResultSchema,
  readForgeItemInputSchema,
  readForgeItemResultSchema,
} from "@/server/git/forge-schemas";
import { fullGitShaSchema } from "@/server/db/json-types";
import { remoteAnchorSchema } from "@/server/git/remote-credential-contract";
import { canonicalizeGitlabHost } from "../gitlab-instance/host";
export const forgeProviderSchema = z.enum(["github", "gitlab"]);
export type ForgeProvider = z.infer<typeof forgeProviderSchema>;
export const forgeIdSchema = z.string().regex(/^[1-9][0-9]{0,19}$/);
export const forgeHostSchema = z.string().transform((value, ctx) => {
  try {
    return canonicalizeGitlabHost(value);
  } catch {
    ctx.addIssue({ code: "custom", message: "Invalid forge host" });
    return z.NEVER;
  }
});
export const forgeAuthorityConfigSchema = z.discriminatedUnion("via", [
  z.strictObject({ via: z.literal("installation"), integrationId: z.string().min(1) }),
  z.strictObject({ via: z.literal("pat"), projectId: z.string().min(1) }),
]);
export type ForgeAuthorityConfig = z.infer<typeof forgeAuthorityConfigSchema>;
const forgeAccountPatConfigSchema = z.strictObject({
  via: z.literal("account_pat"),
  integrationId: z.string().min(1),
});
export const forgeRemoteAuthorityConfigSchema = z.discriminatedUnion("via", [
  ...forgeAuthorityConfigSchema.options,
  forgeAccountPatConfigSchema,
]);
export type ForgeRemoteAuthorityConfig = z.infer<typeof forgeRemoteAuthorityConfigSchema>;
export function forgeAuthorityKind(provider: ForgeProvider): string {
  return `${provider}_repository`;
}
export function forgeConnectionKey(
  provider: ForgeProvider,
  config: ForgeRemoteAuthorityConfig,
): string {
  if (config.via === "account_pat") return `git_pat:${config.integrationId}`;
  return config.via === "pat"
    ? `pat:${config.projectId}`
    : `${provider === "github" ? "github_app" : "gitlab_bot"}:${config.integrationId}`;
}
export function parseForgeConnectionKey(
  provider: ForgeProvider,
  key: string,
): ForgeAuthorityConfig | null {
  const prefix = provider === "github" ? "github_app:" : "gitlab_bot:";
  if (key.startsWith(prefix) && key.length > prefix.length)
    return { via: "installation", integrationId: key.slice(prefix.length) };
  return key.startsWith("pat:") && key.length > 4 ? { via: "pat", projectId: key.slice(4) } : null;
}
export function parseForgeRemoteConnectionKey(
  provider: ForgeProvider,
  key: string,
): ForgeRemoteAuthorityConfig | null {
  if (key.startsWith("git_pat:") && key.length > 8)
    return { via: "account_pat", integrationId: key.slice(8) };
  return parseForgeConnectionKey(provider, key);
}
export const forgeRepositorySchema = z.strictObject({
  host: forgeHostSchema,
  id: forgeIdSchema,
  fullPath: z.string().min(1).max(4096),
  url: z.url().refine((value) => {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  }, "Repository URL must not contain credentials or query parameters"),
});
export type ForgeRepository = z.infer<typeof forgeRepositorySchema>;
/** Subscription policy pins repository identity; transport credentials stay connection-only. */
export const forgeRepositoryPinSchema = z.strictObject({
  host: forgeHostSchema,
  id: forgeIdSchema,
});
export const forgeSubscriptionConfigSchema = z.discriminatedUnion("via", [
  forgeAuthorityConfigSchema.options[0].extend({ repository: forgeRepositoryPinSchema }),
  forgeAuthorityConfigSchema.options[1].extend({ repository: forgeRepositoryPinSchema }),
]);
export const forgeRemoteSubscriptionConfigSchema = z.discriminatedUnion("via", [
  ...forgeSubscriptionConfigSchema.options,
  forgeAccountPatConfigSchema.extend({ repository: forgeRepositoryPinSchema }),
]);
export type ForgeRemoteSubscriptionConfig = z.infer<typeof forgeRemoteSubscriptionConfigSchema>;
export function forgeSubscriptionConnection(
  config: z.infer<typeof forgeSubscriptionConfigSchema>,
): ForgeAuthorityConfig {
  return config.via === "pat"
    ? { via: "pat", projectId: config.projectId }
    : { via: "installation", integrationId: config.integrationId };
}
function forgeSeedRepositoryIdentity(repository: Pick<ForgeRepository, "host" | "id">): string {
  const pin = forgeRepositoryPinSchema.parse({ host: repository.host, id: repository.id });
  return createHash("sha256")
    .update(JSON.stringify([pin.host, pin.id]))
    .digest("hex");
}
export function forgeSeedSystemKey(
  provider: ForgeProvider,
  connectionKey: string,
  repository: Pick<ForgeRepository, "host" | "id">,
  suffix: string,
): string {
  return `forge:${provider}:${connectionKey}:repo:${forgeSeedRepositoryIdentity(repository)}:${suffix}`;
}
/** Connection and seed suffix of a repository's seed key; null for any other key. */
export function parseForgeSeedSystemKey(
  provider: ForgeProvider,
  repository: Pick<ForgeRepository, "host" | "id">,
  systemKey: string,
  mode: "scalar" | "remote" = "scalar",
): { connectionKey: string; suffix: string } | null {
  const prefix = `forge:${provider}:`;
  const marker = `:repo:${forgeSeedRepositoryIdentity(repository)}:`;
  const at = systemKey.indexOf(marker);
  if (!systemKey.startsWith(prefix) || at <= prefix.length) return null;
  const connectionKey = systemKey.slice(prefix.length, at);
  const suffix = systemKey.slice(at + marker.length);
  const config =
    mode === "remote"
      ? parseForgeRemoteConnectionKey(provider, connectionKey)
      : parseForgeConnectionKey(provider, connectionKey);
  return config && suffix ? { connectionKey, suffix } : null;
}
export const forgeTargetSchema = z.strictObject({
  kind: z.enum(["issue", "pr"]),
  number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type ForgeTarget = z.infer<typeof forgeTargetSchema>;
export const forgeFrozenAuthoritySchema = z.strictObject({
  provider: forgeProviderSchema,
  accountId: z.string().min(1),
  config: forgeAuthorityConfigSchema,
  repository: forgeRepositorySchema,
  lifecycleRevision: z.number().int().nullable(),
  accessRevision: z.number().int().nullable(),
  secretId: z.string().nullable(),
  secretUpdatedAt: z.string().nullable(),
});
export type ForgeFrozenAuthority = z.infer<typeof forgeFrozenAuthoritySchema>;

/** Separate wire shape: a scalar reader cannot accept an attached-remote witness. */
export const forgeRemoteAuthoritySchema = z
  .strictObject({
    mode: z.literal("remote"),
    accountId: z.string().min(1),
    provider: forgeProviderSchema,
    config: forgeRemoteAuthorityConfigSchema,
    repository: forgeRepositorySchema,
    anchor: remoteAnchorSchema.extend({
      purpose: z.literal("automation"),
      projectId: z.string().min(1),
      remoteId: z.string().min(1),
      forgeRepoId: forgeIdSchema,
    }),
    activationEpoch: z.string().min(1),
  })
  .refine(({ accountId, provider, repository, config, anchor }) => {
    if (
      anchor.accountId !== accountId ||
      anchor.provider !== provider ||
      anchor.forgeRepoId !== repository.id ||
      anchor.repoUrl !== repository.url
    )
      return false;
    if (config.via === "pat") return anchor.kind === "pat" && config.projectId === anchor.projectId;
    return (
      anchor.integrationId === config.integrationId &&
      anchor.kind ===
        (config.via === "account_pat" ? "pat" : provider === "github" ? "github_app" : "gitlab_bot")
    );
  }, "Repository and credential evidence disagree");
export type ForgeRemoteAuthority = z.infer<typeof forgeRemoteAuthoritySchema>;
export const forgeRoutingAuthoritySchema = z.union([
  forgeFrozenAuthoritySchema,
  forgeRemoteAuthoritySchema,
]);
export type ForgeRoutingAuthority = z.infer<typeof forgeRoutingAuthoritySchema>;

export const forgeCoordinatesSchema = z.strictObject({
  connectionKey: z.string().min(1),
  host: forgeHostSchema,
  repoId: forgeIdSchema,
  repoPath: z.string().min(1).max(4096),
  targetKind: z.enum(["issue", "pr"]),
  authority: forgeFrozenAuthoritySchema,
  number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  confidential: z.boolean().default(false),
});
export type ForgeCoordinates = z.infer<typeof forgeCoordinatesSchema>;
export const forgeRemoteCoordinatesSchema = forgeCoordinatesSchema.extend({
  sourceAuthority: forgeRemoteAuthoritySchema.optional(),
  authority: forgeRemoteAuthoritySchema,
});
export const forgeReplyCoordinatesSchema = forgeRemoteCoordinatesSchema.required({
  sourceAuthority: true,
});
export type ForgeReplyCoordinates = z.infer<typeof forgeReplyCoordinatesSchema>;
export const forgePromptCoordinatesSchema = forgeReplyCoordinatesSchema.extend({
  prompt: z.strictObject({
    credentialKey: z.string(),
    holdId: z.uuid(),
    receiptId: z.uuid(),
    sender: forgeIdSchema,
    key: z.string().startsWith("forge-hold:"),
    generation: z.number().int(),
    expiresAt: z.iso.datetime(),
  }),
});
export type ForgePromptCoordinates = z.infer<typeof forgePromptCoordinatesSchema>;
export const forgeSendCoordinatesSchema = z.union([
  forgePromptCoordinatesSchema,
  forgeCoordinatesSchema,
  forgeReplyCoordinatesSchema,
]);
export type ForgeSendCoordinates = z.infer<typeof forgeSendCoordinatesSchema>;
/** Public identity accepts public destination DTOs as well as full frozen channel coordinates. */
export const forgeLogicalCoordinatesSchema = z.object({
  host: forgeHostSchema,
  repoId: forgeIdSchema,
  targetKind: z.enum(["issue", "pr"]),
  number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const forgeItemIntentSchema = forgeLogicalCoordinatesSchema.strict();
export function forgeLogicalCoordinates(
  coordinates: import("@/lib/json-value").JsonObject,
): import("@/lib/json-value").JsonObject {
  return forgeLogicalCoordinatesSchema.parse(coordinates);
}
export const forgeCommandSchema = z.strictObject({
  intent: z.enum(["implement", "converse"]),
  recipients: z.array(z.string().min(1)).max(100),
  projectSlug: z.string().min(1).optional(),
});
export type ForgeCommand = z.infer<typeof forgeCommandSchema>;
const content = {
  routingRefusal: z.string().optional(),
  repository: forgeRepositorySchema,
  action: z.string().min(1),
  target: forgeTargetSchema,
  title: z.string(),
  body: z.string(),
  url: z.url(),
  labels: z.array(z.string()),
  label: z.string().optional(),
  confidential: z.boolean(),
  command: forgeCommandSchema.nullable(),
};
export const forgeIssuePayloadSchema = z.strictObject({ ...content, kind: z.literal("issue") });
const forgePushOwnerProofSchema = z.strictObject({
  taskId: z.string().min(1),
  projectId: z.string().min(1),
  remoteId: z.string().min(1),
  pushId: z.string().min(1),
  codeTargetEpoch: z.number().int().nonnegative(),
});
export type ForgePushOwnerProof = z.infer<typeof forgePushOwnerProofSchema>;

/** Set only by live provider enrichment and persisted with the prepared occurrence. */
const livePullRequestHeadSchema = z.strictObject({
  prNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  headSha: fullGitShaSchema,
  owner: forgePushOwnerProofSchema.optional(),
  /** Optional for persisted projections that need a fresh observation before reuse. */
  artifactHeads: z
    .array(z.strictObject({ artifactId: z.string().min(1), headSha: z.string().nullable() }))
    .optional(),
});
export type ForgeLivePullRequestHead = z.input<typeof livePullRequestHeadSchema>;
export const forgePullRequestPayloadSchema = z.strictObject({
  ...content,
  kind: z.literal("pr"),
  merged: z.boolean().optional(),
  oldrev: fullGitShaSchema.nullable().optional(),
  reviewState: z.string().optional(),
  headBranch: z.string().min(1),
  headSha: fullGitShaSchema,
  baseBranch: z.string().min(1),
  headRepository: forgeRepositorySchema.nullable(),
  livePullRequestHead: livePullRequestHeadSchema.optional(),
  routingRefusal: z.string().optional(),
});
export const forgeCommentPayloadSchema = z.strictObject({
  ...content,
  kind: z.literal("comment"),
  commentId: forgeIdSchema,
  source: z.enum(["issue_comment", "review_comment", "review", "note"]),
  updatedAt: z.string().min(1),
  reviewState: z.string().optional(),
});
const machine = {
  routingRefusal: z.string().optional(),
  repository: forgeRepositorySchema,
  action: z.string().min(1),
  headSha: fullGitShaSchema.nullable(),
  branch: z.string().nullable(),
};
export const forgePushPayloadSchema = z.strictObject({
  ...machine,
  kind: z.literal("push"),
  beforeSha: fullGitShaSchema.nullable().optional(),
  livePullRequestHead: livePullRequestHeadSchema.optional(),
  discoveredPullRequest: z
    .strictObject({
      number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      headSha: fullGitShaSchema,
      headRepository: forgeRepositorySchema,
    })
    .nullable(),
});
export const forgeReleasePayloadSchema = z.strictObject({
  ...machine,
  kind: z.enum(["release", "tag"]),
  tag: z.string().min(1),
  title: z.string(),
  body: z.string(),
  url: z.url().nullable(),
  publishedAt: z.string().nullable(),
  providerTime: z.string().nullable(),
});
export const forgeDeploymentPayloadSchema = z.strictObject({
  ...machine,
  kind: z.literal("deployment"),
  deploymentId: forgeIdSchema,
  environment: z.string(),
  state: z.string(),
  url: z.url().nullable(),
});
export const forgeCiPayloadSchema = z.strictObject({
  ...machine,
  kind: z.literal("ci"),
  outcome: z.enum(["passed", "failed", "cancelled"]).optional(),
  failedJobs: z
    .array(z.object({ checkName: z.string(), jobId: z.string(), name: z.string() }).strict())
    .optional(),
  failureSummary: z.string().max(20000).optional(),
  /** Set by CI settlement when `failureSummary` is final markdown with its provider strings escaped. */
  failureSummaryFormat: z.literal("markdown").optional(),
  settlement: z
    .strictObject({
      headStateId: z.uuid(),
      generation: z.number().int().positive(),
      /** Pinned catch-up only: first occurrence of this uninterrupted terminal outcome. */
      episodeStart: z.number().int().positive().optional(),
      attempts: z.array(z.strictObject({ taskId: z.string(), attemptId: z.string() })).max(128),
    })
    .optional(),
  uploadRefs: z.string().optional(),
  routingRefusal: z.string().optional(),
  runId: forgeIdSchema.nullable(),
  jobId: forgeIdSchema.nullable(),
  state: z.string(),
  name: z.string(),
  url: z.url().nullable(),
});
/** Frozen transaction-only core inputs, without raw provider bodies or credentials. */
const coreNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const coreName = z.string().max(512);
const coreTime = z.string().max(128);
const coreJobSchema = z.strictObject({
  key: z.string().max(2048),
  id: coreNumber.optional(),
  name: coreName,
  status: z.enum(["queued", "running", "success", "failure", "cleared"]),
  final: z.literal(true).optional(),
  startedAt: coreTime.optional(),
  finishedAt: coreTime.optional(),
});
const coreProgressSchema = z.strictObject({
  pipelineId: coreNumber.optional(),
  jobs: z.array(coreJobSchema).max(5000),
});
const coreTarget = {
  prNumber: coreNumber.optional(),
  branchRef: z.string().max(1024).optional(),
  headSha: z.string().max(128).optional(),
};
export const forgeStateCoreSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("pr"),
    payload: z.strictObject({
      prNumber: coreNumber,
      closedAt: coreTime.optional(),
      mergedAt: coreTime.optional(),
      transitionUpdatedAt: coreTime.optional(),
    }),
  }),
  z.strictObject({
    kind: z.literal("push"),
    payload: z.strictObject({ branch: z.string().max(1024) }),
  }),
  z.strictObject({
    kind: z.literal("check_started"),
    payload: z.strictObject({
      ...coreTarget,
      running: z.array(coreName).max(5000),
      progress: coreProgressSchema.optional(),
      statusRevision: z.number().int().nonnegative().optional(),
    }),
  }),
  z.strictObject({
    kind: z.literal("check_cleared"),
    payload: z.strictObject({
      ...coreTarget,
      cleared: z.array(coreName).max(5000),
      progress: coreProgressSchema.optional(),
      statusRevision: z.number().int().nonnegative().optional(),
    }),
  }),
  z.strictObject({
    kind: z.literal("ci_completed"),
    payload: z.strictObject({
      ...coreTarget,
      kind: z.literal("completed").optional(),
      succeeded: z.array(coreName).max(5000),
      failed: z.array(coreName).max(5000),
      failedJobs: z
        .array(z.strictObject({ name: coreName, id: z.string().max(128) }))
        .max(5000)
        .optional(),
      cleared: z.array(coreName).max(5000).optional(),
      errorByCheck: z.record(coreName, z.string().max(4096)).optional(),
      outputSummary: z.string().max(16384).optional(),
      progress: coreProgressSchema.optional(),
      statusRevision: z.number().int().nonnegative().optional(),
    }),
  }),
  z.strictObject({
    kind: z.literal("github_progress"),
    payload: z.strictObject({
      branchRef: z.string().max(1024).optional(),
      headSha: z.string().max(128).optional(),
      progress: coreProgressSchema,
    }),
  }),
  z.strictObject({
    kind: z.literal("gitlab_progress"),
    payload: z.strictObject({
      pipelineId: coreNumber,
      job: coreJobSchema,
    }),
  }),
]);
export const forgeCoreStatePayloadSchema = z.strictObject({
  kind: z.literal("state"),
  repository: forgeRepositorySchema,
  action: z.string().min(1).max(128),
  event: z.string().min(1).max(128),
  revision: z.string().max(4096),
  eventKey: z.string().max(200000).nullable(),
  cores: z.array(forgeStateCoreSchema).max(10000),
  ci: z
    .strictObject({
      host: forgeHostSchema,
      repoId: forgeIdSchema,
      headSha: fullGitShaSchema.optional(),
      pipelineSha: fullGitShaSchema.optional(),
      sourceSha: fullGitShaSchema.optional(),
      mergeRequestIid: coreNumber.optional(),
      terminalPipelineId: forgeIdSchema.optional(),
      terminal: z.boolean().optional(),
      branch: z.string().min(1).max(1024).optional(),
    })
    .optional(),
});
export type ForgeCoreStatePayload = z.infer<typeof forgeCoreStatePayloadSchema>;
export const forgePayloadSchema = z.union([
  forgeCoreStatePayloadSchema,
  forgeIssuePayloadSchema,
  forgePullRequestPayloadSchema,
  forgeCommentPayloadSchema,
  forgeReleasePayloadSchema,
  forgePushPayloadSchema,
  forgeDeploymentPayloadSchema,
  forgeCiPayloadSchema,
]);
export type ForgePayload = z.infer<typeof forgePayloadSchema>;

/** JSON tuples avoid delimiter collisions in provider-controlled repository and revision names. */
export function forgeConversationKey(
  repo: Pick<ForgeRepository, "host" | "id">,
  target: ForgeTarget,
): string {
  return `${repo.host}:${repo.id}:${target.kind}:${target.number}`;
}
export function forgeCommentSubjectKey(
  repo: Pick<ForgeRepository, "host" | "id">,
  source: string,
  id: string,
): string {
  return `comment:${repo.host}:${repo.id}:${source}:${id}`;
}
export function forgeOccurrenceKey(
  repo: Pick<ForgeRepository, "host" | "id">,
  object: string,
  action: string,
  revision: string,
  discriminator = "",
): string {
  return JSON.stringify([repo.host, repo.id, object, action, revision, discriminator]);
}
export function forgeLifecycleSubjectKey(
  repo: Pick<ForgeRepository, "host" | "id">,
  object: string,
  action: string,
  revision: string,
  discriminator = "",
): string {
  return `event:${forgeOccurrenceKey(repo, object, action, revision, discriminator)}`;
}
/** Repository semantics are independent of transport delivery and credential route. */
export function forgeStateFactSubjectKey(
  repo: Pick<ForgeRepository, "host" | "id">,
  eventKey: string,
): string {
  return `state:${createHash("sha256")
    .update(JSON.stringify([repo.host, repo.id, eventKey]))
    .digest("hex")}`;
}
export function forgeRepoRoutingKey(repo: Pick<ForgeRepository, "host" | "id">): string {
  return JSON.stringify([repo.host, repo.id]);
}

/** Public target must be recovered from the authenticated hold, never outbox caller coordinates. */
export const forgeIdentityPromptOriginSchema = z.strictObject({
  holdId: z.string().min(1),
  providerUserId: forgeIdSchema,
  coordinates: forgeCoordinatesSchema,
});
export type ForgeIdentityPromptOrigin = z.infer<typeof forgeIdentityPromptOriginSchema>;

export const forgeCommentReceiptSchema = z.strictObject({
  commentId: forgeIdSchema,
  url: z.url(),
  authorId: forgeIdSchema,
});
export const forgeDeleteResultSchema = z.strictObject({
  status: z.enum(["deleted", "alreadyAbsent"]),
});
export const forgeReactionSchema = z.enum([
  "+1",
  "-1",
  "laugh",
  "confused",
  "heart",
  "hooray",
  "rocket",
  "eyes",
]);
export const forgeMarkerSchema = z
  .string()
  .max(256)
  .regex(/^<!-- unc:[A-Za-z0-9:_-]+ -->$/);
export const forgeMarkerResultSchema = z.union([
  z.strictObject({ status: z.literal("found"), comment: forgeCommentReceiptSchema }),
  z.strictObject({ status: z.enum(["notFound", "ambiguous", "incomplete"]) }),
]);
export interface ForgeRuntimeOperations {
  listForgeItems: {
    input: z.infer<typeof listForgeItemsInputSchema>;
    result: z.infer<typeof listForgeItemsResultSchema>;
  };
  readForgeItem: {
    input: z.infer<typeof readForgeItemInputSchema>;
    result: z.infer<typeof readForgeItemResultSchema>;
  };
  readConversation: {
    input: { target: ForgeTarget };
    result: {
      messages: {
        id: string;
        authorId: string | null;
        authorName: string | null;
        body: string;
        createdAt: string;
        url: string | null;
        isBot: boolean;
      }[];
      truncated: boolean;
    };
  };
  getPostingIdentity: { input: { appSlug?: string }; result: { authorId: string; login: string } };
  getCommentTarget: {
    input: { target: ForgeTarget };
    result: {
      exists: true;
      confidential: boolean;
      state: "open" | "closed" | "merged" | "locked";
      locked?: boolean;
    };
  };
  postComment: {
    input: { target: ForgeTarget; body: string };
    result: z.infer<typeof forgeCommentReceiptSchema>;
  };
  updateComment: {
    input: { target: ForgeTarget; commentId: string; body: string };
    result: z.infer<typeof forgeCommentReceiptSchema>;
  };
  deleteComment: {
    input: { target: ForgeTarget; commentId: string };
    result: z.infer<typeof forgeDeleteResultSchema>;
  };
  addReaction: {
    input: {
      target: ForgeTarget;
      commentId: string;
      reaction: z.infer<typeof forgeReactionSchema>;
      authorId: string;
    };
    result: { reactionId: string };
  };
  removeReaction: {
    input: { target: ForgeTarget; commentId: string; reactionId: string };
    result: z.infer<typeof forgeDeleteResultSchema>;
  };
  findCommentByMarker: {
    input: { target: ForgeTarget; marker: string; authorId: string };
    result: z.infer<typeof forgeMarkerResultSchema>;
  };
  getPullRequestTarget: {
    input: { number: number };
    result: PullRequestStatus & { headRepository: { id: string; fullPath: string } | null };
  };
  resolveTagCommit: {
    input: { tag: string } | { objectSha: string };
    result: { sha: string; annotated: boolean } | { status: "notFound" };
  };
  listOpenPullRequestsByHead: {
    input: { headBranch: string };
    result: {
      pullRequests: {
        number: number;
        headSha: string;
        headRepository: { id: string; fullPath: string };
      }[];
      truncated: boolean;
    };
  };
}
