import type { JsonObject } from "@/lib/json-value";
import { occurrence, type ForgeNormalizationContext } from "@/server/integrations/forge/normalize";
import { normalizeGithub } from "@/server/integrations/forge/github/normalize";
import { normalizeGitlab } from "@/server/integrations/forge/gitlab/normalize";
import {
  createCiFailureNotice,
  formatCiUploadRefs,
} from "@/server/integrations/forge/ci-diagnostics";
import { ciArtifactsFilename, ciLogFilename } from "@/server/integrations/forge/ci-log";
import type {
  ForgePayload,
  ForgeProvider,
  ForgeRepository,
} from "@/server/integrations/forge/contracts";
import type { CommitChecks, CheckRunDetails } from "@/server/git/provider-types";
import { fullGitShaSchema } from "@/server/integrations/routing/registry";
import type { NormalizedOccurrence } from "@/server/integrations/routing/registry";

export const SAMPLE_UPLOAD_ID = "11111111-1111-4111-8111-111111111111";
export const SAMPLE_TIME = "2026-10-22T12:00:00.000Z";
export const SAMPLE_SHA = fullGitShaSchema.parse("a".repeat(40));
export function forgeRepository(provider: ForgeProvider): ForgeRepository {
  return {
    id: "7",
    host: `${provider}.com`,
    fullPath: "acme/api",
    url: `https://${provider}.com/acme/api`,
  };
}
export function forgeContext(provider: ForgeProvider): ForgeNormalizationContext {
  return {
    receivedAt: new Date(SAMPLE_TIME),
    authority: {
      provider,
      accountId: "account",
      lifecycleRevision: null,
      accessRevision: null,
      secretId: null,
      secretUpdatedAt: null,
      repository: forgeRepository(provider),
      config: { via: "pat", projectId: "project" },
    },
  };
}
export const CI_JOB = { checkName: "unit tests", jobId: "91", name: "unit tests" };
export const CI_INVENTORY: Extract<CommitChecks, { status: "ok" }> = {
  status: "ok",
  items: [
    {
      kind: "run",
      id: "91",
      attempt: 1,
      name: "unit tests",
      status: "completed",
      conclusion: "failure",
    },
  ],
  settlements: [
    {
      kind: "completed",
      succeeded: [],
      failed: ["unit tests"],
      failedJobs: [{ name: "unit tests", id: "91" }],
      cleared: [],
      errorByCheck: { "unit tests": "Assertion failed" },
      outputSummary: "1 failing test in scheduler.test.ts",
    },
  ],
  failedJobs: [CI_JOB],
};
export const CI_DETAILS: CheckRunDetails = {
  annotations: [
    { path: "src/scheduler.ts", line: 42, message: "Expected retry count 2, received 3" },
  ],
  annotationsTruncated: true,
  failedStep: {
    command: "pnpm test tests/scheduler.test.ts",
    logText: "AssertionError: retry budget exceeded",
  },
  failedTests: [
    { name: "limits retries", suite: "scheduler", message: "expected 3 to be 2", suiteJobCount: 2 },
  ],
  logText: "AssertionError: retry budget exceeded",
};
export const CI_OVERFLOW_FILES = {
  checkOutput: {
    filename: "ci-check-output.txt",
    uploadId: "22222222-2222-4222-8222-222222222222",
  },
  tests: { filename: "ci-failed-tests.txt", uploadId: "33333333-3333-4333-8333-333333333333" },
  annotations: { filename: "ci-annotations.txt", uploadId: "44444444-4444-4444-8444-444444444444" },
};
export function ciFields() {
  const log = {
    filename: ciLogFilename(CI_JOB.checkName, CI_JOB.jobId),
    uploadId: SAMPLE_UPLOAD_ID,
  };
  const artifacts = {
    filename: ciArtifactsFilename("run:4410", CI_JOB.checkName, CI_JOB.jobId),
    uploadId: "55555555-5555-4555-8555-555555555555",
  };
  const notice = createCiFailureNotice(
    SAMPLE_SHA,
    CI_INVENTORY,
    [{ job: CI_JOB, details: CI_DETAILS, log, artifacts }],
    CI_OVERFLOW_FILES,
    {
      gaps: [{ name: "playwright-videos", jobs: [CI_JOB.name], reason: "expired" }],
      unlisted: [],
    },
  );
  return {
    failureSummary: notice.text,
    failureSummaryFormat: "markdown" as const,
    uploadRefs: formatCiUploadRefs([log, artifacts]),
  };
}

