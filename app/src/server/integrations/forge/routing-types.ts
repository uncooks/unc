import { RoutingRefusal } from "../routing/settlement";
import { isAddressed } from "../routing/address";
import { forgeEventFields } from "./normalize";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import type { Tx } from "@/server/task-state/tx";
import { forgeRoutingEvidenceSchema } from "./remote-ingress-contracts";
import { frozenForgeReadAuthority } from "./remote-routing";
import { forgeHeadOwnerLookup, forgeRemoteOwnerRepository } from "./remote-head-owner";
import type { ChannelSpec, PayloadSchema } from "@/server/db/json-types";
import { accountIntegrations } from "@/server/db/schema";
import { githubAppEventAvailability } from "@/server/git/github-app/capabilities";
import { codeOwnershipFollowUpOwner, resolveCodeOwnership } from "../routing/code-ownership";
import { attachTaskPullRequest } from "../routing/pr-attachment";
import type { EventTypeSpec, InboxOccurrence } from "../routing/registry";
import {
  forgeAuthorityKind,
  forgeConnectionKey,
  forgePayloadSchema,
  forgeCoreStatePayloadSchema,
  parseForgeConnectionKey,
  type ForgePayload,
  type ForgeProvider,
  type ForgeRemoteAuthority,
  type ForgePushOwnerProof,
} from "./contracts";
import {
  inboxForgeRoutingAuthority,
  prepareForgeWriteWitness,
  verifyForgeWriteWitness,
  forgePermissionWitnessSchema,
} from "./sender";
import type { ForgeRoutingClientFactory } from "./client";

export const FORGE_OWNER_RESOLVER = "task_code";
export const forgeCommandCatalogSchema: PayloadSchema = {
  type: "object",
  properties: {
    intent: { type: "string", description: "implement (implement/do/fix) or converse" },
    recipients: {
      type: "array",
      items: { type: "string" },
      description: "Who the @mention addresses",
    },
    projectSlug: { type: "string", description: "Project named in the command" },
  },
  required: ["intent", "recipients"],
};
export const forgeCatalogPayloadSchema: PayloadSchema = {
  type: "object",
  properties: {
    kind: { type: "string", description: "issue, pr, comment, push, ci, …" },
    action: { type: "string", description: "Provider action, e.g. opened, labeled" },
    repository: {
      type: "object",
      properties: {
        host: { type: "string", description: "Repository host" },
        id: { type: "string", description: "Repository id" },
        fullPath: { type: "string", description: "Repository path" },
        url: { type: "string", description: "Repository link" },
      },
    },
    target: {
      type: "object",
      properties: {
        kind: { type: "string", description: "issue or pr the event is about" },
        number: { type: "number", description: "Issue or PR number" },
      },
    },
    title: { type: "string", description: "Issue or PR title" },
    body: { type: "string", description: "Issue, PR or comment text" },
    url: { type: "string", description: "Link to the object" },
    labels: {
      type: "array",
      items: { type: "string" },
      description: "All labels on the issue or PR",
    },
    label: { type: "string", description: "Label just added or removed" },
    confidential: { type: "boolean", description: "Issue is confidential" },
    command: { ...forgeCommandCatalogSchema, description: "Parsed @unc command" },
    headBranch: { type: "string", description: "PR source branch" },
    baseBranch: { type: "string", description: "PR target branch" },
    headSha: { type: "string", description: "Commit the event is about" },
    branch: { type: "string", description: "Branch pushed, built or deployed" },
    environment: { type: "string", description: "Deployment environment" },
    state: { type: "string", description: "Deployment or pipeline state" },
    outcome: { type: "string", description: "CI result: passed, failed or cancelled" },
    failureSummary: { type: "string", description: "Why CI failed" },
    uploadRefs: { type: "string", description: "Uploaded CI log references" },
    failedJobs: {
      type: "array",
      description: "Failed CI jobs",
      items: {
        type: "object",
        properties: {
          checkName: { type: "string", description: "Failed job check" },
          jobId: { type: "string", description: "Failed job id" },
          name: { type: "string", description: "Failed job name" },
        },
      },
    },
    reviewState: { type: "string", description: "approved, changes_requested or commented" },
    tag: { type: "string", description: "Tag name" },
  },
};
const filterSchema = z.strictObject({
  subject: z
    .strictObject({
      repo: z.string().optional(),
      repoId: z.string().optional(),
      repoPath: z.string().optional(),
      action: z.string().optional(),
      label: z.string().optional(),
      labels: z.array(z.string()).optional(),
      confidential: z.boolean().optional(),
      headBranch: z.string().optional(),
      baseBranch: z.string().optional(),
      branch: z.string().optional(),
      environment: z.string().optional(),
      state: z.string().optional(),
      outcome: z.enum(["passed", "failed", "cancelled"]).optional(),
      targetKind: z.enum(["issue", "pr"]).optional(),
    })
    .optional(),
});

