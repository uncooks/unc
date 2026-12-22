import type { BehavioralRuntime } from "./behavioral-runtime";
import { expect } from "@playwright/test";
import { createHmac, randomUUID } from "node:crypto";
import type { JsonObject } from "@/lib/json-value";
import type { FakeGitLabProvider } from "./fake-gitlab";

import type { createTrpcClient } from "./trpc-client";

type Client = ReturnType<typeof createTrpcClient>;
type Remotes = Client["projectRemotes"];
interface WebhookClient {
  project: {
    get: {
      query: (input: Parameters<Client["project"]["get"]["query"]>[0]) => Promise<{
        accountId: string;
      }>;
    };
  };
  projectRemotes: {
    get: {
      query: (input: Parameters<Remotes["get"]["query"]>[0]) => Promise<{
        remotes: { id: string; repoUrl: string }[];
      }>;
    };
    hookStatus: {
      query: (input: Parameters<Remotes["hookStatus"]["query"]>[0]) => Promise<{
        isSet: boolean;
        registrationPending: boolean;
        version: string;
      }>;
    };
    registerHook: {
      mutate: Remotes["registerHook"]["mutate"];
    };
  };
}

export interface GitLabHook {
  event: "Pipeline Hook" | "Merge Request Hook" | "Push Hook" | "Note Hook" | "Deployment Hook";
  body: JsonObject;
}

export interface GitLabDelivery {
  url: string;
  token: string;
  event: GitLabHook["event"];
  uuid: string;
  /** Exact request bytes retained for replay. */
  body: string;
  status: number;
  responseBody: string;
}

/** Exact owned-registration transport: disabled candidate, disabled secret commit, activation. */
export function gitLabWebhookRegistrationRequests(webhookUrl: string, hookId = 7001) {
  const path = "/api/v4/projects/fixture%2Frepository/hooks";
  const signingToken = expect.stringMatching(/^whsec_[A-Za-z0-9+/]{43}=$/);
  const events = (enabled: boolean) => ({
    merge_requests_events: enabled,
    note_events: enabled,
    pipeline_events: enabled,
    job_events: enabled,
    push_events: enabled,
    issues_events: enabled,
    confidential_issues_events: enabled,
    confidential_note_events: enabled,
    releases_events: enabled,
    tag_push_events: enabled,
    deployment_events: enabled,
  });
  return [
    {
      method: "POST",
      path,
      body: {
        url: webhookUrl,
        signing_token: signingToken,
        ...events(false),
        name: expect.stringMatching(
          /^unc-registration:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        ),
      },
      status: 201,
    },
    { method: "GET", path: `${path}/${String(hookId)}`, body: null, status: 200 },
    {
      method: "PUT",
      path: `${path}/${String(hookId)}`,
      body: {
        url: webhookUrl,
        signing_token: signingToken,
        ...events(false),
      },
      status: 200,
    },
    { method: "GET", path: `${path}/${String(hookId)}`, body: null, status: 200 },
    {
      method: "PUT",
      path: `${path}/${String(hookId)}`,
      body: {
        url: webhookUrl,
        signing_token: signingToken,
        ...events(true),
      },
      status: 200,
    },
  ];
}

/** Hooks use the same pipeline and job ids as the provider's CI read endpoints. */
export function pipelineHook(provider: FakeGitLabProvider, iid = 1): GitLabHook {
  const pipeline = provider.pipeline();
  if (!pipeline) throw new Error("Set a pipeline fixture before building its hook");
  const mr = provider.mergeRequest(iid);
  const status =
    pipeline.status ??
    (pipeline.jobs.some((job) => job.status === "failed")
      ? "failed"
      : pipeline.jobs.some((job) => job.status === "running")
        ? "running"
        : "success");
  return {
    event: "Pipeline Hook",
    body: {
      object_kind: "pipeline",
      project: { id: 1, web_url: provider.repoUrl, path_with_namespace: "fixture/repository" },
      object_attributes: {
        id: pipeline.id,
        sha: pipeline.sha,
        ref: mr.source_branch,
        status,
        web_url: `${provider.repoUrl}/-/pipelines/${String(pipeline.id)}`,
      },
      merge_request: { iid, id: mr.id, target_project_id: 1, target_branch: mr.target_branch },
      builds: pipeline.jobs.map((job) => ({
        id: job.id,
        name: job.name,
        status: job.status,
        web_url: `${provider.repoUrl}/-/jobs/${String(job.id)}`,
      })),
    },
  };
}

