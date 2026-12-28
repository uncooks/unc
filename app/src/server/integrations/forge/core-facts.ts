import type { JsonObject, JsonValue } from "@/lib/json-value";
import { normalizeProjectWebhook } from "@/server/git/project-webhook-dispatch";
import { canonicalJson } from "@/server/task-state/effective-launch";
import { createHash } from "node:crypto";
import { forgeCoreStatePayloadSchema, forgeStateFactSubjectKey } from "./contracts";
import {
  forgePushEvidence,
  id,
  object,
  forgeOccurrenceContent,
  withForgeOccurrenceAuthority,
  sha,
  text,
  timestamp,
  type ForgeNormalizationContext,
  type ForgeObservationContext,
} from "./normalize";

/** Authoritative cores do not depend on a routable fresh conversational projection. */
function normalizeForgeCoreObservation(
  event: string,
  raw: JsonObject,
  context: ForgeObservationContext,
  terminalPipelineId?: string,
) {
  const { provider, repository } = context.authority;
  const repositoryId =
    provider === "github"
      ? id(object(raw.repository).id)
      : id(object(raw.project).id) || id(raw.project_id);
  if (repositoryId !== repository.id) return [];
  const ci =
    provider === "github"
      ? ["check_run", "check_suite", "workflow_run", "workflow_job", "status"].includes(event)
      : ["Pipeline Hook", "Job Hook", "Build Hook"].includes(event);
  const push =
    (provider === "github" ? event === "push" : event === "Push Hook") &&
    text(raw.ref).startsWith("refs/heads/");
  const pr =
    provider === "github"
      ? ["pull_request", "pull_request_review", "pull_request_review_comment"].includes(event)
      : event === "Merge Request Hook";
  if (!ci && !push && !pr) return [];
  const normalized = normalizeProjectWebhook({
    provider,
    event: event === "Build Hook" ? "Job Hook" : event,
    payload: raw,
  });
  const attrs = object(raw.object_attributes);
  const check = object(raw.check_run),
    suite = object(raw.check_suite);
  const run = object(raw.workflow_run),
    job = object(raw.workflow_job);
  const pipelineSha =
      sha(attrs.sha) ?? sha(raw.sha) ?? sha(object(raw.commit).id) ?? sha(raw.commit_id),
    sourceSha = sha(attrs.source_sha) ?? sha(raw.source_sha);
  const headSha =
    provider === "gitlab"
      ? (sourceSha ?? pipelineSha)
      : (sha(check.head_sha) ??
        sha(object(check.check_suite).head_sha) ??
        sha(suite.head_sha) ??
        sha(run.head_sha) ??
        sha(job.head_sha) ??
        sha(raw.sha));
  const branch =
    provider === "github"
      ? text(job.head_branch) ||
        text(run.head_branch) ||
        text(suite.head_branch) ||
        text(object(check.check_suite).head_branch)
      : event === "Pipeline Hook"
        ? text(attrs.ref)
        : ["Job Hook", "Build Hook"].includes(event)
          ? text(raw.ref)
          : "";
  const bundle = boundCoreBundle({
    eventKey: normalized.eventKey,
    cores: normalized.cores,
  });
  const parsed = forgeCoreStatePayloadSchema.safeParse({
    kind: "state",
    repository,
    event,
    revision: JSON.stringify([
      text(raw.ref).slice(0, 1024),
      text(raw.after).slice(0, 128),
      text(raw.before).slice(0, 128),
      raw.deleted === true,
      text(object(raw.pull_request).mergeable_state).slice(0, 128),
      object(raw.pull_request).mergeable === true,
      text(attrs.merge_status).slice(0, 128),
      text(attrs.detailed_merge_status).slice(0, 128),
      text(object(raw.pull_request).updated_at).slice(0, 128),
      text(object(object(raw.pull_request).head).sha).slice(0, 128),
      text(attrs.updated_at).slice(0, 128),
      text(object(attrs.last_commit).id).slice(0, 128),
      ...[check, suite, run, job, attrs].flatMap((value) => [
        id(value.id),
        text(value.status).slice(0, 128),
        text(value.conclusion).slice(0, 128),
      ]),
      id(raw.id),
      id(raw.build_id),
      text(raw.context).slice(0, 512),
      text(raw.state).slice(0, 128),
      ...[check, suite, run, job].map((value) =>
        typeof value.run_attempt === "number" ? value.run_attempt : 1,
      ),
      ...(ci ? ciRevisionEvidence(event, raw) : []),
      // Another pusher's or a later GitHub push of the same transition must refresh PR state again.
      ...(push ? [forgePushEvidence(raw, context)] : []),
    ]),
    action: (
      text(raw.action) ||
      text(attrs.action) ||
      text(attrs.status) ||
      text(raw.build_status) ||
      event
    ).slice(0, 128),
    ...bundle,
    ...(ci
      ? {
          ci: {
            host: repository.host,
            repoId: repository.id,
            // Only a finished pipeline/run is terminal: job-level completions
            // inside a running pipeline merge ordinary demand.
            terminal:
              provider === "github"
                ? (event === "check_suite" && suite.status === "completed") ||
                  (event === "workflow_run" && run.status === "completed")
                : event === "Pipeline Hook" &&
                  ["success", "failed", "canceled", "skipped"].includes(text(attrs.status)),
            ...(branch && branch.length <= 1024 ? { branch } : {}),
            ...(headSha ? { headSha } : {}),
            ...(provider === "gitlab"
              ? {
                  ...(terminalPipelineId ? { terminalPipelineId } : {}),
                  ...(pipelineSha ? { pipelineSha } : {}),
                  ...(sourceSha ? { sourceSha } : {}),
                  ...(typeof object(raw.merge_request).iid === "number"
                    ? { mergeRequestIid: object(raw.merge_request).iid }
                    : {}),
                }
              : {}),
          },
        }
      : {}),
  });
  if (!parsed.success) return [];
  const payload = parsed.data;
  const digest = createHash("sha256")
    .update(JSON.stringify(canonicalJson(payload)))
    .digest("hex");
  const fact = forgeOccurrenceContent(context, {
    payload,
    type: `${ci ? "ci" : push ? "push" : "pr"}.state`,
    objectId: `core:${event}`,
    revision: digest,
    discriminator: JSON.stringify([payload.eventKey, digest]),
    actorId: "",
    machine: true,
    stateFact: true,
  });
  return [
    {
      ...fact,
      ...(payload.eventKey
        ? { subjectKey: forgeStateFactSubjectKey(payload.repository, payload.eventKey) }
        : {}),
    },
  ];
}