export function deriveForgeTriggerChannel(inbox: InboxOccurrence): ChannelSpec | null {
  const payload = forgePayloadSchema.safeParse(inbox.payload),
    authority = inboxForgeRoutingAuthority(inbox);
  if (!payload.success || !authority || inbox.envelope.ignoredReason) return null;
  const value = payload.data;
  const target =
    "target" in value
      ? value.target
      : value.kind === "push" && value.discoveredPullRequest
        ? { kind: "pr" as const, number: value.discoveredPullRequest.number }
        : null;
  if (!target) return null;
  return {
    provider: authority.provider,
    kind: target.kind === "pr" ? "pr_comment" : "issue_comment",
    result: true,
    triggerOrigin: true,
    destination: {
      connectionKey: forgeConnectionKey(authority.provider, authority.config),
      host: authority.repository.host,
      repoId: authority.repository.id,
      repoPath: authority.repository.fullPath,
      targetKind: target.kind,
      number: target.number,
      confidential: "confidential" in value && value.confidential,
      authority,
    },
  };
}
/** First binding freezes a branch/push-qualified owner, not a live head verdict. */
export async function identifyForgeCodeOwner(
  tx: Tx,
  frozen: ForgeRemoteAuthority,
  payload: ForgePayload,
  eventType: string,
): Promise<{ taskId: string; pushOwner?: ForgePushOwnerProof } | { refused: string } | null> {
  const headLookup = forgeHeadOwnerLookup(frozen, payload, eventType);
  if (headLookup) {
    const owner = await resolveCodeOwnership(tx, {
      ...headLookup,
      awaitLiveHead: true,
      capturePushOwner: true,
    });
    if (owner.kind !== "owner") return codeOwnershipFollowUpOwner(owner);
    if (!owner.pushOwner) return { refused: "stale_head" };
    return { taskId: owner.taskId, pushOwner: owner.pushOwner };
  }
  if (payload.kind !== "pr" && !(payload.kind === "comment" && payload.target.kind === "pr"))
    return null;
  return codeOwnershipFollowUpOwner(
    await resolveCodeOwnership(tx, {
      ...forgeRemoteOwnerRepository(frozen),
      pullRequestNumber: payload.target.number,
    }),
  );
}

export const resolveForgeFollowUpOwner: NonNullable<EventTypeSpec["resolveFollowUpOwner"]> = (
  tx,
  inbox,
  resolver,
) => resolveRetainedForgeOwner(tx, inbox, resolver);

