import { connectTestRuntime, createTestRuntime } from "./runtime-fixtures";
import type { AppDb } from "@/server/db/client";
import { integrationInbox, tasks } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { getTaskForUser } from "@/server/trpc/access";
import {
  acquireForgeAttachmentAuthorities,
  channelAttachmentBoundary,
  prepareForgeItemAttachment,
  writeForgeItemAttachment,
} from "@/server/integrations/routing/manual-attachment";
import type { NormalizedOccurrence, InboxOccurrence } from "@/server/integrations/routing/registry";
import { vi } from "vitest";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import type { ForgeRuntimeProvider } from "@/server/git/provider-types";
import type { ForgeRoutingClient } from "@/server/integrations/forge/client";
import type { JsonObject } from "@/lib/json-value";
import type { ForgeFrozenAuthority, ForgeProvider } from "@/server/integrations/forge/contracts";
import type { ForgeNormalizationContext } from "@/server/integrations/forge/normalize";
import { object } from "@/server/integrations/forge/normalize";
import { githubWebhookPayload, gitlabWebhookPayload } from "./fake-forge-webhooks";

export const FORGE_SHA = "a".repeat(40);
export const FORGE_TIME = "2026-10-20T10:00:00.000Z";
export function forgeAuthority(provider: ForgeProvider = "github"): ForgeFrozenAuthority {
  const host = provider === "github" ? "github.com" : "gitlab.test";
  return {
    provider,
    accountId: "forge-account",
    config: { via: "pat", projectId: "forge-project" },
    repository: { host, id: "7", fullPath: "acme/api", url: `https://${host}/acme/api` },
    lifecycleRevision: null,
    accessRevision: null,
    secretId: "forge-secret",
    secretUpdatedAt: FORGE_TIME,
  };
}
export function forgeContext(provider: ForgeProvider = "github"): ForgeNormalizationContext {
  return { authority: forgeAuthority(provider), receivedAt: new Date(FORGE_TIME) };
}
/** Recorded fake transport payloads augmented with the provider's authored revision fields. */
export function forgeGithubComment(body = "@unc implement this", review = false): JsonObject {
  const raw = githubWebhookPayload(review ? "pull_request_review" : "issue_comment", {
    commentBody: body,
  });
  raw.sender = { id: 1, login: "alice", type: "User" };
  const key = review ? "review" : "comment";
  raw[key] = {
    ...object(raw[key]),
    user: { id: 1, login: "alice", type: "User" },
    body,
    ...(review
      ? { submitted_at: FORGE_TIME, state: "changes_requested" }
      : { updated_at: FORGE_TIME }),
  };
  return raw;
}
export function forgeGitlabNote(body = "@unc implement this"): JsonObject {
  const raw = gitlabWebhookPayload("Note Hook", { commentBody: body, action: "create" });
  raw.user = { id: 1, username: "alice" };
  raw.object_attributes = {
    ...object(raw.object_attributes),
    author_id: 1,
    updated_at: FORGE_TIME,
  };
  return raw;
}

/** GitLab MR hooks carry action evidence in merge request attributes. */
export function forgeGitlabReview(action = "approval", actorId = 1): JsonObject {
  const raw = gitlabWebhookPayload("Merge Request Hook", { action });
  raw.user = { id: actorId, username: `reviewer${String(actorId)}` };
  raw.event_type = "merge_request";
  raw.changes = {};
  raw.object_attributes = {
    ...object(raw.object_attributes),
    author_id: 99,
    title: "Review target",
    description: "@unc implement MR author instructions, not review prose",
    source_project_id: 7,
    actioned_at: FORGE_TIME,
    updated_at: FORGE_TIME,
    system: false,
  };
  return raw;
}