/** Legacy authority wrapping is separate from signed machine facts. */
export function normalizeForgeCoreFact(
  event: string,
  raw: JsonObject,
  context: ForgeNormalizationContext,
) {
  // Credentialless reservations keep the signed pipeline ID outside the hashed payload.
  const pipelineId = event === "Pipeline Hook" ? id(object(raw.object_attributes).id) : undefined;
  return normalizeForgeCoreObservation(event, raw, context, pipelineId).map((fact) =>
    withForgeOccurrenceAuthority(fact, context.authority),
  );
}

/** Signed routing evidence stays outside the hashed occurrence for replay compatibility.
 * A pipeline may run in a fork: its project does not identify the MR's target. */
export function gitlabCiRequest(event: string, raw: JsonObject) {
  if (!["Pipeline Hook", "Job Hook", "Build Hook"].includes(event)) return undefined;
  const pipeline =
    event === "Pipeline Hook" && object(raw.object_attributes).source === "merge_request_event";
  if (raw.merge_request == null && !pipeline) return undefined;
  const mr = object(raw.merge_request);
  return { requestId: id(mr.id), targetProjectId: id(mr.target_project_id), pipeline };
}

/**
 * What only the hook tells about its pipeline. GitLab puts a tag's name in `ref`
 * like a branch, and its pipeline list leaves out child pipelines alone.
 */
export function gitlabPipelineKind(event: string, raw: JsonObject): "tag" | "child" | undefined {
  if (!["Pipeline Hook", "Job Hook", "Build Hook"].includes(event)) return undefined;
  const { tag, source } = event === "Pipeline Hook" ? object(raw.object_attributes) : raw;
  if (tag === true) return "tag";
  return source === "parent_pipeline" ? "child" : undefined;
}

