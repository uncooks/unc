/**
 * Provider CI status mapped onto the check handler payloads in
 * `integrations/forge/artifact-state.ts`. The webhook route and the reconciliation read
 * (`GitProvider.getPullRequestChecks`) both build their payloads here, so a
 * late webhook and a reconciliation pass for the same pipeline carry the same
 * names and failed job ids. The handlers' refData CAS and the GitLab
 * `ci-settle:<checkIdentity>` event dedupe rely on that to settle and nudge once.
 * A GitHub head's settle event is keyed by its settled inventory instead.
 *
 * Every settlement also carries `progress`, the per-job update for
 * `refData.ciRun` (see `lib/ci-status.ts`). Its timestamps are normalized so
 * the webhook and the reconcile read write identical refData.
 */

import {
  gitHubJobKey,
  normalizeCiTimestamp,
  type CiJobUpdate,
  type CiRunUpdate,
} from "@/lib/ci-status";

export interface CiFailedJob {
  name: string;
  id: string;
}

export type CiSettlement = (
  | { kind: "running"; running: string[] }
  | {
      kind: "completed";
      succeeded: string[];
      failed: string[];
      failedJobs: CiFailedJob[];
      cleared: string[];
      errorByCheck?: Record<string, string>;
      outputSummary?: string;
    }
  | { kind: "cleared"; cleared: string[] }
) & { progress?: CiRunUpdate; statusRevision?: number };

export interface GitLabBuildStatus {
  id?: number;
  name?: string;
  status?: string;
  allow_failure?: boolean;
  /** Set by `gitLabPipelineSettlement` on a failure the pipeline ignored. */
  ignored_failure?: boolean;
  started_at?: string | null;
  finished_at?: string | null;
}

const GITLAB_QUEUED = new Set([
  "created",
  "pending",
  "waiting_for_resource",
  "preparing",
  "scheduled",
]);
const GITLAB_RUNNING = new Set(["running", "canceling"]);
const GITLAB_CLEARED = new Set(["skipped", "canceled", "manual"]);

function gitLabJobStatus(status: string | undefined): CiJobUpdate["status"] | null {
  if (status === undefined) return null;
  if (GITLAB_QUEUED.has(status)) return "queued";
  if (GITLAB_RUNNING.has(status)) return "running";
  if (status === "success") return "success";
  if (status === "failed") return "failure";
  if (GITLAB_CLEARED.has(status)) return "cleared";
  return null;
}

