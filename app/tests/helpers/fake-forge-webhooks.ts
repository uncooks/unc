import { createHash, createHmac, randomUUID } from "node:crypto";
import type { JsonValue } from "@/lib/json-value";
import { FAKE_GITHUB_APP_CREDENTIALS } from "./fake-github-app";
import { FAKE_GITHUB_SHA } from "./fake-github-provider";

export const FAKE_GITHUB_ROUTED_EVENTS = [
  "pull_request",
  "issue_comment",
  "check_run",
  "workflow_job",
  "push",
  "pull_request_review",
  "pull_request_review_comment",
] as const;
export type FakeGithubRoutedEvent = (typeof FAKE_GITHUB_ROUTED_EVENTS)[number];
export const FAKE_GITLAB_ROUTED_EVENTS = [
  "Merge Request Hook",
  "Note Hook",
  "Pipeline Hook",
  "Job Hook",
  "Push Hook",
] as const;
export type FakeGitlabRoutedEvent = (typeof FAKE_GITLAB_ROUTED_EVENTS)[number];
type Payload = Record<string, JsonValue>;

/** Fresh nested objects for each delivery; mutate payload fields to script transitions. */
export function githubWebhookPayload(
  event: FakeGithubRoutedEvent,
  input: {
    installationId?: number;
    repoId?: number;
    fullName?: string;
    prNumber?: number;
    headSha?: string;
    action?: string;
    commentId?: number;
    commentBody?: string;
    merged?: boolean;
    checkRunId?: number;
    workflowJobId?: number;
    workflowRunId?: number;
    status?: "queued" | "in_progress" | "completed";
    conclusion?: "success" | "failure" | "cancelled" | null;
    sender?: { login: string; type: "User" | "Bot" };
  } = {},
): Payload {
  const {
    installationId = 42,
    repoId = 7,
    fullName = "acme/api",
    prNumber = 1,
    headSha = FAKE_GITHUB_SHA,
    commentId = 100,
    sender = { login: "alice", type: "User" },
  } = input;
  const [owner = "acme", name = "api"] = fullName.split("/");
  const common = {
    installation: { id: installationId },
    repository: {
      id: repoId,
      full_name: fullName,
      name,
      owner: { login: owner },
      html_url: `https://github.com/${fullName}`,
      default_branch: "main",
    },
    sender,
  };
  const action =
    input.action ??
    (event === "pull_request"
      ? "synchronize"
      : event === "issue_comment" || event === "pull_request_review_comment"
        ? "created"
        : event === "pull_request_review"
          ? "submitted"
          : "completed");
  const status =
    input.status ??
    (action === "completed" ? "completed" : action === "in_progress" ? "in_progress" : "queued");
  const conclusion =
    status === "completed" ? (input.conclusion === undefined ? "success" : input.conclusion) : null;
  const pr = {
    id: 501,
    number: prNumber,
    node_id: "PR_fake_501",
    html_url: `https://github.com/${fullName}/pull/${String(prNumber)}`,
    state: action === "closed" ? "closed" : "open",
    merged: input.merged ?? false,
    merge_commit_sha: input.merged ? headSha : null,
    merged_at: input.merged ? "2026-10-19T12:00:00Z" : null,
    closed_at: action === "closed" ? "2026-10-19T12:00:00Z" : null,
    head: { ref: "feature/test", sha: headSha },
    base: { ref: "main" },
    mergeable_state: "clean",
  };
  switch (event) {
    case "pull_request":
      return { ...common, action, number: prNumber, pull_request: pr };
    case "issue_comment":
      return {
        ...common,
        action,
        issue: { number: prNumber, pull_request: { url: pr.html_url } },
        comment: {
          id: commentId,
          body: input.commentBody ?? "@unc please review",
          user: { id: 1, ...sender },
        },
      };
    case "check_run":
      return {
        ...common,
        action,
        check_run: {
          id: input.checkRunId ?? 201,
          name: "tests",
          status,
          conclusion,
          head_sha: headSha,
          details_url: `https://github.com/${fullName}/actions/runs/301/job/401`,
          started_at: "2026-10-19T11:59:00Z",
          completed_at: "2026-10-19T12:00:00Z",
          output: { title: "Tests", summary: "passed" },
          check_suite: { id: 301, head_sha: headSha, pull_requests: [{ number: prNumber }] },
        },
      };
    case "workflow_job":
      return {
        ...common,
        action,
        workflow_job: {
          id: input.workflowJobId ?? 401,
          run_id: input.workflowRunId ?? 301,
          name: "tests",
          head_sha: headSha,
          head_branch: "feature/test",
          status,
          conclusion,
          started_at: "2026-10-19T11:59:00Z",
          completed_at: "2026-10-19T12:00:00Z",
          steps: [],
        },
      };
    case "push":
      return {
        ...common,
        ref: "refs/heads/main",
        before: "b".repeat(40),
        after: headSha,
        deleted: false,
        commits: [{ id: headSha }],
      };
    case "pull_request_review":
      return {
        ...common,
        action,
        pull_request: pr,
        review: { id: 601, state: "approved", body: "review", user: sender, commit_id: headSha },
      };
    case "pull_request_review_comment":
      return {
        ...common,
        action,
        pull_request: pr,
        comment: {
          id: commentId,
          body: input.commentBody ?? "@unc please review",
          user: { id: 1, ...sender },
          commit_id: headSha,
          path: "src/index.ts",
          line: 1,
        },
      };
  }
}