/** Source verification owns repository identity; staged facts carry no automation credential. */
export function normalizeCredentiallessForgeFacts(
  event: string,
  raw: JsonObject,
  context: ForgeObservationContext,
) {
  const { provider, repository } = context.authority;
  const facts = normalizeForgeCoreObservation(event, raw, context);
  const github = provider === "github";
  const rawRepositoryId = github
    ? id(object(raw.repository).id)
    : id(object(raw.project).id) || id(raw.project_id);
  const ref = text(raw.ref);
  if (
    rawRepositoryId !== repository.id ||
    !ref.startsWith("refs/tags/") ||
    ref.length <= 10 ||
    (github
      ? event !== "push" || raw.deleted === true
      : !["Push Hook", "Tag Push Hook"].includes(event) || /^0+$/.test(text(raw.after)))
  )
    return facts;
  const headSha = sha(github ? raw.after : raw.checkout_sha);
  if (!headSha) return facts;
  const tag = ref.slice(10);
  return [
    ...facts,
    forgeOccurrenceContent(context, {
      type: "tag.state",
      objectId: `${ref}:state`,
      revision: headSha,
      actorId: "",
      machine: true,
      stateFact: true,
      payload: {
        repository,
        action: "pushed",
        kind: "tag",
        headSha,
        branch: null,
        tag,
        title: tag,
        body: "",
        url: null,
        publishedAt: null,
        providerTime: timestamp(github ? object(raw.repository).pushed_at : raw.event_created_at),
      },
    }),
  ];
}

/** Provider-authored execution revisions remain stable across delivery copies. */
function ciRevisionEvidence(event: string, raw: JsonObject): JsonValue[] {
  const evidence: JsonObject = {};
  const collect = (prefix: string, value: JsonObject, fields: string[]) => {
    for (const field of fields) {
      const entry = value[field];
      if (typeof entry === "string") evidence[`${prefix}.${field}`] = entry.slice(0, 128);
      else if (typeof entry === "number" && Number.isSafeInteger(entry))
        evidence[`${prefix}.${field}`] = entry;
      else if (typeof entry === "boolean") evidence[`${prefix}.${field}`] = entry;
    }
  };
  if (["check_run", "check_suite", "workflow_run", "workflow_job"].includes(event)) {
    const execution = object(raw[event]);
    collect(event, execution, ["updated_at", "started_at", "completed_at"]);
    const suite = event === "check_suite" ? execution : object(execution.check_suite);
    collect("suite", suite, ["updated_at", "latest_check_runs_count", "rerequestable"]);
  } else if (event === "Pipeline Hook")
    collect("pipeline", object(raw.object_attributes), ["started_at", "finished_at"]);
  else if (["Job Hook", "Build Hook"].includes(event))
    collect("build", raw, [
      "retries_count",
      "build_created_at",
      "build_started_at",
      "build_finished_at",
    ]);
  return Object.keys(evidence).length ? [evidence] : [];
}

/** Bound strings before identity hashing; schema bounds refuse oversized collections rather than lose gates. */
function boundCoreBundle(value: object): JsonObject {
  const visit = (entry: JsonValue, key = ""): JsonValue => {
    if (typeof entry === "string") {
      const limit =
        key === "eventKey"
          ? 200000
          : key === "outputSummary"
            ? 16384
            : key === "branch" || key === "branchRef"
              ? 1024
              : key === "key"
                ? 2048
                : 512;
      return entry.slice(0, limit);
    }
    if (Array.isArray(entry)) {
      const bounded = entry.map((item) => visit(item, key));
      return ["running", "succeeded", "failed", "cleared", "failedJobs", "jobs"].includes(key)
        ? bounded.sort((a, b) =>
            JSON.stringify(canonicalJson(a)).localeCompare(JSON.stringify(canonicalJson(b))),
          )
        : bounded;
    }
    if (entry && typeof entry === "object")
      return Object.fromEntries(
        Object.entries(entry).map(([name, item]) => [name.slice(0, 512), visit(item, name)]),
      );
    return entry;
  };
  return visit(JSON.parse(JSON.stringify(value)) as JsonValue) as JsonObject;
}
