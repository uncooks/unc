import type { ProviderDispatchLease } from "@/server/db/provider-dispatch-lease";
import type { z } from "zod";
import type {
  CiDetailComponentError,
  readCommitChecksValueSchema,
} from "@/server/runtime/protocol";
export type CommitChecks = z.infer<typeof readCommitChecksValueSchema>;
import type { CiSettlement } from "@/server/git/ci-settlement";
import type { CiFailedStep } from "@/server/git/log-sanitize";
import type {
  CreatePullRequestInput,
  CreatePullRequestResult,
  FindPullRequestsInput,
  PullRequestRef,
  PullRequestStatus,
  MergePullRequestInput,
  PushBranchInput,
  PushBranchResult,
  UpdatePullRequestPatch,
} from "@/server/git/schemas";

export type {
  CreatePullRequestInput,
  CreatePullRequestResult,
  FindPullRequestsInput,
  PullRequestRef,
  PullRequestStatus,
  MergePullRequestInput,
  PushBranchInput,
  PushBranchResult,
  UpdatePullRequestPatch,
} from "@/server/git/schemas";

export interface CreateWebhookInput {
  deferActivation?: boolean;
  registrationId?: string;
  webhookUrl: string;
  secret: string;
  signingSecret?: string;
}
export interface CreateWebhookResult {
  pendingActivation?: boolean;
  id: string;
  signed?: boolean;
}
export interface UpdateWebhookEventsInput {
  disabled?: boolean;
  webhookId: string;
  /** GitLab event upgrades preserve the remote hook URL. GitHub ignores this field. */
  webhookUrl: string;
  /** Current GitLab legacy or signing token. GitHub ignores this field. */
  secret: string;
}
export interface DeleteWebhookResult {
  notFound: boolean;
}
export interface GetCollaboratorPermissionInput {
  expectedRepositoryId?: string;
  login: string;
  userId: string;
}
export interface CollaboratorPermission {
  permission: "admin" | "write" | "read" | "none";
  userId: string;
}
export interface GetMemberAccessLevelInput {
  expectedRepositoryId?: string;
  userId: string;
}
export interface MemberAccessLevel {
  accessLevel: number;
}
export interface RepoFile {
  path: string;
  type: "blob" | "tree";
}
export interface ListFilesInput {
  ref: string;
}
export interface ListFilesResult {
  files: RepoFile[];
  truncated: boolean;
}

export interface CheckRunAnnotation {
  path: string;
  line: number;
  message: string;
}

/** One failed or errored case from a CI test report. */
export interface CiFailedTest {
  name: string;
  suite: string;
  file?: string;
  /** The case's output or stack trace, artifact hints dropped, clipped. */
  message: string;
  /** Jobs whose results share this suite, when more than one: the failure may come from another of them. */
  suiteJobCount?: number;
}

export interface CheckRunDetails {
  annotations: CheckRunAnnotation[];
  annotationsTruncated?: boolean;
  /** The full sanitized job log. */
  logText?: string;
  /** The runtime kept the tail after its per-operation log limit. */
  logTruncated?: boolean;
  /** The step that failed the job, when the log marks it (`splitCiLog`). */
  failedStep?: CiFailedStep;
  failedTests?: CiFailedTest[];
  componentErrors?: CiDetailComponentError[];
}

/** One listed provider artifact of a failed job's scope. */
export interface CiJobArtifact {
  id: string;
  name: string;
  sizeBytes: number;
  expired: boolean;
}
/**
 * A failed job's artifacts. `scope` is `run:<id>` (GitHub, shared by the
 * run's jobs), `job:<id>` (GitLab) or `check:<id>` (a check without Actions
 * run, never with artifacts). `truncated` when `totalCount` exceeds the list.
 */
export interface CiJobArtifacts {
  scope: string;
  artifacts: CiJobArtifact[];
  totalCount: number;
  truncated: boolean;
}
export interface UploadCiArtifactsInput {
  id: string;
  scope: string;
  artifactIds: string[];
  uploadUrl: string;
  filename: string;
  maxBytes: number;
}
export type CiArtifactOmission =
  | "expired"
  | "too_large"
  | "download_failed"
  | "not_inspected"
  | "partial";
export interface CiArtifactsUpload {
  /** Zero when nothing was included and nothing was uploaded. */
  sizeBytes: number;
  included: string[];
  omitted: { id: string; name: string; reason: CiArtifactOmission }[];
}

/**
 * CI status of a PR's current head, for reconciling missed check webhooks.
 * `settlements` belong to `headSha`; a caller tracking an older head must
 * ignore them.
 */
export interface PullRequestChecks {
  state: PullRequestStatus["state"];
  headSha: string;
  settlements: CiSettlement[];
}

export type MergeabilityStatus = "mergeable" | "conflict" | "checking" | "unknown";