/** Raw provider witnesses for every seeded event except CI, which the settlement job emits. */
export async function forgeSeedNormalizationWitnesses(provider: ForgeProvider) {
  const { normalizeGithub } = await import("@/server/integrations/forge/github/normalize");
  const { normalizeGitlab } = await import("@/server/integrations/forge/gitlab/normalize");
  const context = forgeContext(provider);
  const pr =
    provider === "github" ? githubWebhookPayload("pull_request") : forgeGitlabReview("update");
  if (provider === "github") {
    pr.sender = { id: 1, login: "alice" };
    pr.pull_request = { ...object(pr.pull_request), updated_at: FORGE_TIME };
  }
  const issue: JsonObject =
    provider === "github"
      ? {
          repository: { id: 7 },
          sender: { id: 1 },
          action: "opened",
          issue: { number: 13, updated_at: FORGE_TIME },
        }
      : {
          project: { id: 7 },
          user: { id: 1 },
          object_kind: "issue",
          object_attributes: { iid: 13, updated_at: FORGE_TIME },
        };
  const push =
    provider === "github" ? githubWebhookPayload("push") : gitlabWebhookPayload("Push Hook");
  push.checkout_sha = FORGE_SHA;
  const tag = { ...push, ref: "refs/tags/v1" };
  const rows: [string, JsonObject][] =
    provider === "github"
      ? [
          ["issues", issue],
          ["pull_request", pr],
          ["issue_comment", forgeGithubComment()],
          ["pull_request_review", forgeGithubComment("Review prose", true)],
          ["push", push],
          ["push", tag],
          [
            "release",
            {
              repository: { id: 7 },
              action: "published",
              release: { id: 81, tag_name: "v1", published_at: FORGE_TIME },
            },
          ],
          ["deployment", { repository: { id: 7 }, deployment: { id: 82, sha: FORGE_SHA } }],
          ["check_run", githubWebhookPayload("check_run")],
        ]
      : [
          ["Issue Hook", issue],
          ["Merge Request Hook", pr],
          ["Note Hook", forgeGitlabNote()],
          ["Merge Request Hook", forgeGitlabReview()],
          ["Push Hook", push],
          ["Tag Push Hook", tag],
          [
            "Release Hook",
            { project: { id: 7 }, object_kind: "release", tag: "v1", released_at: FORGE_TIME },
          ],
          [
            "Deployment Hook",
            {
              project: { id: 7 },
              object_kind: "deployment",
              deployment_id: 82,
              status: "success",
              commit_sha: FORGE_SHA,
            },
          ],
          ["Pipeline Hook", gitlabWebhookPayload("Pipeline Hook")],
        ];
  return rows.flatMap(([event, payload]) =>
    provider === "github"
      ? normalizeGithub(event, payload, context)
      : normalizeGitlab(event, payload, context),
  );
}

export function fakeForgeClient() {
  return {
    listForgeItems: vi
      .fn<ForgeRuntimeProvider["listForgeItems"]>()
      .mockRejectedValue(new RuntimeRequiredError()),
    readForgeItem: vi
      .fn<ForgeRuntimeProvider["readForgeItem"]>()
      .mockRejectedValue(new RuntimeRequiredError()),
    readConversation: vi
      .fn<ForgeRuntimeProvider["readConversation"]>()
      .mockResolvedValue({ messages: [], truncated: false }),
    getPostingIdentity: vi
      .fn<ForgeRuntimeProvider["getPostingIdentity"]>()
      .mockResolvedValue({ authorId: "42", login: "unc[bot]" }),
    getCommentTarget: vi
      .fn<ForgeRuntimeProvider["getCommentTarget"]>()
      .mockResolvedValue({ exists: true, confidential: false, state: "open", locked: false }),
    postComment: vi.fn<ForgeRuntimeProvider["postComment"]>().mockResolvedValue({
      commentId: "19",
      authorId: "42",
      url: "https://github.com/acme/api/pull/1#issuecomment-19",
    }),
    updateComment: vi.fn<ForgeRuntimeProvider["updateComment"]>().mockResolvedValue({
      commentId: "19",
      authorId: "42",
      url: "https://github.com/acme/api/pull/1#issuecomment-19",
    }),
    deleteComment: vi
      .fn<ForgeRuntimeProvider["deleteComment"]>()
      .mockResolvedValue({ status: "deleted" }),
    addReaction: vi
      .fn<ForgeRuntimeProvider["addReaction"]>()
      .mockResolvedValue({ reactionId: "23" }),
    removeReaction: vi
      .fn<ForgeRuntimeProvider["removeReaction"]>()
      .mockResolvedValue({ status: "alreadyAbsent" }),
    findCommentByMarker: vi
      .fn<ForgeRuntimeProvider["findCommentByMarker"]>()
      .mockResolvedValue({ status: "notFound" }),
    getPullRequestTarget: vi.fn<ForgeRuntimeProvider["getPullRequestTarget"]>().mockResolvedValue({
      id: "501",
      number: 1,
      state: "open",
      webUrl: "https://github.com/acme/api/pull/1",
      mergeable: true,
      targetBranch: "main",
      headBranch: "feature/test",
      headSha: FORGE_SHA,
      headRepository: { id: "7", fullPath: "acme/api" },
      mergeCommitSha: null,
      mergedAt: null,
    }),
    listOpenPullRequestsByHead: vi
      .fn<ForgeRuntimeProvider["listOpenPullRequestsByHead"]>()
      .mockResolvedValue({ pullRequests: [], truncated: false }),
    resolveTagCommit: vi
      .fn<ForgeRuntimeProvider["resolveTagCommit"]>()
      .mockResolvedValue({ sha: FORGE_SHA, annotated: true }),
    getCollaboratorPermission: vi
      .fn<ForgeRoutingClient["getCollaboratorPermission"]>()
      .mockResolvedValue({ permission: "write", userId: "1" }),
    getMemberAccessLevel: vi
      .fn<ForgeRoutingClient["getMemberAccessLevel"]>()
      .mockResolvedValue({ accessLevel: 30 }),
  };
}

