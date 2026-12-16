import { GitProviderError } from "@/server/git/errors";
import { forgeFailureDetail } from "@/server/engine/chat-failure-copy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import type { ResolvedGitCredential } from "@/server/git/credentials";
import type { VerifiedGitRepository } from "@/server/git/verified-repository-owner";
import type { RepoRuntimeDispatchOptions } from "@/server/engine/repo-runtime";
import type { AppDb } from "@/server/db/client";
import type { agents, tasks } from "@/server/db/schema";
import { resolveRepoRuntimeTarget, sendRepoRuntimeCommand } from "@/server/engine/repo-runtime";
import type { PinnedExecutionRepository } from "@/server/git/task-repository";
import type { ExecutionFetchCredential } from "@/server/git/remote-credentials";
import { sendPinnedTaskFetchRepo, sendTaskFetchRepo } from "@/server/engine/repo-fetch";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import type { GitProvider, PullRequestStatus } from "@/server/git/provider-types";
import { inspectGitMergeCommand } from "@/server/runtime/commands";
import { gitMergeLineageResultSchema } from "@/server/runtime/protocol";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";

export const PROVIDER_STATUS_UNAVAILABLE = "provider_status_unavailable";
export const REPOSITORY_EVIDENCE_UNAVAILABLE = "repository_evidence_unavailable";
export const REPOSITORY_EVIDENCE_TIMEOUT_MS = 20_000;

export class RepositoryEvidenceStageAbortedError extends Error {
  constructor() {
    super("repository evidence stage aborted before dispatch");
    this.name = "RepositoryEvidenceStageAbortedError";
  }
}
registerRuntimePolicyError(
  "RepositoryEvidenceStageAbortedError",
  RepositoryEvidenceStageAbortedError.prototype,
);

export type RepositoryEvidenceErrorCode =
  | typeof PROVIDER_STATUS_UNAVAILABLE
  | typeof REPOSITORY_EVIDENCE_UNAVAILABLE;

type RepositoryEvidenceOperation =
  | "provider_status"
  | "fetch_repo"
  | "inspect_merge_lineage"
  | "provider_merge";
type RepositoryEvidenceDiagnosticCode = RepositoryEvidenceErrorCode | "provider_merge_unresolved";

export interface RepositoryEvidenceContext {
  projectId: string;
  taskId: string;
  attemptId: string;
  provider: "github" | "gitlab";
  prNumber: number;
}

export class RepositoryEvidenceError extends McpToolError {
  readonly code: RepositoryEvidenceErrorCode;
  readonly publicCode: GitProviderError["publicCode"];
  readonly forgeDetail: ReturnType<typeof forgeFailureDetail>;

  constructor(
    code: RepositoryEvidenceErrorCode,
    options?: ErrorOptions & {
      publicCode?: GitProviderError["publicCode"];
      forgeDetail?: ReturnType<typeof forgeFailureDetail>;
    },
  ) {
    super(code, options);
    this.name = "RepositoryEvidenceError";
    this.code = code;
    this.publicCode = options?.publicCode;
    this.forgeDetail = options?.forgeDetail;
  }
}

export function logRepositoryEvidenceDiagnostic(
  code: RepositoryEvidenceDiagnosticCode,
  operation: RepositoryEvidenceOperation,
  context: RepositoryEvidenceContext,
): void {
  console.error("[repository-evidence]", {
    code,
    operation,
    projectId: context.projectId,
    taskId: context.taskId,
    attemptId: context.attemptId,
    provider: context.provider,
    prNumber: context.prNumber,
  });
}

async function repositoryEvidenceBoundary<T>(
  code: RepositoryEvidenceErrorCode,
  operation: RepositoryEvidenceOperation,
  context: RepositoryEvidenceContext,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof UnsentDispatchContentionError) throw error;
    if (error instanceof RepositoryEvidenceStageAbortedError) throw error;
    if (error instanceof RepositoryEvidenceError) throw error;
    // No serving runtime socket is a wait for one, not an unavailable provider.
    const absent = error instanceof Error && isRuntimeAbsentError(error);
    if (!absent) logRepositoryEvidenceDiagnostic(code, operation, context);
    const wrapped = new RepositoryEvidenceError(code, {
      ...(absent ? { cause: error } : {}),
      publicCode: error instanceof GitProviderError ? error.publicCode : undefined,
      forgeDetail: error instanceof GitProviderError ? forgeFailureDetail(error) : undefined,
    });
    if (error instanceof Error) {
      const { preserveEffectExternalFailure } =
        await import("@/server/task-state/effects/external");
      await preserveEffectExternalFailure(
        error,
        wrapped,
        operation === "provider_status"
          ? "getPullRequest"
          : operation === "provider_merge"
            ? "mergePullRequest"
            : "VerifyRepositoryLineage",
      );
    }
    throw wrapped;
  }
}