/** One GitLab job as a progress update; `null` without a name or a known status. */
export function gitLabJobUpdate(build: GitLabBuildStatus): CiJobUpdate | null {
  const status = gitLabJobStatus(
    build.status === "failed" && build.allow_failure ? "skipped" : build.status,
  );
  if (!build.name || !status) return null;
  const startedAt = normalizeCiTimestamp(build.started_at);
  const finishedAt = normalizeCiTimestamp(build.finished_at);
  // GitLab resumes skipped/manual jobs under the same id; a canceled job or
  // an ignored failure only comes back as a retry with a new id.
  const final =
    status === "cleared" &&
    (build.status === "canceled" || build.status === "failed" || build.ignored_failure === true);
  return {
    key: build.name,
    ...(build.id != null ? { id: build.id } : {}),
    name: build.name,
    status,
    ...(final ? { final: true as const } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
  };
}

export function gitLabProgress(
  builds: readonly GitLabBuildStatus[],
  pipelineId: number | undefined,
): CiRunUpdate {
  return {
    ...(pipelineId !== undefined ? { pipelineId } : {}),
    jobs: builds.flatMap((build) => gitLabJobUpdate(build) ?? []),
  };
}

function names(builds: readonly GitLabBuildStatus[], keep: (status?: string) => boolean): string[] {
  return builds
    .filter((build) => keep(build.status))
    .map((build) => build.name)
    .filter((name): name is string => !!name);
}

/**
 * One GitLab pipeline. Terminal `success`/`failed` partitions every build:
 * passed, failed, and the rest (skipped after a failed stage, canceled,
 * manual, never started) cleared so no `running` key outlives the pipeline.
 * `null` when there is nothing to record.
 */
export function gitLabPipelineSettlement(
  status: string | undefined,
  builds: readonly GitLabBuildStatus[],
  pipelineId?: number,
): CiSettlement | null {
  let ignoredFailure = false;
  const normalized = builds.map((build) => {
    if (build.status === "failed" && (status === "success" || build.allow_failure === true)) {
      ignoredFailure = true;
      return { ...build, status: "skipped", ignored_failure: true };
    }
    return build;
  });
  const settlement = gitLabPipelineGateSettlement(status, normalized, ignoredFailure);
  return settlement ? { ...settlement, progress: gitLabProgress(normalized, pipelineId) } : null;
}

function gitLabPipelineGateSettlement(
  status: string | undefined,
  builds: readonly GitLabBuildStatus[],
  ignoredFailure: boolean,
): CiSettlement | null {
  if (status === "success" || status === "failed") {
    const succeeded = names(builds, (s) => s === "success");
    const failed = names(builds, (s) => s === "failed");
    if (succeeded.length === 0 && failed.length === 0 && !ignoredFailure) return null;
    return {
      kind: "completed",
      succeeded,
      failed,
      failedJobs: builds.flatMap((build) =>
        build.status === "failed" && build.name && build.id != null
          ? [{ name: build.name, id: String(build.id) }]
          : [],
      ),
      cleared: names(builds, (s) => s !== "success" && s !== "failed"),
    };
  }
  if (status === "running" || status === "pending") {
    const running = names(builds, (s) => s === "running" || s === "pending" || s === "created");
    return running.length > 0 ? { kind: "running", running } : null;
  }
  if (status === "canceled" || status === "skipped") {
    const cleared = names(builds, () => true);
    return cleared.length > 0 ? { kind: "cleared", cleared } : null;
  }
  return null;
}

export interface GitHubCheckRunStatus {
  id?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  output?: { title?: string | null; summary?: string | null };
  details_url?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  check_suite?: { id?: number } | null;
}

function gitHubJobStatus(
  status: string | undefined,
  conclusion: string | null | undefined,
): CiJobUpdate["status"] {
  if (status === "in_progress") return "running";
  if (status !== "completed") return "queued";
  if (conclusion === "success") return "success";
  if (isGitHubFailure(conclusion)) return "failure";
  return "cleared";
}

function isGitHubFailure(conclusion: string | null | undefined): boolean {
  return conclusion === "failure" || conclusion === "timed_out" || conclusion === "action_required";
}

function gitHubCheckRunProgress(run: GitHubCheckRunStatus, name: string): CiRunUpdate {
  const status = gitHubJobStatus(run.status, run.conclusion);
  const startedAt = status === "queued" ? undefined : normalizeCiTimestamp(run.started_at);
  const finishedAt = normalizeCiTimestamp(run.completed_at);
  return {
    jobs: [
      {
        key: gitHubJobKey(name, {
          detailsUrl: run.details_url,
          checkSuiteId: run.check_suite?.id,
        }),
        ...(run.id != null ? { id: run.id } : {}),
        name,
        status,
        ...(status === "cleared" ? { final: true as const } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(finishedAt ? { finishedAt } : {}),
      },
    ],
  };
}

/** The `workflow_job` webhook's job. GitHub Actions only. */
export interface GitHubWorkflowJob {
  id?: number;
  run_id?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  check_run_url?: string | null;
  head_sha?: string;
  head_branch?: string | null;
}

/**
 * One Actions job as a progress update. Its id is the check run id (the tail
 * of `check_run_url`), so it orders against the job's `check_run` deliveries.
 */
export function gitHubWorkflowJobProgress(job: GitHubWorkflowJob): CiRunUpdate | null {
  if (!job.name) return null;
  const checkRunId = /\/check-runs\/(\d+)$/.exec(job.check_run_url ?? "")?.[1];
  const id = checkRunId ? Number(checkRunId) : job.id;
  // `waiting` (environment approval), `requested` and `pending` map to
  // queued: the job has not started, whatever `started_at` says.
  const status = gitHubJobStatus(job.status, job.conclusion);
  const startedAt = normalizeCiTimestamp(job.started_at);
  const finishedAt = normalizeCiTimestamp(job.completed_at);
  return {
    jobs: [
      {
        key: gitHubJobKey(job.name, { runId: job.run_id }),
        ...(id != null ? { id } : {}),
        name: job.name,
        status,
        ...(status === "cleared" ? { final: true as const } : {}),
        ...(startedAt && status !== "queued" ? { startedAt } : {}),
        ...(finishedAt ? { finishedAt } : {}),
      },
    ],
  };
}

/**
 * One GitHub check run. Failure, timeout and required action need attention.
 * Cancelled, neutral, skipped and stale conclusions clear the check.
 */
export function gitHubCheckRunSettlement(run: GitHubCheckRunStatus): CiSettlement {
  const name = run.name ?? "CI";
  return {
    ...gitHubCheckRunGateSettlement(run, name),
    progress: gitHubCheckRunProgress(run, name),
  };
}

function gitHubCheckRunGateSettlement(run: GitHubCheckRunStatus, name: string): CiSettlement {
  if (run.status !== "completed") return { kind: "running", running: [name] };
  if (isGitHubFailure(run.conclusion)) {
    const title = run.output?.title ?? undefined;
    const summary = run.output?.summary ?? undefined;
    return {
      kind: "completed",
      succeeded: [],
      failed: [name],
      failedJobs: run.id != null ? [{ name, id: String(run.id) }] : [],
      cleared: [],
      ...(title ? { errorByCheck: { [name]: title } } : {}),
      ...(summary !== undefined ? { outputSummary: summary } : {}),
    };
  }
  if (run.conclusion === "success") {
    return { kind: "completed", succeeded: [name], failed: [], failedJobs: [], cleared: [] };
  }
  return { kind: "cleared", cleared: [name] };
}

/** Every check name a settlement records or clears. */
export function ciSettlementCheckNames(settlement: CiSettlement): string[] {
  switch (settlement.kind) {
    case "running":
      return settlement.running;
    case "cleared":
      return settlement.cleared;
    case "completed":
      return [...settlement.succeeded, ...settlement.failed, ...settlement.cleared];
  }
}
