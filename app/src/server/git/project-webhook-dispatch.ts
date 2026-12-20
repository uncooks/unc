import type { JsonObject } from "@/lib/json-value";
import type { GitProvider } from "@/server/db/schema";
import type * as handlers from "@/server/integrations/forge/artifact-state";
import {
  gitHubCheckRunSettlement,
  gitHubWorkflowJobProgress,
  gitLabJobUpdate,
  gitLabPipelineSettlement,
  type GitHubWorkflowJob,
} from "./ci-settlement";

export type ProjectWebhookCore =
  | {
      kind: "pr";
      payload: {
        prNumber: number;
        closedAt?: string;
        transitionUpdatedAt?: string;
        mergedAt?: string;
      };
    }
  | { kind: "check_started"; payload: handlers.CheckStartedPayload }
  | { kind: "check_cleared"; payload: handlers.CheckClearedPayload }
  | { kind: "ci_completed"; payload: handlers.CheckCompletedPayload }
  | {
      kind: "github_progress";
      payload: {
        branchRef?: string;
        headSha?: string;
        progress: import("@/lib/ci-status").CiRunUpdate;
      };
    }
  | {
      kind: "gitlab_progress";
      payload: { pipelineId: number; job: import("@/lib/ci-status").CiJobUpdate };
    }
  | { kind: "push"; payload: { branch: string } };

export interface NormalizedProjectWebhook {
  eventKey: string | null;
  cores: ProjectWebhookCore[];
}

