import { normalizeForgeCoreFact } from "../core-facts";
import type { JsonObject } from "@/lib/json-value";
import type { NormalizedOccurrence } from "../../routing/registry";
import { type ForgePayload, type ForgeRepository } from "../contracts";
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
} from "../normalize";

/** Only the acting reviewer's explicit, non-re-request transition is a submitted review. */
function submittedReviewerState(raw: JsonObject, actorId: string): string | null {
  const changes = object(raw.changes).reviewers;
  if (!Array.isArray(changes) || changes.length !== 2) return null;
  const [before, after] = changes;
  if (!Array.isArray(before) || !Array.isArray(after) || !actorId) return null;
  const previous = before.map(object).find((reviewer) => id(reviewer.id) === actorId);
  const current = after.map(object).find((reviewer) => id(reviewer.id) === actorId);
  if (
    !current ||
    (previous && previous.re_requested !== false) ||
    current.re_requested !== false ||
    previous?.state === current.state
  )
    return null;
  return text(current.state) || null;
}

/** GitLab numbers are IIDs. Global object ids are only revision/subject evidence. */
function normalizeGitlabFresh(
  event: string,
  raw: JsonObject,
  context: ForgeNormalizationContext,
): NormalizedOccurrence[] {
  const repo = context.authority.repository;
  if (
    context.authority.provider !== "gitlab" ||
    (id(object(raw.project).id) || id(raw.project_id)) !== repo.id
  )
    return [];
  const attrs = object(raw.object_attributes),
    user = object(raw.user);
  const action = text(attrs.action) || text(raw.action) || "updated";
  const actor = {
    actorId: id(user.id) || id(raw.user_id),
    actorLogin: text(user.username),
    bot:
      user.bot === true || user.user_type === "project_bot" || user.user_type === "service_account",
  };
  const kind = text(raw.object_kind);
  if (kind === "note" || event === "Note Hook" || event === "Confidential Note Hook") {
    if (attrs.system === true) return [];
    const mr = object(raw.merge_request),
      issue = object(raw.issue);
    const targetKind =
      text(attrs.noteable_type) === "MergeRequest" ? ("pr" as const) : ("issue" as const);
    const parent = targetKind === "pr" ? mr : issue;
    const iid = number(parent.iid),
      commentId = id(attrs.id);
    const revision = timestamp(attrs.updated_at ?? attrs.created_at);
    if (!iid || !commentId || !revision) return [];
    const body = text(attrs.note);
    // The event type can inherit the parent's confidentiality; explicit flags belong to the note.
    const privateNote =
      attrs.internal === true ||
      attrs.confidential === true ||
      (parent.confidential !== true &&
        (raw.event_type === "confidential_note" ||
          attrs.event_type === "confidential_note" ||
          event === "Confidential Note Hook"));
    const confidential = parent.confidential === true || privateNote;
    return [
      occurrence(context, {
        ...actor,
        bodyAuthored: actor.actorId !== "" && actor.actorId === id(attrs.author_id),
        type: action === "update" ? "comment.edited" : "comment.created",
        objectId: `note:${commentId}`,
        revision,
        mutation: action === "update",
        payload: {
          repository: repo,
          kind: "comment",
          action,
          target: { kind: targetKind, number: iid },
          title: text(parent.title),
          body,
          url:
            text(attrs.url) ||
            `${repo.url}/-/${targetKind === "pr" ? "merge_requests" : "issues"}/${String(iid)}#note_${commentId}`,
          labels: labels(raw.labels ?? parent.labels),
          confidential,
          ...(privateNote ? { routingRefusal: "private_note_unsupported" } : {}),
          command:
            actor.actorId !== "" && actor.actorId === id(attrs.author_id)
              ? parseForgeCommand(body, context.projectSlugs)
              : null,
          source: "note",
          commentId,
          updatedAt: revision,
        },
      }),
    ];
  }
  if (
    kind === "issue" ||
    kind === "merge_request" ||
    ["Issue Hook", "Confidential Issue Hook", "Merge Request Hook"].includes(event)
  ) {
    const isPr = kind === "merge_request" || event === "Merge Request Hook";
    const approval = isPr && ["approval", "approved", "unapproval", "unapproved"].includes(action);
    const reviewerState =
      isPr && action === "update" ? submittedReviewerState(raw, actor.actorId) : null;
    // Dedicated approval hooks own approval transitions; their reviewer-update companions are context only.
    if (reviewerState === "approved" || reviewerState === "unapproved") return [];
    const reviewState = approval
      ? action === "approval" || action === "approved"
        ? "approved"
        : "unapproved"
      : reviewerState === "reviewed"
        ? "commented"
        : reviewerState === "requested_changes"
          ? "changes_requested"
          : null;
    if (approval && attrs.system === true) return [];
    const iid = number(attrs.iid);
    // MR updated_at can remain unchanged across repeated approval actions (throttled touches).
    const revision = reviewState
      ? (timestamp(attrs.actioned_at) ??
        (context.deliveryId ? `delivery:${context.deliveryId}` : null))
      : timestamp(attrs.updated_at ?? attrs.created_at);
    if (!iid || !revision) return [];
    const body = text(attrs.description);
    const labelChanges = object(object(raw.changes).labels);
    const previousLabels = labels(labelChanges.previous),
      currentLabels = labels(labelChanges.current);
    const addedLabels = currentLabels.filter((label) => !previousLabels.includes(label));
    const addedLabel = addedLabels.includes("unc") ? "unc" : addedLabels[0];
    // An issue opened already labeled carries no label diff; its `unc` label still addresses unc.
    const openedWithUnc =
      !isPr &&
      action === "open" &&
      !("labels" in object(raw.changes)) &&
      labels(raw.labels ?? attrs.labels).includes("unc");
    const common = {
      repository: repo,
      action: !isPr && addedLabel ? "labeled" : action,
      target: { kind: isPr ? ("pr" as const) : ("issue" as const), number: iid },
      title: text(attrs.title),
      body,
      url: text(attrs.url) || `${repo.url}/-/${isPr ? "merge_requests" : "issues"}/${String(iid)}`,
      labels: labels(raw.labels ?? attrs.labels),
      confidential: attrs.confidential === true || event === "Confidential Issue Hook",
      command:
        actor.actorId !== "" && actor.actorId === id(attrs.author_id)
          ? parseForgeCommand(body, context.projectSlugs)
          : null,
    };
    let payload: ForgePayload = { ...common, kind: "issue" };
    if (isPr) {
      const headSha = sha(object(attrs.last_commit).id);
      if (!headSha || !text(attrs.source_branch) || !text(attrs.target_branch)) return [];
      const source = object(attrs.source);
      const sourceId = id(attrs.source_project_id) || id(source.id);
      const sourceUrl = text(source.web_url),
        sourcePath = text(source.path_with_namespace);
      const headRepository: ForgeRepository | null =
        sourceId === repo.id
          ? repo
          : sourceId && sourceUrl && sourcePath
            ? { host: repo.host, id: sourceId, fullPath: sourcePath, url: sourceUrl }
            : null;
      payload = {
        ...common,
        kind: "pr",
        oldrev: sha(attrs.oldrev),
        headSha,
        headBranch: text(attrs.source_branch),
        baseBranch: text(attrs.target_branch),
        headRepository,
      };
    }
    if (reviewState && payload.kind === "pr") {
      return [
        occurrence(context, {
          ...actor,
          type: "review.submitted",
          objectId: `pr-review:${String(iid)}:${actor.actorId}`,
          revision,
          discriminator: reviewState,
          bodyAuthored: false,
          payload: { ...payload, action: "submitted", reviewState, body: "", command: null },
        }),
      ];
    }
    return [
      occurrence(context, {
        ...actor,
        type: isPr ? "pr.updated" : "issue.updated",
        bodyAuthored: actor.actorId !== "" && actor.actorId === id(attrs.author_id),
        objectId: `${isPr ? "pr" : "issue"}:${String(iid)}`,
        revision,
        discriminator: JSON.stringify(object(raw.changes).labels ?? null),
        ...(addedLabel ? { label: addedLabel } : openedWithUnc ? { label: "unc" } : {}),
        payload,
      }),
    ];
  }
  if (
    kind === "push" ||
    kind === "tag_push" ||
    event === "Push Hook" ||
    event === "Tag Push Hook"
  ) {
    const ref = text(raw.ref),
      headSha = sha(raw.checkout_sha);
    if (!headSha || /^0+$/.test(text(raw.after))) return [];
    if (ref.startsWith("refs/tags/"))
      return machineOccurrences(context, {
        ...actor,
        type: "tag",
        objectId: ref,
        revision: headSha,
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
          providerTime: timestamp(raw.event_created_at),
        },
      });
    if (!ref.startsWith("refs/heads/")) return [];
    const beforeSha = sha(raw.before);
    return [
      occurrence(context, {
        ...actor,
        type: "push",
        machine: true,
        objectId: ref,
        revision: headSha,
        // Origin and pusher identify one move; hook copies share both.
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
  if (kind === "release" || event === "Release Hook") {
    const tag = text(raw.tag),
      commit = object(raw.commit);
    if (!tag) return [];
    const publishedAt = timestamp(raw.released_at);
    return machineOccurrences(context, {
      ...actor,
      type: "release",
      objectId: `release:${tag}`,
      revision: publishedAt ?? "unverified",
      payload: {
        repository: repo,
        action: text(raw.action) || "released",
        kind: "release",
        headSha: sha(commit.id),
        branch: null,
        tag,
        title: text(raw.name),
        body: text(raw.description),
        url: text(raw.url) || null,
        publishedAt,
        providerTime: null,
      },
    });
  }
  if (kind === "deployment" || event === "Deployment Hook") {
    const deploymentId = id(raw.deployment_id);
    if (!deploymentId) return [];
    const state = text(raw.status);
    return machineOccurrences(context, {
      ...actor,
      type: "deployment",
      objectId: `deployment:${deploymentId}`,
      revision: timestamp(raw.status_changed_at) ?? state,
      payload: {
        repository: repo,
        action: state || action,
        kind: "deployment",
        deploymentId,
        headSha: sha(raw.commit_sha),
        branch: text(raw.ref) || null,
        environment: text(raw.environment),
        state,
        url: text(raw.deployable_url) || null,
      },
    });
  }
  if (
    kind === "pipeline" ||
    kind === "build" ||
    ["Pipeline Hook", "Job Hook", "Build Hook"].includes(event)
  ) {
    const pipeline = kind === "pipeline" || event === "Pipeline Hook";
    const runId = pipeline ? id(attrs.id) : id(raw.pipeline_id);
    const jobId = pipeline ? null : id(raw.build_id) || null;
    const state = pipeline ? text(attrs.status) : text(raw.build_status);
    return machineOccurrences(context, {
      ...actor,
      type: "ci",
      objectId: `${pipeline ? "pipeline" : "job"}:${pipeline ? runId : (jobId ?? "")}`,
      revision:
        timestamp(
          pipeline
            ? (attrs.finished_at ?? attrs.updated_at ?? attrs.created_at)
            : (raw.build_finished_at ?? raw.build_started_at ?? raw.build_created_at),
        ) ?? state,
      discriminator: state,
      payload: {
        repository: repo,
        action: pipeline ? "pipeline" : "job",
        kind: "ci",
        headSha: sha(
          pipeline
            ? text(attrs.source_sha) || attrs.sha
            : text(raw.source_sha) || (object(raw.commit).sha ?? raw.sha),
        ),
        branch: text(pipeline ? attrs.ref : raw.ref) || null,
        runId: runId || null,
        jobId,
        state,
        name: pipeline ? "pipeline" : text(raw.build_name),
        url: text(attrs.url) || null,
      },
    });
  }
  return [];
}

export function normalizeGitlab(
  event: string,
  raw: JsonObject,
  context: ForgeNormalizationContext,
): NormalizedOccurrence[] {
  if (context.authority.provider !== "gitlab") return [];
  const facts = normalizeForgeCoreFact(event, raw, context);
  const fresh = normalizeGitlabFresh(event, raw, context);
  return [
    ...facts,
    ...fresh.filter(
      (item) => item.envelope.type !== "gitlab.ci.state" && item.envelope.type !== "gitlab.ci",
    ),
  ];
}