export interface OpenMergeRequest {
  /** GitHub PR number / GitLab MR IID. */
  number: number;
  targetBranch: string;
  mergeStatus: MergeabilityStatus;
}

/** Remote Git operations for a single repository (GitHub pull requests / GitLab merge requests). */
export type GitProvider = Readonly<{
  /** A null requirement means the automation credential could not establish the rules. */
  branchRules: (branch: string) => Promise<{ requiresSignedCommits: boolean | null }>;
  /** Look an origin branch up: for Loop settings, Git sync, and provisioning a missing base. */
  checkBranch: (branch: string) => Promise<{ exists: boolean }>;
  /** Merge retries reconcile provider state; neither adapter offers remote request deduplication. */
  mergeMutationSemantics: "state_reconciled";
  /** Create a branch tip pointing at the resolved base commit (REST ref create, not `git push`). */
  pushBranch: (input: PushBranchInput) => Promise<PushBranchResult>;
  requestReviewers: (input: { number: number; userId: string; login: string }) => Promise<void>;
  createPullRequest: (
    input: CreatePullRequestInput,
    options?: ForgeOperationOptions,
  ) => Promise<CreatePullRequestResult>;
  /** Return every PR/MR for one exact head and base branch, regardless of terminal state. */
  findPullRequests: (input: FindPullRequestsInput) => Promise<PullRequestStatus[]>;
  /** `number` is the GitHub pull number or GitLab merge request IID. */
  getPullRequestStatus: (ref: PullRequestRef) => Promise<PullRequestStatus>;
  /** Merge only while the provider head still equals the reviewed head. */
  mergePullRequest: (
    input: MergePullRequestInput & ForgeOperationOptions,
  ) => Promise<PullRequestStatus>;
  /**
   * Patch an existing PR/MR's title and/or body. `ref.number` is the GitHub
   * pull number or GitLab merge request IID. Result publication can rewrite
   * the PR body with the accepted summary.
   */
  updatePullRequest: (ref: PullRequestRef, patch: UpdatePullRequestPatch) => Promise<void>;
  createWebhook: (
    input: CreateWebhookInput,
    options?: ForgeWebhookOptions,
  ) => Promise<CreateWebhookResult>;
  /** Subscribe an existing hook to every event `createWebhook` subscribes. */
  updateWebhookEvents: (
    input: UpdateWebhookEventsInput,
    options?: ForgeWebhookOptions,
  ) => Promise<void>;
  deleteWebhook: (webhookId: string, options?: ForgeWebhookOptions) => Promise<DeleteWebhookResult>;
  getCollaboratorPermission: (
    input: GetCollaboratorPermissionInput,
  ) => Promise<CollaboratorPermission>;
  getMemberAccessLevel: (input: GetMemberAccessLevelInput) => Promise<MemberAccessLevel>;
  /**
   * Settled and running CI checks on the PR's current head: GitLab maps the
   * MR's verified head pipeline, GitHub each latest check run on the head.
   */
  getPullRequestChecks: (ref: PullRequestRef) => Promise<PullRequestChecks>;
  readCommitChecks: (input: {
    sha: string;
    pullRequestNumber?: number;
    expectedPullRequestId?: string;
    retainedPipelineIds?: string[];
  }) => Promise<CommitChecks>;
  getPullRequestTarget: (input: {
    number: number;
  }) => Promise<PullRequestStatus & { headRepository: { id: string; fullPath: string } | null }>;
  /** Fetch CI check/job details (annotations and the full sanitized log) for failure reporting. */
  getCheckRunDetails: (id: string) => Promise<CheckRunDetails>;
  /** List all files in the repo tree for the given ref. */
  listFiles: (input: ListFilesInput) => Promise<ListFilesResult>;
  /**
   * List open MRs/PRs whose target branch matches `targetBranch`. Used after a
   * push to the target branch to detect sibling MRs that just became conflicted
   * — GitLab does not emit per-MR hooks for that case. Implementations should
   * return a mergeStatus of "checking" when the provider hasn't finished
   * recomputing yet, so callers can skip rather than acting on stale data.
   */
  listOpenMergeRequests: (input: { targetBranch: string }) => Promise<OpenMergeRequest[]>;
}>;

/** Bounded forge transport operations. Options never enter the provider wire payload. */
export interface ForgeOperationOptions {
  dispatchLease?: ProviderDispatchLease;
  deadlineAt?: number;
  signal?: AbortSignal;
}
export type ForgeRuntimeProvider = {
  [K in keyof import("@/server/integrations/forge/contracts").ForgeRuntimeOperations]: (
    input: import("@/server/integrations/forge/contracts").ForgeRuntimeOperations[K]["input"],
    options?: ForgeOperationOptions,
  ) => Promise<import("@/server/integrations/forge/contracts").ForgeRuntimeOperations[K]["result"]>;
};

export type ForgeWebhookOptions = ForgeOperationOptions;
