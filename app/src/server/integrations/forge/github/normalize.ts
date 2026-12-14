import { normalizeForgeCoreFact } from "../core-facts";
import { createHash } from "node:crypto";
import type { JsonObject } from "@/lib/json-value";
import type { NormalizedOccurrence } from "../../routing/registry";
import { forgeRepositorySchema, type ForgePayload, type ForgeRepository } from "../contracts";
import {
  object,
  text,
  id,
  number,
  sha,
  timestamp,
  forgePushEvidence,
  labels,
  parseForgeCommand,
  occurrence,
  machineOccurrences,
  type ForgeNormalizationContext,
  type ForgeNormalizedInput,
} from "../normalize";

function repository(raw: JsonObject): ForgeRepository | null {
  const url = text(raw.html_url);
  if (!URL.canParse(url)) return null;
  const parsed = forgeRepositorySchema.safeParse({
    host: url ? new URL(url).host : "github.com",
    id: id(raw.id),
    fullPath: text(raw.full_name),
    url,
  });
  return parsed.success ? parsed.data : null;
}
/** Only authenticated transport supplies context; wrapper installation/sender metadata is not authority. */
function normalizeGithubFresh(
  event: string,
  raw: JsonObject,
  context: ForgeNormalizationContext,
): NormalizedOccurrence[] {
  const repo = context.authority.repository;
  if (context.authority.provider !== "github" || id(object(raw.repository).id) !== repo.id)
    return [];
  const action = text(raw.action) || "updated";
  const sender = object(raw.sender);
  const actor = (user: JsonObject = sender) => ({
    actorId: id(user.id),
    actorLogin: text(user.login),
    selfBot:
      user.type === "Bot" &&
      Boolean(context.appSlug) &&
      text(user.login) === `${context.appSlug}[bot]`,
    bot: user.type === "Bot" || text(user.login).endsWith("[bot]"),
  });
  const issue = object(raw.issue);
  const pr = object(raw.pull_request);
  const comment = object(raw.comment);
  const review = object(raw.review);
  const targetKind = raw.pull_request || issue.pull_request ? ("pr" as const) : ("issue" as const);
  const parent = raw.pull_request ? pr : issue;
  const parentNumber = number(parent.number) || number(raw.number);
  const common = {
    repository: repo,
    action,
    target: { kind: targetKind, number: parentNumber },
    title: text(parent.title),
    body: text(parent.body),
    url: text(parent.html_url) || repo.url,
    labels: labels(parent.labels),
    confidential: false,
    command: null,
  };
  if (["issue_comment", "pull_request_review_comment", "pull_request_review"].includes(event)) {
    const content = event === "pull_request_review" ? review : comment;
    const commentId = id(content.id);
    const revision =
      timestamp(content.updated_at) ??
      timestamp(content.submitted_at) ??
      timestamp(content.created_at);
    if (!parentNumber || !commentId || !revision) return [];
    if (event === "pull_request_review" && !["submitted", "edited"].includes(action)) return [];
    const source =
      event === "pull_request_review"
        ? ("review" as const)
        : event === "pull_request_review_comment"
          ? ("review_comment" as const)
          : ("issue_comment" as const);
    const body = text(content.body);
    return [
      occurrence(context, {
        ...actor(),
        bodyAuthored: id(sender.id) === id(object(content.user).id),
        type:
          action === "edited"
            ? "comment.edited"
            : action === "deleted"
              ? "comment.deleted"
              : event === "pull_request_review"
                ? "review.submitted"
                : "comment.created",
        objectId: `${source}:${commentId}`,
        revision,
        ...(action === "edited"
          ? { discriminator: createHash("sha256").update(body).digest("hex") }
          : {}),
        mutation: action === "edited" || action === "deleted",
        deleted: action === "deleted",
        payload: {
          ...common,
          kind: "comment",
          body,
          url: text(content.html_url) || common.url,
          command:
            id(sender.id) === id(object(content.user).id)
              ? parseForgeCommand(body, context.projectSlugs)
              : null,
          commentId,
          source,
          updatedAt: revision,
          ...(source === "review" && action === "edited" && !timestamp(content.updated_at)
            ? { routingRefusal: "unordered_revision" }
            : {}),
          ...(source === "review" ? { reviewState: text(content.state).toLowerCase() } : {}),
        },
      }),
    ];
  }
  if (event === "issues" || event === "pull_request") {
    if (!parentNumber) return [];
    const revision = timestamp(parent.updated_at) ?? timestamp(parent.created_at);
    if (!revision) return [];
    const body = common.body;
    const bodyAuthored = id(sender.id) !== "" && id(sender.id) === id(object(parent.user).id);
    let payload: ForgePayload = {
      ...common,
      command: bodyAuthored ? parseForgeCommand(body, context.projectSlugs) : null,
      kind: "issue",
    };
    if (event === "pull_request") {
      const head = object(pr.head),
        base = object(pr.base);
      const headSha = sha(head.sha);
      if (!headSha || !text(head.ref) || !text(base.ref)) return [];
      payload = {
        ...common,
        command: bodyAuthored ? parseForgeCommand(body, context.projectSlugs) : null,
        kind: "pr",
        merged: pr.merged === true,
        headBranch: text(head.ref),
        headSha,
        baseBranch: text(base.ref),
        headRepository: repository(object(head.repo)),
      };
    }
    const label = text(object(raw.label).name);
    return [
      occurrence(context, {
        ...actor(),
        type: payload.kind === "pr" ? "pr.updated" : "issue.updated",
        bodyAuthored,
        objectId: `${targetKind}:${String(parentNumber)}`,
        revision,
        discriminator: label,
        label,
        payload,
      }),
    ];
  }
  if (event === "push") {
    const ref = text(raw.ref),
      headSha = sha(raw.after);
    if (!headSha || raw.deleted === true) return [];
    const revision = headSha;
    if (ref.startsWith("refs/tags/")) {
      return machineOccurrences(context, {
        ...actor(),
        type: "tag",
        objectId: ref,
        revision,
        payload: {
          repository: repo,
          action: "pushed",
          kind: "tag",
          headSha,
          branch: null,
          tag: ref.slice(10),
          title: ref.slice(10),
          body: "",
          url: null,
          publishedAt: null,
          providerTime: timestamp(object(raw.repository).pushed_at),
        },
      });
    }
    if (!ref.startsWith("refs/heads/")) return [];
    const beforeSha = sha(raw.before),
      pusher = actor();
    return [
      occurrence(context, {
        ...pusher,
        machine: true,
        type: "push",
        objectId: ref,
        revision,
        // Origin, pusher and push time identify one move; delivery copies share all three.
        discriminator: JSON.stringify([beforeSha ?? "", forgePushEvidence(raw, context)]),
        payload: {
          repository: repo,
          action: "pushed",
          kind: "push",
          beforeSha,
          headSha,
          branch: ref.slice(11),
          discoveredPullRequest: null,
        },
      }),
    ];
  }
  // A create(tag) has no immutable SHA and never independently authorizes a release/tag follow-up.
  if (event === "create") return [];
  if (event === "release") {
    const release = object(raw.release);
    const publishedAt = timestamp(release.published_at);
    const releaseId = id(release.id),
      tag = text(release.tag_name);
    if (!releaseId || !tag) return [];
    return machineOccurrences(context, {
      ...actor(),
      type: "release",
      objectId: `release:${releaseId}`,
      revision: timestamp(release.updated_at) ?? publishedAt ?? "unverified",
      payload: {
        repository: repo,
        action,
        kind: "release",
        headSha: null,
        branch: null,
        tag,
        title: text(release.name),
        body: text(release.body),
        url: text(release.html_url) || null,
        publishedAt,
        providerTime: null,
      },
    });
  }
  if (event === "deployment" || event === "deployment_status") {
    const deployment = object(raw.deployment),
      status = object(raw.deployment_status);
    const deploymentId = id(deployment.id);
    if (!deploymentId) return [];
    return machineOccurrences(context, {
      ...actor(),
      type: "deployment",
      objectId: `deployment:${deploymentId}`,
      revision:
        timestamp(
          status.updated_at ?? status.created_at ?? deployment.updated_at ?? deployment.created_at,
        ) ??
        (id(status.id) || deploymentId),
      discriminator: `${text(status.state)}:${id(status.id)}`,
      payload: {
        repository: repo,
        action: event,
        kind: "deployment",
        headSha: sha(deployment.sha),
        branch: text(deployment.ref) || null,
        deploymentId,
        environment: text(deployment.environment),
        state: text(status.state) || "created",
        url: text(status.target_url) || null,
      },
    });
  }
  if (["check_run", "check_suite", "workflow_run", "workflow_job", "status"].includes(event)) {
    const run = event === "status" ? raw : object(raw[event]);
    // Jobs, checks and statuses own distinct identities even within one workflow run.
    const objectId = id(run.id);
    if (!objectId) return [];
    const runId = event === "workflow_job" ? id(run.run_id) : objectId;
    const state = text(run.conclusion) || text(run.status) || text(run.state) || action;
    const revision =
      timestamp(run.completed_at ?? run.updated_at ?? run.created_at ?? run.started_at) ??
      (id(run.id) || state);
    const input: ForgeNormalizedInput = {
      ...actor(),
      type: "ci",
      objectId: `${event}:${objectId}`,
      revision,
      discriminator: `${state}:${event === "workflow_job" ? runId : ""}:${id(run.run_attempt) || "1"}`,
      payload: {
        repository: repo,
        action: event,
        kind: "ci",
        headSha: sha(run.head_sha ?? run.sha),
        branch: text(run.head_branch) || null,
        runId:
          event === "workflow_job"
            ? id(run.run_id) || null
            : event === "workflow_run"
              ? runId || null
              : null,
        jobId: event === "workflow_job" || event === "check_run" ? id(run.id) || null : null,
        state,
        name: text(run.name) || text(run.context),
        url: text(run.html_url) || text(run.target_url) || null,
      },
    };
    return machineOccurrences(context, input);
  }
  return [];
}

export function normalizeGithub(
  event: string,
  raw: JsonObject,
  context: ForgeNormalizationContext,
): NormalizedOccurrence[] {
  if (context.authority.provider !== "github") return [];
  const facts = normalizeForgeCoreFact(event, raw, context);
  const fresh = normalizeGithubFresh(event, raw, context);
  return [
    ...facts,
    ...fresh.filter(
      (item) => item.envelope.type !== "github.ci.state" && item.envelope.type !== "github.ci",
    ),
  ];
}
