import { expect, type APIRequestContext } from "@playwright/test";
import type { inferRouterInputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import type { JsonValue } from "@/lib/json-value";
import { connectSlack, slackScenario, type BehavioralSlack } from "./behavioral-slack";
import type { BehavioralRuntime, BehavioralTask } from "./behavioral-runtime";
import type { FakeGitLabProvider } from "./fake-gitlab";
import { z } from "zod";

export function inboxScenario(unique: string, provider?: FakeGitLabProvider, backingOnly = false) {
  const base = slackScenario(unique, provider);
  return {
    ...base,
    repo: backingOnly ? undefined : base.repo,
    tasks: [],
    workflow: { ...base.workflow, name: "Inbox-workflow", isCollabWorkflow: false },
    extraWorkflows: [{ ...base.workflow, isCollabWorkflow: true }],
  };
}

/** Production connection/loops only; tasks and inputs must come from authenticated ingress. */
export async function connectInbox(
  fixture: BehavioralRuntime,
  unique: string,
  options: { workspaceId?: string; disconnected?: boolean } = {},
) {
  await fixture.boot();
  const slack = await connectSlack(fixture, { unique, ...options });
  const { client, projectId, workflowId } = fixture.seeded;
  const self = await client.user.getSelf.query();
  if (!self) throw new Error("Inbox member missing");
  const disconnect = options.disconnected ?? !fixture.providerBridge;
  if (!disconnect) fixture.holdRoutedSpawns();
  else await fixture.shutdownRuntime();
  const flow = (loopId: string) => client.e2e.getInboxFlowState.query({ projectId, loopId });
  return {
    slack,
    client,
    projectId,
    workflowId,
    runAsUserId: self.id,
    taskRef: (task: BehavioralTask) => `unc://behavioral-${unique}/task/${String(task.number)}`,
    flow,
    unpause: async () => {
      if (!disconnect) fixture.releaseRoutedSpawns();
      else {
        await fixture.restartRuntime();
        await client.e2e.runRoutedTaskAutoStart.mutate({ projectId });
      }
    },
    pause: async () => {
      if (!disconnect) fixture.holdRoutedSpawns();
      else await fixture.shutdownRuntime();
    },
    task: async (loopId: string, index = 0): Promise<BehavioralTask> => {
      await expect
        .poll(async () => (await flow(loopId)).tasks.length, { timeout: 40000 })
        .toBeGreaterThan(index);
      const task = (await flow(loopId)).tasks[index];
      if (!task) throw new Error("Missing admitted task");
      return { id: task.id, number: task.number, slug: task.slug };
    },
  };
}
export type BehavioralInbox = Awaited<ReturnType<typeof connectInbox>>;
type CreateLoop = Extract<inferRouterInputs<AppRouter>["loop"]["create"], { action: "create" }>;
export function inboxSlackChannel(
  slack: BehavioralSlack,
  channel = slack.workspace.channel,
  result = true,
) {
  return {
    provider: "slack",
    kind: "channel",
    destination: { installationId: slack.accountIntegrationId, channel },
    result,
    triggerOrigin: false,
  };
}
export async function webhookLoop(
  inbox: BehavioralInbox,
  input: {
    name: string;
    sample: JsonValue;
    config: CreateLoop["config"];
    conditions?: CreateLoop["trigger"]["conditions"];
  },
) {
  const loop = await inbox.client.loop.create.mutate({
    projectId: inbox.projectId,
    action: "create",
    name: input.name,
    workflowId: inbox.workflowId,
    runtimeId: inbox.slack.runtimeId,
    runAsUserId: inbox.runAsUserId,
    trigger: {
      provider: "webhook",
      eventTypes: ["request"],
      samplePayload: input.sample,
      conditions: input.conditions,
      authorityConfig: {
        authMode: "static_header",
        authHeaderName: "x-inb-secret",
        occurrenceIdSource: { kind: "header", value: "x-inb-occurrence" },
      },
    },
    config: input.config,
  });
  const issued = z.object({ url: z.url(), secret: z.string() }).parse(loop.revealOnce);
  return {
    ...loop,
    post: async (
      request: APIRequestContext,
      occurrenceId: string,
      payload: JsonValue,
      secret = issued.secret,
    ) =>
      request.post(new URL(issued.url).pathname, {
        headers: {
          // This context also sends signed Slack events after runtime waits.
          // Leave no completed webhook socket available for idle reuse.
          Connection: "close",
          "x-inb-secret": secret,
          "x-inb-occurrence": occurrenceId,
          "content-type": "application/json",
        },
        data: JSON.stringify(payload),
      }),
  };
}

export async function acceptInboxResult(fixture: BehavioralRuntime, task: BehavioralTask) {
  const { client, projectId } = fixture.seeded;
  const owner = { projectId, taskId: task.id };
  const current = async () => {
    const slice = await client.task.resultSlice.query(owner);
    return slice.currentResult ?? slice.winningAcceptedResult;
  };
  await expect
    .poll(
      async () => {
        const state = (await current())?.attempts.at(-1)?.state;
        return state === "submitted" || state === "accepted";
      },
      { timeout: 40000 },
    )
    .toBe(true);
  const result = await current();
  const attempt = result?.attempts.at(-1);
  if (!result || !attempt) throw new Error("Result attempt missing");
  if (attempt.state !== "accepted") {
    const action = (await client.task.actions.query(owner))?.availableActions.find(
      (action) => action.kind === "accept_deliverable",
    );
    if (!action) throw new Error("Current Result has no member acceptance action");
    await client.task.reviewResult.mutate({
      ...owner,
      resultId: result.id,
      attemptId: attempt.id,
      commandId: crypto.randomUUID(),
      decision: "accept",
      action,
    });
  }
  const close = (await client.task.actions.query(owner))?.availableActions.find(
    (action) => action.kind === "close_conversation",
  );
  if (close)
    await client.task.closeConversation.mutate({
      ...owner,
      commandId: crypto.randomUUID(),
      action: close,
    });
  await expect
    .poll(async () => (await client.task.snapshot.query(owner))?.taskState.phase, {
      timeout: 40000,
    })
    .toBe("closed");
  await expect
    .poll(
      async () =>
        (await client.task.resultSlice.query(owner)).winningAcceptedResult?.attempts.at(-1)?.state,
      { timeout: 40000 },
    )
    .toBe("accepted");
  return { result, attempt };
}