/** Provider-shaped human payloads use the same normalizers as authenticated ingress. */
export function forgeSample(provider: ForgeProvider, event: string): NormalizedOccurrence {
  const context = forgeContext(provider),
    repository = context.authority.repository;
  const parent = {
    number: 12,
    title: "Bound scheduler retries",
    body: "@unc implement the retry budget",
    html_url: `${repository.url}/pull/12`,
    updated_at: SAMPLE_TIME,
    user: { id: 42 },
    labels: [{ name: "unc" }],
    head: {
      sha: SAMPLE_SHA,
      ref: "retry-budget",
      repo: { id: 7, full_name: "acme/api", html_url: repository.url },
    },
    base: { ref: "main" },
  };
  if (["comment.created", "issue.updated", "pr.updated", "review.submitted"].includes(event)) {
    if (provider === "github") {
      const raw = {
        repository: { id: 7 },
        sender: { id: 42, login: "alice", type: "User" },
        action: event === "review.submitted" ? "submitted" : "opened",
        ...(event === "issue.updated" ? { issue: parent } : { pull_request: parent }),
        comment: {
          id: 19,
          body: "@unc implement the retry budget",
          updated_at: SAMPLE_TIME,
          user: { id: 42 },
          html_url: `${repository.url}/pull/12#issuecomment-19`,
        },
        review: {
          id: 20,
          body: "Please cover exhausted retries.",
          state: "changes_requested",
          submitted_at: SAMPLE_TIME,
          user: { id: 42 },
          html_url: `${repository.url}/pull/12#pullrequestreview-20`,
        },
      };
      const kind =
        event === "comment.created"
          ? "issue_comment"
          : event === "review.submitted"
            ? "pull_request_review"
            : event === "pr.updated"
              ? "pull_request"
              : "issues";
      const result = normalizeGithub(kind, raw, context).find(
        (item) => item.envelope.type === `github.${event}`,
      );
      if (!result) throw new Error(`Missing GitHub sample: ${event}`);
      return result;
    }
    // GitLab approvals share the MR event route; review.submitted is a configurable follow-up event.
    if (event !== "review.submitted") {
      const attrs = {
        id: 19,
        iid: 12,
        action: "open",
        title: parent.title,
        description: parent.body,
        note: "@unc implement the retry budget",
        noteable_type: "MergeRequest",
        author_id: 42,
        updated_at: SAMPLE_TIME,
        url: `${repository.url}/-/merge_requests/12`,
        source_branch: "retry-budget",
        target_branch: "main",
        last_commit: { id: SAMPLE_SHA },
        source_project_id: 7,
      };
      const kind =
        event === "comment.created" ? "note" : event === "pr.updated" ? "merge_request" : "issue";
      const result = normalizeGitlab(
        `${kind} Hook`,
        {
          project: { id: 7 },
          user: { id: 42, username: "alice" },
          object_kind: kind,
          object_attributes: attrs,
          merge_request: { iid: 12, title: parent.title },
        },
        context,
      ).find((item) => item.envelope.type === `gitlab.${event}`);
      if (!result) throw new Error(`Missing GitLab sample: ${event}`);
      return result;
    }
  }
  if (["tag", "release", "deployment"].includes(event)) {
    const ref = event === "tag" ? "refs/tags/v1.2.3" : "refs/heads/main";
    const raw: JsonObject =
      provider === "github"
        ? {
            repository: { id: 7 },
            sender: { id: 42, login: "alice", type: "User" },
            action: "published",
            ref,
            after: SAMPLE_SHA,
            release: {
              id: 5,
              tag_name: "v1.2.3",
              name: "Retry budget",
              body: "Retry budget release",
              html_url: `${repository.url}/releases/v1.2.3`,
              published_at: SAMPLE_TIME,
              updated_at: SAMPLE_TIME,
            },
            deployment: {
              id: 5,
              sha: SAMPLE_SHA,
              ref: "main",
              environment: "staging",
              updated_at: SAMPLE_TIME,
            },
            deployment_status: { id: 6, state: "failure", updated_at: SAMPLE_TIME },
          }
        : {
            project: { id: 7 },
            user: { id: 42, username: "alice" },
            object_kind: event === "tag" ? "tag_push" : event,
            ref,
            after: SAMPLE_SHA,
            checkout_sha: SAMPLE_SHA,
            event_created_at: SAMPLE_TIME,
            tag: "v1.2.3",
            name: "Retry budget",
            description: "Retry budget release",
            url: `${repository.url}/-/releases/v1.2.3`,
            released_at: SAMPLE_TIME,
            commit: { id: SAMPLE_SHA },
            deployment_id: 5,
            status: "failed",
            status_changed_at: SAMPLE_TIME,
            commit_sha: SAMPLE_SHA,
            environment: "staging",
          };
    const kind =
      provider === "github"
        ? event === "tag"
          ? "push"
          : event === "deployment"
            ? "deployment_status"
            : event
        : `${event} Hook`;
    const normalized = (provider === "github" ? normalizeGithub : normalizeGitlab)(
      kind,
      raw,
      context,
    ).find((item) => item.envelope.type === `${provider}.${event}`);
    if (!normalized) throw new Error(`Missing ${provider} provider sample: ${event}`);
    return normalized;
  }
  const machine = { repository, action: "updated", headSha: SAMPLE_SHA, branch: "main" };
  const payload: ForgePayload =
    event === "ci"
      ? {
          ...machine,
          kind: "ci",
          state: "failed",
          outcome: "failed",
          name: "CI",
          runId: "90",
          jobId: "91",
          url: null,
          failedJobs: [CI_JOB],
          ...ciFields(),
        }
      : event === "deployment"
        ? {
            ...machine,
            kind: "deployment",
            deploymentId: "5",
            environment: "staging",
            state: "failed",
            url: null,
          }
        : event === "review.submitted"
          ? {
              repository,
              action: "submitted",
              kind: "comment",
              target: { kind: "pr", number: 12 },
              title: parent.title,
              body: "Please cover exhausted retries.",
              url: parent.html_url,
              labels: [],
              confidential: false,
              command: null,
              commentId: "20",
              source: "review",
              updatedAt: SAMPLE_TIME,
              reviewState: "changes_requested",
            }
          : {
              ...machine,
              kind: event === "tag" ? "tag" : "release",
              tag: "v1.2.3",
              title: "Retry budget",
              body: "Retry budget release",
              url: `${repository.url}/releases/v1.2.3`,
              publishedAt: SAMPLE_TIME,
              providerTime: SAMPLE_TIME,
            };
  return occurrence(context, {
    payload,
    type: event,
    objectId: "91",
    revision: SAMPLE_TIME,
    actorId: "42",
    ...(event === "review.submitted" ? { actorLogin: "alice" } : {}),
    machine: event !== "review.submitted",
  });
}