/** Signed GitLab transition hooks also use the UTC timestamp form. */
export function webhookTimestamp(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const hook = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/.exec(value);
  const parsed = new Date(hook ? `${hook[1]}T${hook[2]}Z` : value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

interface GithubPayload {
  action?: string;
  pull_request?: {
    number?: number;
    closed_at?: string | null;
    merged_at?: string | null;
    merged?: boolean;
  };
  check_run?: Parameters<typeof gitHubCheckRunSettlement>[0] & {
    run_attempt?: number;
    check_suite?: { id?: number; head_sha?: string; pull_requests?: { number: number }[] };
  };
  workflow_job?: GitHubWorkflowJob & { run_attempt?: number };
  ref?: string;
}
interface GitlabPayload {
  object_attributes?: {
    id?: number;
    iid?: number;
    action?: string;
    state?: string;
    closed_at?: string | null;
    merged_at?: string | null;
    updated_at?: string | null;
    status?: string;
    ref?: string;
    source_sha?: string;
    sha?: string;
  };
  merge_request?: { iid: number };
  builds?: Parameters<typeof gitLabPipelineSettlement>[1];
  build_id?: number;
  build_name?: string;
  build_status?: string;
  build_allow_failure?: boolean;
  build_started_at?: string | null;
  build_finished_at?: string | null;
  pipeline_id?: number;
  ref?: string;
}

/** Normalization has no database or provider I/O. Both delivery routes use it. */
export function normalizeProjectWebhook(input: {
  provider: GitProvider;
  event: string;
  payload: JsonObject;
}): NormalizedProjectWebhook {
  const result: NormalizedProjectWebhook = { eventKey: null, cores: [] };
  const { event } = input;
  if (input.provider === "github") {
    const p = input.payload as GithubPayload;
    if (["pull_request", "pull_request_review", "pull_request_review_comment"].includes(event)) {
      if (p.pull_request?.number != null)
        result.cores.push({
          kind: "pr",
          payload: {
            prNumber: p.pull_request.number,
            closedAt:
              p.action === "closed" && !p.pull_request.merged
                ? webhookTimestamp(p.pull_request.closed_at)
                : undefined,
            mergedAt:
              p.action === "closed" && p.pull_request.merged
                ? (webhookTimestamp(p.pull_request.merged_at) ??
                  webhookTimestamp(p.pull_request.closed_at))
                : undefined,
          },
        });
    }
    if (event === "check_run" && p.check_run) {
      const cr = p.check_run;
      const settlement = gitHubCheckRunSettlement(
        p.action === "completed" ? { ...cr, status: "completed" } : cr,
      );
      const target = {
        prNumber: cr.check_suite?.pull_requests?.[0]?.number,
        headSha: cr.check_suite?.head_sha,
      };
      if (p.action === "completed") {
        if (cr.id != null)
          result.eventKey = `check_run:${String(cr.id)}:attempt:${String(cr.run_attempt ?? 1)}:completed:${cr.conclusion ?? "none"}`;
        if (
          settlement.kind === "completed" &&
          (settlement.failed.length === 0 || target.prNumber != null)
        ) {
          result.cores.push({ kind: "ci_completed", payload: { ...target, ...settlement } });
        } else if (settlement.kind === "cleared" && target.prNumber != null) {
          result.cores.push({
            kind: "check_cleared",
            payload: { ...target, cleared: settlement.cleared, progress: settlement.progress },
          });
        }
      } else if (settlement.kind === "running" && target.prNumber != null) {
        result.cores.push({
          kind: "check_started",
          payload: { ...target, running: settlement.running, progress: settlement.progress },
        });
      }
    } else if (event === "workflow_job" && p.workflow_job) {
      const job = p.workflow_job;
      const progress = gitHubWorkflowJobProgress(job);
      if (p.action === "completed" && job.id != null)
        result.eventKey = `workflow_job:${String(job.id)}:attempt:${String(job.run_attempt ?? 1)}:completed:${job.conclusion ?? "none"}`;
      if (progress)
        result.cores.push({
          kind: "github_progress",
          payload: { branchRef: job.head_branch ?? undefined, headSha: job.head_sha, progress },
        });
    } else if (event === "push") {
      const branch = (p.ref ?? "").replace(/^refs\/heads\//, "");
      if (branch) result.cores.push({ kind: "push", payload: { branch } });
    }
  } else {
    const p = input.payload as GitlabPayload;
    const attrs = p.object_attributes;
    if (event === "Merge Request Hook" && attrs?.iid != null) {
      result.cores.push({
        kind: "pr",
        payload: {
          prNumber: attrs.iid,
          closedAt:
            attrs.action === "close" && attrs.state === "closed"
              ? webhookTimestamp(attrs.closed_at)
              : undefined,
          mergedAt:
            attrs.action === "merge" && attrs.state === "merged"
              ? (webhookTimestamp(attrs.merged_at) ??
                webhookTimestamp(attrs.closed_at) ??
                webhookTimestamp(attrs.updated_at))
              : undefined,
          transitionUpdatedAt:
            attrs.action === "close" && attrs.state === "closed"
              ? webhookTimestamp(attrs.updated_at)
              : undefined,
        },
      });
    } else if (event === "Pipeline Hook") {
      const settlement = gitLabPipelineSettlement(attrs?.status, p.builds ?? [], attrs?.id);
      const jobIds = (p.builds ?? [])
        .flatMap((build) => (build.id != null ? [build.id] : []))
        .sort((a, b) => a - b)
        .join(",");
      // GitLab sends an empty source_sha on branch pipelines.
      const headSha = attrs?.source_sha?.length ? attrs.source_sha : attrs?.sha;
      const target = { prNumber: p.merge_request?.iid, branchRef: attrs?.ref, headSha };
      if (settlement?.kind === "completed") {
        if (attrs?.id != null)
          result.eventKey = `pipeline:${String(attrs.id)}:jobs:${jobIds}:completed:${attrs.status ?? "none"}`;
        result.cores.push({ kind: "ci_completed", payload: { ...target, ...settlement } });
      } else if (settlement?.kind === "running") {
        result.cores.push({
          kind: "check_started",
          payload: { ...target, running: settlement.running, progress: settlement.progress },
        });
      } else if (settlement?.kind === "cleared") {
        if (attrs?.id != null)
          result.eventKey = `pipeline:${String(attrs.id)}:jobs:${jobIds}:completed:${attrs.status ?? "none"}`;
        result.cores.push({
          kind: "check_cleared",
          payload: { ...target, cleared: settlement.cleared, progress: settlement.progress },
        });
      }
      if (p.merge_request)
        result.cores.push({ kind: "pr", payload: { prNumber: p.merge_request.iid } });
    } else if (event === "Job Hook") {
      const job = gitLabJobUpdate({
        id: p.build_id,
        name: p.build_name,
        status: p.build_status,
        allow_failure: p.build_allow_failure,
        started_at: p.build_started_at,
        finished_at: p.build_finished_at,
      });
      if (job && p.pipeline_id != null)
        result.cores.push({ kind: "gitlab_progress", payload: { pipelineId: p.pipeline_id, job } });
    } else if (event === "Push Hook") {
      const branch = (p.ref ?? "").replace(/^refs\/heads\//, "");
      if (branch) result.cores.push({ kind: "push", payload: { branch } });
    }
  }
  return result;
}