export async function resolveRetainedForgeOwner(
  ...[tx, inbox, resolver, retained]: [
    ...Parameters<NonNullable<EventTypeSpec["resolveFollowUpOwner"]>>,
    retained?: import("@/server/db/schema").ForgeTargetAdoption,
  ]
) {
  if (resolver && resolver !== FORGE_OWNER_RESOLVER)
    return { refused: "unsupported_owner_resolver" };
  const payload = forgePayloadSchema.safeParse(inbox.payload),
    frozen = inboxForgeRoutingAuthority(inbox);
  if (!payload.success || !frozen) return { refused: "invalid_forge_payload" };
  const value = payload.data;
  if ("routingRefusal" in value && value.routingRefusal) return { refused: value.routingRefusal };
  if (value.kind === "issue" || (value.kind === "comment" && value.target.kind !== "pr"))
    return null;
  if (value.kind === "push" && !value.discoveredPullRequest) return null;
  const mrReview = inbox.envelope.type === "gitlab.review.submitted" && value.kind === "pr";
  const headSha = !mrReview && "headSha" in value ? value.headSha : null;
  if ((value.kind === "release" || value.kind === "tag") && !headSha)
    return { refused: "tag_commit_unverified" };
  const evidence = forgeRoutingEvidenceSchema.safeParse(inbox.accessTarget.frozen).data;
  if ("mode" in frozen && !evidence) return { refused: "destination_access_revoked" };
  if (evidence?.routing.ownerRefusal) return { refused: evidence.routing.ownerRefusal };
  if (evidence?.routing.tagProof)
    return (await import("./tag-delivery")).retainedTagOwner(tx, evidence, headSha);
  const liveHead =
    value.kind === "pr" || value.kind === "push" ? value.livePullRequestHead : undefined;
  const expectedPushOwner = evidence ? liveHead?.owner : undefined;
  const expectedOwner = expectedPushOwner ?? evidence?.routing.owner;
  if (evidence && !expectedOwner) return null;
  if (evidence?.routing.owner?.headPending && !mrReview && !expectedPushOwner)
    return { refused: "stale_head" };
  const owner = codeOwnershipFollowUpOwner(
    await resolveCodeOwnership(
      tx,
      {
        ...("mode" in frozen ? { remoteMode: true as const } : {}),
        accountId: inbox.accountId,
        provider: frozen.provider,
        host: frozen.repository.host,
        repoId: frozen.repository.id,
        repoUrl: frozen.repository.url,
        ...(!mrReview && (value.kind === "pr" || value.kind === "push")
          ? {
              livePullRequestHead: value.livePullRequestHead,
              expectedPushOwner,
              requireConfirmedPush: value.kind === "push" || "mode" in frozen,
            }
          : {}),
        ...(headSha ? { headSha } : {}),
        ...(value.kind === "tag" || value.kind === "release" ? { tagName: value.tag } : {}),
        ...(value.kind === "pr"
          ? {
              ...(mrReview ? {} : { branch: value.headBranch }),
              pullRequestNumber: value.target.number,
            }
          : {}),
        ...(value.kind === "comment" ? { pullRequestNumber: value.target.number } : {}),
        ...(value.kind === "push" && value.discoveredPullRequest
          ? {
              branch: value.branch ?? undefined,
              pullRequestNumber: value.discoveredPullRequest.number,
            }
          : {}),
        ...(value.kind === "ci"
          ? { runId: value.runId ?? undefined, jobId: value.jobId ?? undefined }
          : {}),
      },
      retained,
    ),
  );
  if (expectedOwner && (!owner || ("taskId" in owner && owner.taskId !== expectedOwner.taskId)))
    return { refused: "owner_changed" };
  return owner;
}
function prepareCodeTarget(
  clientFactory: ForgeRoutingClientFactory,
): NonNullable<EventTypeSpec["prepareCodeTarget"]> {
  return {
    async prepare(db, { inbox, effectiveUserId }) {
      const parsed = forgePayloadSchema.safeParse(inbox.payload),
        frozen = inboxForgeRoutingAuthority(inbox);
      if (!parsed.success || parsed.data.kind !== "pr" || !frozen)
        return { refused: "unsupported_work_on" };
      const payload = parsed.data;
      if (
        !payload.headRepository ||
        payload.headRepository.id !== frozen.repository.id ||
        payload.headRepository.host !== frozen.repository.host ||
        payload.routingRefusal
      )
        return { refused: payload.routingRefusal ?? "fork_head_not_writable" };
      const witness = await prepareForgeWriteWitness(
        db,
        frozen,
        inbox.actor.providerUserId,
        typeof inbox.envelope.subject.actorLogin === "string"
          ? inbox.envelope.subject.actorLogin
          : "",
        clientFactory,
      );
      if (!witness.canWrite || witness.link?.userId !== effectiveUserId)
        return { refused: "context_only" };
      const evidence = forgeRoutingEvidenceSchema.safeParse(inbox.accessTarget.frozen).data;
      const readAuthority = evidence
        ? await db.transaction((tx) => frozenForgeReadAuthority(tx, evidence))
        : frozen;
      const client = await clientFactory(db, readAuthority);
      const current = await client.getPullRequestTarget({ number: payload.target.number });
      if (
        current.headSha !== payload.headSha ||
        current.headBranch !== payload.headBranch ||
        ("mode" in frozen &&
          (current.number !== payload.target.number ||
            current.targetBranch !== payload.baseBranch)) ||
        !current.headRepository ||
        current.headRepository.id !== frozen.repository.id
      )
        return { refused: "stale_head" };
      return {
        repository: {
          forgeRepoId: frozen.repository.id,
          provider: frozen.provider,
          repoUrl: frozen.repository.url,
        },
        branch: payload.headBranch,
        headSha: payload.headSha,
        baseBranch: payload.baseBranch,
        witness,
      };
    },
    async revalidate(tx, { inbox, effectiveUserId, prepared }) {
      const payload = forgePayloadSchema.safeParse(inbox.payload),
        frozen = inboxForgeRoutingAuthority(inbox),
        witness = forgePermissionWitnessSchema.safeParse(prepared.witness);
      if (
        !payload.success ||
        payload.data.kind !== "pr" ||
        !frozen ||
        !witness.success ||
        prepared.headSha !== payload.data.headSha ||
        prepared.branch !== payload.data.headBranch ||
        prepared.baseBranch !== payload.data.baseBranch ||
        !isDeepStrictEqual(prepared.repository, {
          forgeRepoId: frozen.repository.id,
          provider: frozen.provider,
          repoUrl: frozen.repository.url,
        }) ||
        !(await verifyForgeWriteWitness(
          tx,
          witness.data,
          frozen,
          inbox.actor.providerUserId,
          undefined,
          effectiveUserId,
        ))
      )
        return { refused: "stale_head" };
      return { ok: true };
    },
  };
}
/** Public canonical examples make the fields consumed by subject filters editable. */
function forgePreviewSample(
  provider: ForgeProvider,
  name: string,
  repository?: { url: string; id: string | null },
): NonNullable<ReturnType<NonNullable<EventTypeSpec["testMatchSample"]>>> {
  const url =
    repository?.url ?? `https://${provider === "github" ? "github.com" : "gitlab.com"}/acme/api`;
  const parsedUrl = new URL(url);
  const repo = {
    host: parsedUrl.host,
    id: repository?.id ?? "7",
    fullPath: parsedUrl.pathname.replace(/^\//, "").replace(/\.git$/, ""),
    url,
  };
  const kind = name.startsWith("issue")
    ? "issue"
    : name.startsWith("pr") || (provider === "gitlab" && name === "review.submitted")
      ? "pr"
      : name.startsWith("comment") || name.startsWith("review")
        ? "comment"
        : name.split(".")[0];
  const headSha = "a".repeat(40);
  if (["pr.state", "push.state", "ci.state"].includes(name))
    return {
      payload: {
        kind: "state",
        repository: repo,
        action: "completed",
        event: "sample",
        revision: "sample",
        eventKey: null,
        cores: [],
        ...(name === "ci.state" ? { ci: { host: repo.host, repoId: repo.id, headSha } } : {}),
      },
    };
  if (kind === "issue" || kind === "pr" || kind === "comment") {
    const common = {
      repository: repo,
      kind,
      action: kind === "issue" ? "labeled" : "created",
      target: { kind: kind === "pr" ? "pr" : "issue", number: 13 },
      title: "Sample issue",
      body: "Fix this issue",
      url: `${url}/issues/13`,
      labels: ["unc"],
      confidential: false,
      command: null,
    };
    return {
      payload: {
        ...common,
        ...(kind === "issue" ? { label: "unc" } : {}),
        ...(kind === "pr"
          ? {
              headBranch: "feature/test",
              baseBranch: "main",
              headSha,
              headRepository: repo,
              ...(name === "review.submitted"
                ? { action: "submitted", reviewState: "approved", body: "" }
                : {}),
            }
          : {}),
        ...(kind === "comment"
          ? {
              commentId: "19",
              source: provider === "github" ? "issue_comment" : "note",
              updatedAt: "2026-10-20T10:00:00.000Z",
            }
          : {}),
      },
    };
  }
  const common = {
    repository: repo,
    kind: kind ?? "ci",
    action: "completed",
    headSha,
    branch: "feature/test",
  };
  return {
    payload: {
      ...common,
      ...(kind === "ci"
        ? {
            runId: null,
            jobId: null,
            state: "failed",
            outcome: "failed",
            name: "CI",
            url: null,
            failedJobs: [],
            failureSummary: "CI failed: test",
            uploadRefs: "",
          }
        : {}),
      ...(kind === "deployment"
        ? { deploymentId: "12", environment: "production", state: "success", url: null }
        : {}),
      ...(kind === "release" || kind === "tag"
        ? {
            tag: "v1.0",
            title: "Release",
            body: "Release notes",
            url: null,
            publishedAt: null,
            providerTime: null,
          }
        : {}),
      ...(kind === "push" ? { discoveredPullRequest: null } : {}),
    },
  };
}

export function createForgeEventTypes(
  provider: ForgeProvider,
  clientFactory: ForgeRoutingClientFactory,
): Record<string, EventTypeSpec> {
  const machineTypes = ["push", "ci", "deployment", "release", "tag"];
  const labels = {
    "issue.updated": "Issue updated",
    "pr.updated": provider === "github" ? "Pull request updated" : "Merge request updated",
    "comment.created": "Comment created",
    "review.submitted": "Review submitted",
    "comment.edited": "Comment edited",
    "comment.deleted": "Comment deleted",
    push: "Push",
    ci: "CI run",
    deployment: "Deployment",
    release: "Release",
    tag: "Tag",
    "pr.state": provider === "github" ? "Pull request state" : "Merge request state",
    "push.state": "Push state",
    "ci.state": "CI run status",
    "deployment.state": "Deployment status",
    "release.state": "Release status",
    "tag.state": "Tag status",
  };
  return Object.fromEntries(
    Object.entries(labels).map(([name, label]) => {
      const type = `${provider}.${name}`;
      const machine =
        name.endsWith(".state") ||
        machineTypes.some((prefix) => name === prefix || name === `${prefix}.state`);
      const eventName = name.startsWith("issue")
        ? "issues"
        : name.startsWith("pr") || (provider === "gitlab" && name === "review.submitted")
          ? "pull_request"
          : name.startsWith("review")
            ? "pull_request_review"
            : name.startsWith("comment")
              ? "issue_comment"
              : (name.split(".")[0] ?? name);
      const payloadSchema = structuredClone(forgeCatalogPayloadSchema);
      if (machine && payloadSchema.properties) delete payloadSchema.properties.command;
      const spec: EventTypeSpec = {
        type,
        label,
        description:
          name === "ci"
            ? "Settled CI for a verified repository SHA. The branch comes from authenticated provider runs; differing branches on one SHA yield null, so branch filters do not match."
            : undefined,
        machineAuthenticated: machine,
        eventClass: name.endsWith(".state")
          ? "provider_state_fact"
          : name === "comment.edited" || name === "comment.deleted"
            ? "input_mutation"
            : "fresh",
        authorityKind: forgeAuthorityKind(provider),
        loopTrigger:
          !name.endsWith(".state") && !["comment.edited", "comment.deleted"].includes(name),
        filterSchema,
        catalogPayloadSchema: payloadSchema,
        payloadSchema: () => payloadSchema,
        carriesCommand: !machine,
        ...(!machine ? { commandSchema: forgeCommandCatalogSchema } : {}),
        ...(name === "ci" ? { contentPaths: ["payload.failureSummary"] } : {}),
        ...(!machine
          ? { subjectFields: { actorLogin: { type: "string", description: "Sender's login" } } }
          : {}),
        normalizeSample(sample) {
          if (["pr.state", "push.state", "ci.state"].includes(name)) {
            const payload = forgeCoreStatePayloadSchema.parse(sample);
            return forgeEventFields(payload, { machine, eventType: type });
          }
          const payload = forgePayloadSchema.parse(sample);
          const expectedKind = name.startsWith("issue")
            ? "issue"
            : name.startsWith("pr") || (provider === "gitlab" && name === "review.submitted")
              ? "pr"
              : name.startsWith("comment") || name.startsWith("review")
                ? "comment"
                : name.split(".")[0];
          if (payload.kind !== expectedKind)
            throw new Error("Sample kind does not match event type");
          return forgeEventFields(payload, { machine, eventType: type });
        },
        testMatchSample: ({ repository }) => forgePreviewSample(provider, name, repository),
        previewLimitations:
          "Use the canonical event payload, not a raw webhook. Subject, text and command are derived locally. For label changes, include label (the changed label); labels is the complete list. Preview cannot verify sender provenance or repository permissions, discover pull requests, resolve tags, or prepare a writable head. No provider requests are made.",
        followUpPayloadSchema: payloadSchema,
        filterFields: [
          { key: "subject.repo", label: "Repository", kind: "text", routingKey: true },
          ...[
            "action",
            "baseBranch",
            "headBranch",
            "branch",
            "environment",
            "state",
            "outcome",
            "targetKind",
          ].map((key) => ({
            key: `subject.${key}`,
            label:
              key === "branch" && name === "ci"
                ? "branch (differing run branches on one SHA yield null; branch filters do not match)"
                : key,
            kind: "text" as const,
          })),
          { key: "subject.labels", label: "Labels", kind: "tags" },
          {
            key: "subject.confidential",
            label: "Confidential",
            kind: "boolean",
          },
        ],
        keyPrecedence: ["conversation", "channel", "dedupe"],
        compareSubjectRevision: (left, right) => (left < right ? -1 : left > right ? 1 : 0),
        triggerChannelKinds:
          name === "pr.updated" || name === "push" || name === "review.submitted"
            ? [{ provider, kind: "pr_comment" }]
            : name.startsWith("comment")
              ? [
                  { provider, kind: "issue_comment" },
                  { provider, kind: "pr_comment" },
                ]
              : name === "issue.updated"
                ? [{ provider, kind: "issue_comment" }]
                : [],
        ownerResolvers: [
          { key: FORGE_OWNER_RESOLVER, label: "Task owning this commit or pull request" },
        ],
        resolveFollowUpOwner: resolveForgeFollowUpOwner,
        async availability(db, { accountId, connection }) {
          const config = parseForgeConnectionKey(provider, connection.key);
          if (!config)
            return {
              state: "unavailable",
              reasonCode: "invalid_connection",
              message: "Connection unavailable",
              checkedAt: null,
            };
          if (provider !== "github" || config.via === "pat")
            return { state: "available", reasonCode: null, message: null, checkedAt: null };
          const [integration] = await db
            .select({ config: accountIntegrations.config })
            .from(accountIntegrations)
            .where(
              and(
                eq(accountIntegrations.id, config.integrationId),
                eq(accountIntegrations.accountId, accountId),
              ),
            )
            .limit(1);
          const requiredEvents = name.startsWith("ci")
            ? ["check_run", "check_suite", "workflow_run", "workflow_job", "status"]
            : name.startsWith("deployment")
              ? ["deployment", "deployment_status"]
              : name.startsWith("comment")
                ? ["issue_comment", "pull_request_review_comment", "pull_request_review"]
                : [eventName === "tag" ? "push" : eventName];
          const availability = requiredEvents.map((event) =>
            githubAppEventAvailability(integration ?? { config: null }, event),
          );
          return (
            availability.find((item) => item.state === "unavailable") ??
            availability.find((item) => item.state === "unknown") ??
            availability[0] ?? {
              state: "unknown",
              reasonCode: null,
              message: null,
              checkedAt: null,
            }
          );
        },
      };
      if (name === "pr.updated") {
        spec.supportsWorkOnTriggerHead = true;
        spec.prepareCodeTarget = prepareCodeTarget(clientFactory);
      }
      if (name === "pr.updated" || name === "push")
        spec.attachOwnerChannel = async (tx, { task, inbox, attachmentProof }) => {
          if (!isAddressed(inbox)) throw new RoutingRefusal("unaddressed_attachment");
          const payload = forgePayloadSchema.parse(inbox.payload),
            frozen = inboxForgeRoutingAuthority(inbox);
          const target =
            payload.kind === "pr"
              ? {
                  number: payload.target.number,
                  headSha: payload.headSha,
                  branch: payload.headBranch,
                }
              : payload.kind === "push" && payload.discoveredPullRequest
                ? { ...payload.discoveredPullRequest, branch: payload.branch ?? undefined }
                : null;
          if (!frozen || !target) throw new Error("pr_attachment_evidence_missing");
          if (
            "mode" in frozen &&
            (!(payload.kind === "pr" || payload.kind === "push") ||
              !payload.livePullRequestHead?.owner)
          )
            throw new RoutingRefusal("stale_head");
          return attachTaskPullRequest(tx, {
            task,
            connection: {
              accountId: inbox.accountId,
              provider,
              host: frozen.repository.host,
              repoId: frozen.repository.id,
              repoUrl: frozen.repository.url,
              ...("mode" in frozen ? { remoteMode: true as const } : {}),
            },
            prNumber: target.number,
            headSha: target.headSha,
            branch: target.branch,
            ...(payload.kind === "pr" || payload.kind === "push"
              ? {
                  livePullRequestHead: payload.livePullRequestHead,
                  requireConfirmedPush: payload.kind === "push" || "mode" in frozen,
                  ...("mode" in frozen
                    ? { expectedPushOwner: payload.livePullRequestHead?.owner }
                    : {}),
                }
              : {}),
            attachmentProof,
            taskAlreadyLocked: true,
          });
        };
      return [type, spec];
    }),
  );
}