export async function readRepositoryPullRequestStatus(input: {
  git: GitProvider;
  leaseDeadlineAt: number;
  context: RepositoryEvidenceContext;
}): Promise<PullRequestStatus> {
  return repositoryEvidenceBoundary(
    PROVIDER_STATUS_UNAVAILABLE,
    "provider_status",
    input.context,
    async () => {
      const remainingMs = Math.ceil(input.leaseDeadlineAt - performance.now());
      if (remainingMs <= 0) throw new Error("repository evidence deadline elapsed");
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        controller.abort();
      }, remainingMs);
      try {
        return await input.git.getPullRequestStatus({
          number: input.context.prNumber,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
    },
  );
}

export async function inspectRepositoryMergeLineage(input: {
  db: AppDb;
  task: Pick<typeof tasks.$inferSelect, "id" | "projectId" | "runtimeId">;
  agent: Pick<typeof agents.$inferSelect, "id" | "taskId" | "runtimeId"> | null;
  agentId: number | null;
  repository: VerifiedGitRepository;
  credential: ResolvedGitCredential | ExecutionFetchCredential;
  selected?: PinnedExecutionRepository;
  submittedSha: string;
  acceptedHeadSha: string;
  mergeSha: string;
  context: RepositoryEvidenceContext;
  beforeStage?: (stage: "fetch_repo" | "inspect_merge_lineage") => Promise<boolean>;
  expectedRuntimeId?: string;
  nonWaiting?: RepoRuntimeDispatchOptions["nonWaiting"];
  lockOwners?: RepoRuntimeDispatchOptions["lockOwners"];
}): Promise<ReturnType<typeof gitMergeLineageResultSchema.parse>> {
  const resolution = await resolveRepoRuntimeTarget(input.db, input.task, input.agent);
  if (
    resolution.outcome !== "available" ||
    (input.expectedRuntimeId !== undefined &&
      resolution.target.runtimeId !== input.expectedRuntimeId)
  ) {
    logRepositoryEvidenceDiagnostic(
      REPOSITORY_EVIDENCE_UNAVAILABLE,
      "inspect_merge_lineage",
      input.context,
    );
    throw new RepositoryEvidenceError(REPOSITORY_EVIDENCE_UNAVAILABLE);
  }
  const target = resolution.target;
  if (input.beforeStage && !(await input.beforeStage("fetch_repo"))) {
    throw new RepositoryEvidenceStageAbortedError();
  }
  await repositoryEvidenceBoundary(
    REPOSITORY_EVIDENCE_UNAVAILABLE,
    "fetch_repo",
    input.context,
    () => {
      if ("witness" in input.credential) {
        if (!input.selected) throw new RepositoryEvidenceStageAbortedError();
        return sendPinnedTaskFetchRepo(
          input.db,
          target,
          {
            agentId: String(input.agentId ?? "repository"),
            repository: input.repository,
            selected: input.selected,
            credential: input.credential,
            requestHead: { number: input.context.prNumber, sha: input.acceptedHeadSha },
            deferReconcile: true,
          },
          {
            lockOwners: input.lockOwners,
            nonWaiting: input.nonWaiting,
            timeoutMs: REPOSITORY_EVIDENCE_TIMEOUT_MS,
          },
        );
      }
      return sendTaskFetchRepo(
        input.db,
        target,
        {
          agentId: String(input.agentId ?? "repository"),
          repository: input.repository,
          credential: input.credential,
        },
        {
          timeoutMs: REPOSITORY_EVIDENCE_TIMEOUT_MS,
          nonWaiting: input.nonWaiting,
          lockOwners: input.lockOwners,
        },
      );
    },
  );
  if (input.beforeStage && !(await input.beforeStage("inspect_merge_lineage"))) {
    throw new RepositoryEvidenceStageAbortedError();
  }
  return repositoryEvidenceBoundary(
    REPOSITORY_EVIDENCE_UNAVAILABLE,
    "inspect_merge_lineage",
    input.context,
    async () => {
      const ack = await sendRepoRuntimeCommand(
        input.db,
        target,
        inspectGitMergeCommand({
          agentId: String(input.agentId ?? "repository"),
          ...input.repository,
          submittedSha: input.submittedSha,
          acceptedHeadSha: input.acceptedHeadSha,
          mergeSha: input.mergeSha,
        }),
        {
          timeoutMs: 5_000,
          pinnedRepository: input.selected,
          executionFetchCredential: "witness" in input.credential ? input.credential : undefined,
          nonWaiting: input.nonWaiting,

          lockOwners: input.lockOwners,
        },
      );
      return gitMergeLineageResultSchema.parse(ack.result);
    },
  );
}