/** A repository-bound item provider double, retaining the real attachment service and DB writes. */
export async function seedForgeItemReads(
  db: AppDb,
  fixture: { accountId: string; projectId: string; taskId: string },
) {
  const { readTaskPinnedRepository } = await import("@/server/git/repository-conflict");
  const { RuntimeGitProvider } = await import("@/server/git/provider");
  const remote = await readTaskPinnedRepository(db, fixture);
  if (!remote) throw new Error("Missing pinned repository for Forge item reads");
  const { repoUrl } = remote;
  const repository = { host: new URL(remote.origin).host, repoId: remote.forgeRepoId };
  const read = vi
    .spyOn(RuntimeGitProvider.prototype, "readForgeItem")
    .mockImplementation(({ targetKind, number }) =>
      Promise.resolve({
        item: {
          targetKind,
          number,
          title: `Forge item ${number}`,
          state: "open",
          labels: [],
          author: { id: "41", login: "reporter", bot: false },
          createdAt: FORGE_TIME,
          updatedAt: FORGE_TIME,
          confidential: false,
          body: "Item body",
          url: `${repoUrl}/${targetKind === "issue" ? "issues" : "pull"}/${number}`,
        },
        truncated: false,
      }),
    );
  return {
    repoUrl,
    remote,
    read,
    restore: () => {
      read.mockRestore();
    },
    intent: (number: number, targetKind: "issue" | "pr" = "issue") => ({
      ...repository,
      number,
      targetKind,
    }),
  };
}

export async function insertForgeInbox(
  db: AppDb,
  value: NormalizedOccurrence,
): Promise<InboxOccurrence> {
  const [row] = await db
    .insert(integrationInbox)
    .values({
      accountId: value.accountId,
      provider: value.provider,
      connectionKey: value.connectionKey,
      occurrenceId: value.occurrenceId,
      payloadHash: value.payloadHash,
      eventClass: value.eventClass,
      eventType: value.envelope.type,
      eventSubtype: value.envelope.subtype,
      actor: value.envelope.actor,
      envelope: value.envelope,
      payload: value.payload,
      receivedAt: value.receivedAt,
      routingKeys: value.routingKeys,
      subjectKey: value.subjectKey,
      subjectRevision: value.subjectRevision,
      conversationKey: value.conversationKey,
      reopenAuthority: value.reopenAuthority,
      accessTarget: { kind: `${value.provider}_repository`, frozen: value.authorityEvidence ?? {} },
    })
    .returning();
  if (!row) throw new Error("missing forge inbox");
  return row;
}

export const FORGE_OPERATION_TYPES = [
  "readConversation",
  "getPostingIdentity",
  "getCommentTarget",
  "postComment",
  "updateComment",
  "deleteComment",
  "addReaction",
  "removeReaction",
  "findCommentByMarker",
  "getPullRequestTarget",
  "listOpenPullRequestsByHead",
  "resolveTagCommit",
  "listForgeItems",
  "readForgeItem",
] as const;