/** Merge deliveries use the provider's persisted merge receipt, including its real timestamp. */
export function mergeRequestHook(
  provider: FakeGitLabProvider,
  iid = 1,
  variant: "merge" | "conflict" | "resolved" | "checking" = "merge",
): GitLabHook {
  const mr = provider.mergeRequest(iid);
  if (variant === "merge" && (!mr.merge_commit_sha || !mr.merged_at)) {
    throw new Error("Merge the MR on the provider before building a merge hook");
  }
  const detailed =
    variant === "conflict" ? "conflict" : variant === "checking" ? "checking" : "mergeable";
  return {
    event: "Merge Request Hook",
    body: {
      object_kind: "merge_request",
      project: { id: 1, web_url: provider.repoUrl, path_with_namespace: "fixture/repository" },
      object_attributes: {
        id: mr.id,
        iid: mr.iid,
        url: mr.web_url,
        action: variant === "merge" ? "merge" : "update",
        state: variant === "merge" ? "merged" : "opened",
        source_branch: mr.source_branch,
        target_branch: mr.target_branch,
        source_project_id: 1,
        target_project_id: 1,
        last_commit: {
          id: variant === "merge" ? mr.sha : (provider.branchHead(mr.source_branch) ?? mr.sha),
        },
        merge_commit_sha: variant === "merge" ? mr.merge_commit_sha : null,
        // GitLab's merge hook supplies updated_at without merged_at.
        updated_at: variant === "merge" ? mr.merged_at : new Date().toISOString(),
        merge_status:
          variant === "conflict"
            ? "cannot_be_merged"
            : variant === "checking"
              ? "checking"
              : "can_be_merged",
        detailed_merge_status: detailed,
        ...(variant === "checking" ? { oldrev: mr.sha } : {}),
      },
    },
  };
}

export function pushHook(
  provider: FakeGitLabProvider,
  options: { branch?: string; before?: string; after?: string } = {},
): GitLabHook {
  const branch = options.branch ?? "main";
  const after = options.after ?? provider.branchHead(branch);
  if (!after) throw new Error(`Push hook branch ${branch} is missing`);
  return {
    event: "Push Hook",
    body: {
      object_kind: "push",
      project: { id: 1, web_url: provider.repoUrl, path_with_namespace: "fixture/repository" },
      ref: `refs/heads/${branch}`,
      before: options.before ?? "0".repeat(40),
      after,
      checkout_sha: after,
    },
  };
}

/** Provider-authored human note bytes; admission and delivery remain production-owned. */
export function noteHook(
  provider: FakeGitLabProvider,
  input: {
    id: number;
    text: string;
    author: { id: number; username: string };
    iid?: number;
  },
): GitLabHook {
  const mr = provider.mergeRequest(input.iid ?? 1);
  return {
    event: "Note Hook",
    body: {
      object_kind: "note",
      project: { id: 1, web_url: provider.repoUrl, path_with_namespace: "fixture/repository" },
      user: input.author,
      merge_request: { iid: mr.iid, title: mr.title },
      object_attributes: {
        id: input.id,
        note: input.text,
        author_id: input.author.id,
        noteable_type: "MergeRequest",
        action: "create",
        updated_at: new Date().toISOString(),
      },
    },
  };
}

