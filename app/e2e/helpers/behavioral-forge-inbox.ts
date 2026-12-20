import { connectForge } from "./behavioral-forge";
import { connectInbox } from "./behavioral-inbox";
import type { BehavioralRuntime } from "./behavioral-runtime";

/** Authenticated configuration only: task/input/publication outcomes remain production-owned. */
export async function connectForgeInbox(
  fixture: BehavioralRuntime,
  unique: string,
  origin: string,
) {
  const inbox = await connectInbox(fixture, unique);
  const provider = fixture.provider;
  const bridge = fixture.providerBridge;
  if (!provider || !bridge) throw new Error("Real-runtime Forge backing missing");
  const forge = await connectForge(inbox.client, origin, {
    projectId: inbox.projectId,
    workflowId: inbox.workflowId,
    provider: "github",
    auth: "pat",
    unique,
    executionRuntime: {
      runtimeId: fixture.runtimeId,
      providerBridge: bridge,
      backingRepoUrl: provider.repoUrl,
      readBranchHead: provider.branchHead,
    },
  });
  return { inbox, forge, provider, bridge };
}

export function configureForgeChecks(
  forge: Awaited<ReturnType<typeof connectForgeInbox>>["forge"],
  outcome: "failure" | "success",
  revision: number,
  log = "FAIL invoice check\nAssertionError: invoice evidence\n",
  headSha?: string,
) {
  forge.rest.setChecks(
    {
      status: "ok",
      items: [
        {
          kind: "run",
          id: "201",
          attempt: revision,
          name: "tests",
          status: "completed",
          conclusion: outcome,
        },
      ],
      settlements: [
        {
          kind: "completed",
          failed: outcome === "failure" ? ["tests"] : [],
          succeeded: outcome === "success" ? ["tests"] : [],
          failedJobs: outcome === "failure" ? [{ name: "tests", id: "201" }] : [],
          cleared: [],
          statusRevision: revision,
        },
      ],
      failedJobs:
        outcome === "failure" ? [{ checkName: "tests", jobId: "201", name: "unit tests" }] : [],
    },
    headSha,
  );
  forge.rest.setJobLog("201", log);
}

/** Explicit native GitLab setup after repository, runtime and inbox exist. */
export async function configureNativeForgeAutomation(
  inbox: Awaited<ReturnType<typeof connectInbox>>,
) {
  const { client, projectId, workflowId, runAsUserId, slack } = inbox;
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
    runtimeId: slack.runtimeId,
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