/** Explicit existing-task fixture: a published reply profile and its exact forge conversation. */
export async function seedForgeTaskContinuation(
  db: AppDb,
  input: {
    accountId: string;
    projectId: string;
    taskId: string;
    workflowId: string;
    userId: string;
    number: number;
    frozen:
      | ForgeFrozenAuthority
      | import("@/server/integrations/forge/contracts").ForgeRemoteAuthority;
    remoteId?: string;
    kind?: "issue" | "pr";
  },
) {
  const current = await configureForgeAutomationFixture(db, input);
  const { randomUUID } = await import("node:crypto");
  const { projectLoops, projectLoopRevisions, taskChannels, taskSubscriptions, workflows } =
    await import("@/server/db/schema");
  const { ensureRoutingProviders } = await import("@/server/integrations/routing/providers");
  ensureRoutingProviders();
  const { channelLogicalKey } = await import("@/server/integrations/routing/channel-identity");
  const { scopedKey } = await import("@/server/integrations/routing/registry");
  const {
    forgeCoordinatesSchema,
    forgeRemoteCoordinatesSchema,
    forgeConnectionKey,
    forgeConversationKey,
  } = await import("@/server/integrations/forge/contracts");
  const { eq } = await import("drizzle-orm");
  const { resolveTaskKindForWorkflow } = await import("@/server/engine/workflow-kind");
  const [workflow] = await db.select().from(workflows).where(eq(workflows.id, input.workflowId));
  if (!workflow) throw new Error("Missing continuation workflow");
  const workflowKind = resolveTaskKindForWorkflow(workflow);
  if (workflowKind === "goal" || workflowKind === "manager")
    throw new Error("Forge continuation requires a regular or collab workflow");
  const authority = "anchor" in input.frozen ? current : input.frozen;
  const provider = authority.provider;
  const connectionKey = forgeConnectionKey(provider, authority.config);
  const kind = input.kind ?? "pr";
  const channelKind = kind === "pr" ? "pr_comment" : "issue_comment";
  const coordinates = (
    "anchor" in authority ? forgeRemoteCoordinatesSchema : forgeCoordinatesSchema
  ).parse({
    connectionKey,
    authority,
    host: authority.repository.host,
    repoId: authority.repository.id,
    repoPath: authority.repository.fullPath,
    targetKind: kind,
    number: input.number,
    confidential: false,
  });
  const loopId = randomUUID(),
    revisionId = randomUUID(),
    channelId = randomUUID();
  const type = `${provider}.comment.created`;
  const config: import("@/server/db/json-types").LoopCreateRevisionConfig = {
    action: "create",
    title: "{event.text}",
    brief: "{event.text}",
    content: "{event.text}",
    product: "other",
    requirePlanApproval: false,
    validationEffort: "off",
    runDevServer: false,
    coordinatorAgentOverride: null,
    workerAgentOverrides: {},
    baseBranch: null,
    workOn: "new_branch",
    dedupeKeyTemplate: null,
    followups: {
      repeats: { enabled: false, message: "", max: 3 },
      replies: { enabled: true, message: "{event.text}" },
    },
    afterClose: { mode: "stop", ttlDays: 0 },
    channels: [],
    trigger: {
      provider,
      connectionKey,
      eventTypes: [type],
      filter: {},
      conditions: [],
      payloadSchemas: { [type]: { type: "object" } },
    },
  };
  await db.insert(projectLoops).values({
    id: loopId,
    accountId: input.accountId,
    projectId: input.projectId,
    name: "Existing forge conversation",
    action: "create",
    createdBy: input.userId,
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: input.accountId,
  });
  await connectTestRuntime(db, runtimeId);
  await db.insert(projectLoopRevisions).values({
    id: revisionId,
    loopId,
    projectId: input.projectId,
    revisionNumber: 1,
    action: "create",
    workflowId: input.workflowId,
    runtimeId,
    runAsUserId: input.userId,
    workflowKind,
    config,
    createdBy: input.userId,
  });
  await db.insert(taskChannels).values({
    id: channelId,
    taskId: input.taskId,
    loopRevisionId: revisionId,
    provider,
    kind: channelKind,
    logicalKey: channelLogicalKey({
      provider,
      kind: channelKind,
      destination: coordinates,
      result: true,
      triggerOrigin: true,
    }),
    coordinates,
    result: true,
    privacy: "public",
  });
  await db.insert(taskSubscriptions).values({
    accountId: input.accountId,
    projectId: input.projectId,
    taskId: input.taskId,
    loopId,
    loopRevisionId: revisionId,
    triggerProvider: provider,
    triggerConnectionKey: connectionKey,
    triggerEventTypes: [type],
    purpose: "continuation",
    followupRow: "replies",
    keyScope: scopedKey(
      { accountId: input.accountId, provider, connectionKey },
      "conversation",
      channelKind,
    ),
    key: forgeConversationKey(authority.repository, { kind, number: input.number }),
    channelId,
    acceptance: { eventTypes: [type] },
  });
  return { channelId, revisionId };
}

