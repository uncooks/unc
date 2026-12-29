import type { ProviderDispatchLease } from "@/server/db/provider-dispatch-lease";
import type { z } from "zod";
import type {
  CiDetailComponentError,
  readCommitChecksValueSchema,
} from "@/server/runtime/protocol";
export type CommitChecks = z.infer<typeof readCommitChecksValueSchema>;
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
  FindPullRequestsInput,
  PullRequestRef,
  PullRequestStatus,
  MergePullRequestInput,
  PushBranchInput,
  UpdatePullRequestPatch,
} from "@/server/git/schemas";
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
  /** The provider-reported step that failed the job, when available. */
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

export type MergeabilityStatus = "mergeable" | "conflict" | "checking" | "unknown";

/** Remote Git operations for a single repository (GitHub pull requests / GitLab merge requests). */
export type GitProvider = Readonly<{
  /** A null requirement means the automation credential could not establish the rules. */
  branchRules: (branch: string) => Promise<{ requiresSignedCommits: boolean | null }>;
  /** Look an origin branch up: for Loop settings, Git sync, and provisioning a missing base. */
  checkBranch: (branch: string) => Promise<{ exists: boolean }>;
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
  getCollaboratorPermission: (
    input: GetCollaboratorPermissionInput,
  ) => Promise<CollaboratorPermission>;
  getMemberAccessLevel: (input: GetMemberAccessLevelInput) => Promise<MemberAccessLevel>;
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