/** Delivers to the real ingress route. Registration must precede delivery. */
export function createGitLabWebhooks(options: { provider: FakeGitLabProvider; baseURL: string }) {
  const { provider } = options;
  let registered: { projectId: string; remoteId: string; pathname: string; token: string } | null =
    null;

  async function ensureRegistered(client: WebhookClient, projectId: string) {
    const { accountId } = await client.project.get.query({ id: projectId });
    const project = { accountId, projectId };
    const settings = await client.projectRemotes.get.query(project);
    const remote = settings.remotes.find(({ repoUrl }) => repoUrl === provider.repoUrl);
    if (!remote) throw new Error("Missing attachment for the fake GitLab repository");
    const ref = { ...project, remoteId: remote.id };
    const status = () => client.projectRemotes.hookStatus.query(ref);
    const initial = await status();
    if (!initial.isSet && !initial.registrationPending) {
      await client.projectRemotes.registerHook.mutate({ ...ref, version: initial.version });
    }
    await expect
      .poll(async () => (await status()).isSet, {
        timeout: 60_000,
        message: "Exact GitLab attachment's registered hook",
      })
      .toBe(true);
    return captureRegistration(projectId, remote.id);
  }

  function captureRegistration(projectId: string, remoteId: string) {
    const pathname = `/api/webhooks/${encodeURIComponent(projectId)}/${encodeURIComponent(remoteId)}`;
    const hook = provider.registeredWebhook(pathname);
    const secret = hook?.signingToken ?? hook?.token;
    if (!hook || !secret || !Object.values(hook.events).some(Boolean)) {
      throw new Error(`No enabled authenticated fake GitLab webhook for project ${projectId}`);
    }
    registered = { projectId, remoteId, pathname, token: secret };
    return { ...registered };
  }

  async function send(
    delivery: Omit<GitLabDelivery, "status" | "responseBody">,
  ): Promise<GitLabDelivery> {
    const authentication: Record<string, string> = {};
    if (delivery.token.startsWith("whsec_")) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      authentication["webhook-id"] = delivery.uuid;
      authentication["webhook-timestamp"] = timestamp;
      authentication["webhook-signature"] = `v1,${createHmac(
        "sha256",
        Buffer.from(delivery.token.slice(6), "base64"),
      )
        .update(`${delivery.uuid}.${timestamp}.${delivery.body}`)
        .digest("base64")}`;
    } else authentication["x-gitlab-token"] = delivery.token;
    const response = await fetch(delivery.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...authentication,
        "x-gitlab-event": delivery.event,
        "x-gitlab-event-uuid": delivery.uuid,
      },
      body: delivery.body,
    });
    const responseBody = await response.text();
    if (!response.ok)
      throw new Error(
        `GitLab webhook ${delivery.event} failed: ${String(response.status)} ${responseBody}`,
      );
    return { ...delivery, status: response.status, responseBody };
  }

  return {
    ensureRegistered,
    captureRegistration,
    pipelineHook: (iid = 1) => pipelineHook(provider, iid),
    mergeRequestHook: (
      iid = 1,
      variant: "merge" | "conflict" | "resolved" | "checking" = "merge",
    ) => mergeRequestHook(provider, iid, variant),
    pushHook: (input?: { branch?: string; before?: string; after?: string }) =>
      pushHook(provider, input),
    noteHook: (input: Parameters<typeof noteHook>[1]) => noteHook(provider, input),
    deliver: (hook: GitLabHook) => {
      if (!registered) throw new Error("Call ensureRegistered before delivering a GitLab hook");
      const event =
        hook.event === "Pipeline Hook"
          ? "pipeline_events"
          : hook.event === "Merge Request Hook"
            ? "merge_requests_events"
            : hook.event === "Note Hook"
              ? "note_events"
              : "push_events";
      if (!provider.registeredWebhook(registered.pathname)?.events[event])
        throw new Error(`Fake GitLab webhook subscription is disabled: ${hook.event}`);
      return send({
        url: `${options.baseURL.replace(/\/$/, "")}${registered.pathname}`,
        token: registered.token,
        event: hook.event,
        uuid: randomUUID(),
        body: JSON.stringify(hook.body),
      });
    },
    replay: (delivery: GitLabDelivery) => send(delivery),
  };
}

export async function connectNativeForgeAutomation(
  {
    client,
    projectId,
    workflowId,
  }: Pick<BehavioralRuntime["seeded"], "client" | "projectId" | "workflowId">,
  runtimeId: string,
  runAsUserId: string,
) {
  const code = await client.workflow.get.query({ projectId, id: workflowId });
  if (!code) throw new Error("Missing native code workflow");
  const conversation = await client.workflow.create.mutate({
    projectId,
    name: "Native-forge-conversation",
    coordinatorRoleId: code.coordinatorRoleId,
    roleIds: [],
    isCollabWorkflow: true,
  });
  const { accountId } = await client.project.get.query({ id: projectId });
  const project = { accountId, projectId };
  const remoteId = (await client.projectRemotes.get.query(project)).defaultRemoteId;
  if (!remoteId) throw new Error("Missing native forge attachment");
  const ref = { ...project, remoteId };
  const { status } = await client.projectRemotes.forgeAutomation.query(ref);
  if (!conversation || !status.authorityVersion)
    throw new Error("Missing native forge prerequisites");
  await client.projectRemotes.connectForgeAutomation.mutate({
    ...ref,
    expectedEpoch: status.epoch,
    expectedAuthorityVersion: status.authorityVersion,
    runtimeId,
    implementWorkflowId: workflowId,
    converseWorkflowId: conversation.id,
    runAsUserId,
  });
  const connections = await client.loop.listConnections.query({
    projectId,
    authorityKind: "gitlab_repository",
  });
  const connection = connections.find((item) => item.key === status.connectionKey);
  if (!connection) throw new Error("Missing pinned native forge connection");
  return connection.authorityConfig;
}