/** Drain machine facts only: fresh loop routing remains an independent test decision. */
export async function drainForgeStateFacts(db: AppDb): Promise<void> {
  const { and, eq } = await import("drizzle-orm");
  const { integrationInboxDeliveries } = await import("@/server/db/schema");
  const { processIntegrationDelivery } = await import("@/server/integrations/routing/processor");
  const pending = await db
    .select({ id: integrationInboxDeliveries.id })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(
      and(
        eq(integrationInbox.eventClass, "provider_state_fact"),
        eq(integrationInboxDeliveries.status, "pending"),
      ),
    );
  for (const row of pending) await processIntegrationDelivery(db, row.id);
}

/** Minimal signed repository evidence for engine fixtures that exercise the transport cutover. */
export async function ingestAndDrainForgeFacts(
  db: AppDb,
  input: import("@/server/git/webhook-ingest").ProjectWebhookIngestInput,
) {
  const { ingestProjectWebhook } = await import("@/server/git/webhook-ingest");
  const url = new URL(input.project.repoUrl);
  const repository = {
    id: Number(input.project.forgeRepoId ?? "7"),
    html_url: url.href,
    web_url: url.href,
  };
  const payload =
    input.project.gitProvider === "github"
      ? { repository, ...input.payload }
      : { project: repository, ...input.payload };
  const result = await ingestProjectWebhook(db, { ...input, payload });
  await drainForgeStateFacts(db);
  return result;
}

/** Stop after the published-dev state fact commits, before any CI consumer runs.
 * The offline runner can bracket its conversion with this row and the first pinned read. */
export async function stoppedGitlabMrPipeline(
  db: AppDb,
  projectId: string,
  headSha: string,
  iid: number,
  pipelineSha: string,
  retry?: "running" | "failed",
) {
  const { projects, forgeCiHeadStates: heads } = await import("@/server/db/schema");
  const { and } = await import("drizzle-orm");
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!project?.repoUrl || !project.forgeRepoId || project.gitProvider !== "gitlab")
    throw Error("Missing GitLab project");
  const repo = new URL(project.repoUrl);
  const fullName = repo.pathname.slice(1).replace(/\.git$/, "");
  const event = "Pipeline Hook";
  const payload = {
    ...gitlabWebhookPayload(event, {
      fullName,
      repoId: Number(project.forgeRepoId),
      prNumber: iid,
      headSha,
    }),
    project: {
      id: Number(project.forgeRepoId),
      path_with_namespace: fullName,
      web_url: project.repoUrl,
      default_branch: "main",
    },
    object_attributes: {
      id: retry ? 71 : 70,
      status: retry ?? "failed",
      sha: pipelineSha,
      source_sha: headSha,
      ref: "refs/merge-requests/" + iid + "/train",
    },
    merge_request: { iid, last_commit: { id: headSha } },
    builds: [{ id: retry ? 503 : 501, name: "tests", status: retry ?? "failed" }],
  };
  await ingestAndDrainForgeFacts(db, {
    project: { ...project, gitProvider: "gitlab", repoUrl: project.repoUrl },
    route: "project",
    event,
    payload,
    deliveryId: crypto.randomUUID(),
    payloadHash: "a".repeat(64),
  });
  const [stopped] = await db
    .select()
    .from(heads)
    .where(
      and(
        eq(heads.accountId, project.accountId),
        eq(heads.provider, "gitlab"),
        eq(heads.host, repo.host),
        eq(heads.forgeRepoId, project.forgeRepoId),
        eq(heads.headSha, headSha),
      ),
    );
  if (
    !stopped?.dueAt ||
    stopped.claimToken ||
    (!retry && (!stopped.terminalDemand || stopped.generation !== 0)) ||
    !stopped.prWitnesses.some((w) => w.prNumber === iid && w.pipelineSha === pipelineSha)
  )
    throw Error("MR pipeline did not leave stopped demand");
  return stopped;
}

