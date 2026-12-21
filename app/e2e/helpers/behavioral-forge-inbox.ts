import { connectNativeForgeAutomation } from "./gitlab-webhooks";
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
  return connectNativeForgeAutomation(inbox, inbox.slack.runtimeId, inbox.runAsUserId);
}