export function gitlabWebhookPayload(
  event: FakeGitlabRoutedEvent,
  input: {
    repoId?: number;
    fullName?: string;
    prNumber?: number;
    headSha?: string;
    action?: string;
    commentId?: number;
    commentBody?: string;
    status?: "pending" | "running" | "success" | "failed" | "canceled" | "skipped";
  } = {},
): Payload {
  const {
    repoId = 7,
    fullName = "acme/api",
    prNumber = 1,
    headSha = FAKE_GITHUB_SHA,
    action = "update",
    commentId = 100,
    status = "success",
  } = input;
  const common = {
    project: {
      id: repoId,
      path_with_namespace: fullName,
      web_url: `https://gitlab.test/${fullName}`,
      default_branch: "main",
    },
    user: { username: "alice" },
  };
  const mr = {
    id: 501,
    iid: prNumber,
    action,
    state: action === "close" ? "closed" : action === "merge" ? "merged" : "opened",
    source_branch: "feature/test",
    target_branch: "main",
    last_commit: { id: headSha },
    url: `https://gitlab.test/${fullName}/-/merge_requests/${String(prNumber)}`,
    merge_status: "can_be_merged",
    detailed_merge_status: "mergeable",
    merge_commit_sha: action === "merge" ? headSha : null,
    closed_at: action === "close" ? "2026-10-19T12:00:00Z" : null,
    merged_at: action === "merge" ? "2026-10-19T12:00:00Z" : null,
    updated_at: "2026-10-19T12:00:00Z",
  };
  switch (event) {
    case "Merge Request Hook":
      return { ...common, object_kind: "merge_request", object_attributes: mr };
    case "Note Hook":
      return {
        ...common,
        object_kind: "note",
        object_attributes: {
          id: commentId,
          noteable_type: "MergeRequest",
          note: input.commentBody ?? "@unc please review",
        },
        merge_request: mr,
      };
    case "Pipeline Hook":
      return {
        ...common,
        object_kind: "pipeline",
        object_attributes: {
          id: 301,
          status,
          sha: headSha,
          source_sha: headSha,
          ref: "feature/test",
        },
        merge_request: mr,
        builds: [
          {
            id: 401,
            name: "tests",
            status,
            stage: "test",
            started_at: "2026-10-19T11:59:00Z",
            finished_at: "2026-10-19T12:00:00Z",
          },
        ],
      };
    case "Job Hook":
      return {
        ...common,
        object_kind: "build",
        build_id: 401,
        build_name: "tests",
        build_status: status,
        build_stage: "test",
        ref: "feature/test",
        sha: headSha,
        pipeline_id: 301,
        commit: { id: headSha },
        merge_request: mr,
      };
    case "Push Hook":
      return {
        ...common,
        object_kind: "push",
        ref: "refs/heads/main",
        before: "b".repeat(40),
        after: headSha,
        commits: [{ id: headSha }],
      };
  }
}

/** The exact raw bytes and hashes travel together, including for replay/tamper tests. */
export function signGithubWebhook(input: {
  event: FakeGithubRoutedEvent | "release" | "installation" | "installation_repositories" | "ping";
  payload: JsonValue;
  projectId?: string;
  secret?: string;
  deliveryId?: string;
}) {
  const body = JSON.stringify(input.payload);
  const secret = input.secret ?? FAKE_GITHUB_APP_CREDENTIALS.webhookSecret ?? "webhook-secret";
  const deliveryId = input.deliveryId ?? randomUUID();
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const payloadHash = createHash("sha256").update(body).digest("hex");
  const headers = new Headers({
    "content-type": "application/json",
    "x-github-event": input.event,
    "x-github-delivery": deliveryId,
    "x-hub-signature-256": signature,
  });
  const url = `https://unc.test/api/webhooks/${input.projectId ?? "github-app"}`;
  return {
    body,
    headers,
    signature,
    payloadHash,
    deliveryId,
    request: () => new Request(url, { method: "POST", headers, body }),
  };
}

export function signGitlabWebhook(input: {
  event: FakeGitlabRoutedEvent;
  payload: JsonValue;
  projectId: string;
  secret: string;
  deliveryId?: string;
}) {
  const body = JSON.stringify(input.payload);
  const deliveryId = input.deliveryId ?? randomUUID();
  const payloadHash = createHash("sha256").update(body).digest("hex");
  const headers = new Headers({
    "content-type": "application/json",
    "x-gitlab-event": input.event,
    "x-gitlab-event-uuid": deliveryId,
    "x-gitlab-token": input.secret,
  });
  headers.set("idempotency-key", deliveryId);
  if (input.secret.startsWith("whsec_")) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const digest = createHmac("sha256", Buffer.from(input.secret.slice(6), "base64"))
      .update(`${deliveryId}.${timestamp}.${body}`)
      .digest("base64");
    headers.delete("x-gitlab-token");
    headers.set("webhook-id", deliveryId);
    headers.set("webhook-timestamp", timestamp);
    headers.set("webhook-signature", `v1,${digest}`);
  }
  return {
    body,
    headers,
    payloadHash,
    deliveryId,
    request: () =>
      new Request(`https://unc.test/api/webhooks/${input.projectId}`, {
        method: "POST",
        headers,
        body,
      }),
  };
}