/** Enter the same authority prefix as the loop seed reconciliation root. */
export function createPreparedForgeSeedLoops(provider: ForgeProvider) {
  return async (
    tx: import("@/server/task-state/tx").Tx,
    target: import("@/server/integrations/routing/registry").SeedTarget,
  ) => {
    const { prepareLoopSeed } = await import("@/server/integrations/routing/metadata-authority");
    const { createForgeSeedLoops } = await import("@/server/integrations/forge/loop-seeds");
    await prepareLoopSeed(tx, target);
    return createForgeSeedLoops(provider)(tx, target);
  };
}

/** Explicit setup choices for tests that exercise the production Connect service. */
export async function forgeAutomationChoices(
  db: AppDb,
  fixture: { projectId: string; workflowId: string; userId: string; accountId: string },
) {
  const { eq } = await import("drizzle-orm");
  const { workflows } = await import("@/server/db/schema");
  const { randomUUID } = await import("node:crypto");
  const [standard] = await db.select().from(workflows).where(eq(workflows.id, fixture.workflowId));
  if (!standard) throw new Error("Missing code workflow");
  const converseWorkflowId = randomUUID();
  await db.insert(workflows).values({
    ...standard,
    id: converseWorkflowId,
    name: `Chosen conversation ${converseWorkflowId}`,
    isCollabWorkflow: true,
  });
  const runtime = await createTestRuntime(db, {
    accountId: fixture.accountId,
    availableAdapters: [
      {
        id: "claude",
        name: "Claude",
        models: [
          { efforts: [], id: "sonnet" },
          { efforts: [], id: "opus" },
        ],
      },
    ],
  });
  await connectTestRuntime(db, runtime.runtimeId);
  return {
    runtimeId: runtime.runtimeId,
    implementWorkflowId: fixture.workflowId,
    converseWorkflowId,
    runAsUserId: fixture.userId,
  };
}

/** Explicit activation snapshot for tests that author their own policies instead of seeds. */
export async function configureForgeAutomationFixture(
  db: AppDb,
  fixture: {
    projectId: string;
    workflowId: string;
    userId: string;
    accountId: string;
    remoteId?: string;
  },
) {
  const { defaultProjectRemote } = await import("@/server/git/project-remotes");
  const { connectRemoteForgeAutomation, remoteForgeAuthorityVersion } =
    await import("@/server/integrations/forge/automation");
  const { isForgeRemoteActivated, prepareForgeRemoteAuthority, readForgeRemote } =
    await import("@/server/integrations/forge/remote-authority");
  const remoteId = fixture.remoteId ?? (await defaultProjectRemote(db, fixture))?.id;
  if (!remoteId) throw new Error("Missing fixture repository");
  const ref = { accountId: fixture.accountId, projectId: fixture.projectId, remoteId };
  const load = async () => {
    const frozen = await prepareForgeRemoteAuthority(db, ref);
    if (!frozen) throw new Error("Missing fixture Forge authority");
    return frozen;
  };
  const current = await load();
  const remote = await readForgeRemote(db, ref);
  if (remote && isForgeRemoteActivated(remote, current)) return current;
  await connectRemoteForgeAutomation(
    db,
    {
      ...ref,
      ...(await forgeAutomationChoices(db, fixture)),
      expectedEpoch: current.activationEpoch,
      expectedAuthorityVersion: remoteForgeAuthorityVersion(current),
    },
    fixture.userId,
  );
  return load();
}

/**
 * A manual forge channel as an approved attachment request writes it: the item
 * is read, the actor's authority is witnessed, and the row is written under the
 * task lock. No attach notice — the approval path announces its own.
 */
export async function attachManualForgeChannel(
  db: AppDb,
  input: { taskId: string; actorUserId: string; url: string },
): Promise<{ channelId: string; created: boolean }> {
  return channelAttachmentBoundary(async () => {
    const { task } = await getTaskForUser(db, input.actorUserId, input.taskId);
    const prepared = await prepareForgeItemAttachment(db, {
      projectId: task.projectId,
      taskId: task.id,
      ref: input.url,
    });
    return db.transaction(async (tx) => {
      const [authority] = await acquireForgeAttachmentAuthorities(
        tx,
        [prepared],
        input.actorUserId,
      );
      if (!authority) throw new Error("manual attachment authority missing");
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, task.id)).for(TASK_ROW_LOCK);
      const { channelId, created } = await writeForgeItemAttachment(tx, prepared, authority, {
        taskId: task.id,
        via: "request",
      });
      return { channelId, created };
    });
  });
}
