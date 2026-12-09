import { openProjectSettings } from "./helpers/sidebar";
import { gotoResolved } from "./helpers/nav";
/**
 * Initiator runtime routing end to end: a signed Slack channel mention, from a
 * loop with `runtimeRouting = 'initiator'`, is pinned to the initiator's
 * idle Dedicated runtime rather than the binding's connected host. The idle
 * runtime then has due work (the hosting layer wakes it), and once it connects
 * the coordinator process starts on it. The binding host never receives the spawn.
 */
import { expect, test } from "@playwright/test";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { postSignedSlack, slackMentionEventBody } from "./helpers/slack-signed";
import {
  e2eOrigin,
  SLACK_RESULT_UI_TIMEOUT as UI_TIMEOUT,
  SlackResultTaskHarness,
} from "./helpers/slack-result-task";

type SpawnAgentCommand = Extract<RuntimeCommandBody, { type: "SpawnAgent" }>;
const isSpawn = (command: RuntimeCommandBody): command is SpawnAgentCommand =>
  command.type === "SpawnAgent";

const withoutAction = <T extends { action: string }>({ action: _action, ...rest }: T) => rest;

test.describe("Slack initiator runtime routing", () => {
  test.describe.configure({ mode: "serial", timeout: 180_000 });

  const harness = new SlackResultTaskHarness({
    slug: "slack-initiator",
    signingSecret: "e2e-slack-initiator-signing-secret",
    team: "T0INITIATOR",
    channel: "C0INITIATOR",
    bot: "U0INITIATORBOT",
    human: "U0INITIATORMEMBER",
    appId: "A0INITIATOR",
    pidBase: 5950,
  });
  let dedicated: FakeRuntime | undefined;

  test.afterAll(async () => {
    try {
      await dedicated?.close();
    } finally {
      await harness.close();
    }
  });

  test("a channel mention wakes the initiator's idle runtime and starts there", async ({
    page,
    request,
  }) => {
    await harness.setup(page, request);
    const { client, projectId } = harness;

    // Route the seeded mention loop to the initiator's runtime.
    const self = await client.user.getSelf.query();
    const seed = (await client.loop.list.query({ projectId })).find(
      (row) => row.systemKey === `slack:${harness.accountIntegrationId}:mention`,
    );
    const revision = seed?.revision;
    if (!self || !seed || revision?.config.action !== "create" || !revision.workflowId)
      throw new Error("Slack mention seed missing");
    const { trigger, ...config } = withoutAction(revision.config);
    await client.loop.publish.mutate({
      loopId: seed.id,
      name: seed.name,
      action: "create",
      runAsUserId: self.id,
      workflowId: revision.workflowId,
      runtimeRouting: "initiator",
      trigger: {
        provider: "slack",
        eventTypes: ["slack.mention"],
        authorityConfig: { connectionId: harness.accountIntegrationId },
        filter: trigger.filter,
        conditions: trigger.conditions,
      },
      config,
    });

    // The initiator's Dedicated runtime connects once, then the hosting layer
    // puts it to sleep.
    const created = await client.runtime.create.mutate({
      name: `initiator-${crypto.randomUUID().slice(0, 8)}`,
      accountId: harness.seed.organizationId,
      assigneeUserId: self.id,
    });
    const first = await connectFakeRuntime(client, e2eOrigin(), { created, ackCommands: true });
    await expect
      .poll(
        async () =>
          (await client.e2e.markRuntimeIdle.mutate({ projectId, runtimeId: created.id })).marked,
        { timeout: UI_TIMEOUT },
      )
      .toBe(true);
    await first.close();
    expect(
      await client.e2e.runtimeDueWork.query({ projectId, runtimeId: created.id }),
    ).toMatchObject({ hasDueWork: false });

    const hostBaseline = harness.runtime.commands().length;
    const threadTs = "1930000100.000100";
    await client.e2e.setSlackFakeThread.mutate({
      projectId,
      integrationId: harness.projectIntegrationId,
      channelId: harness.workspace.channel,
      rootTs: threadTs,
      messages: [{ ts: threadTs, userId: harness.workspace.human, text: "Please help" }],
    });
    await postSignedSlack(
      request,
      harness.workspace,
      harness.accountIntegrationId,
      "events",
      slackMentionEventBody(harness.workspace, {
        eventId: "Ev-initiator-mention",
        threadTs,
        eventTs: threadTs,
        text: "Please help",
      }),
    );
    let taskId = "";
    await expect
      .poll(
        async () => {
          const rows = await client.task.list.query({
            projectId,
            kinds: ["collab"],
          });
          taskId = rows[0]?.id ?? "";
          return taskId;
        },
        { timeout: UI_TIMEOUT },
      )
      .not.toBe("");

    // The asleep initiator runtime owns the demand; the connected host is quiet.
    await expect
      .poll(
        async () =>
          (await client.e2e.runtimeDueWork.query({ projectId, runtimeId: created.id })).hasDueWork,
        { timeout: UI_TIMEOUT },
      )
      .toBe(true);
    expect(
      await client.e2e.runtimeDueWork.query({ projectId, runtimeId: harness.runtime.runtimeId }),
    ).toEqual({ hasDueWork: false, quiet: true });
    const admitted = await client.task.snapshot.query({ projectId, taskId });
    expect(admitted?.taskState.phase).toBe("execute");
    expect(await client.task.get.query({ projectId, id: taskId })).toMatchObject({
      runtimeId: created.id,
    });
    const pending = (await client.e2e.agentRows.query({ projectId, taskId })).agents;
    expect(pending.find((agent) => agent.wireName === "coordinator")).toMatchObject({
      runtimeId: created.id,
      pid: null,
    });

    // Simulated wake: the pinned runtime connects and dispatches the admitted spawn.
    dedicated = await connectFakeRuntime(client, e2eOrigin(), { created, ackCommands: true });
    const spawn = await dedicated.waitForCommand(isSpawn, { timeoutMs: UI_TIMEOUT });
    const agents = await client.e2e.agentRows.query({ projectId, taskId });
    expect(agents.agents.find((agent) => agent.wireName === "coordinator")?.id).toBe(
      Number(spawn.agentId),
    );
    expect(
      harness.runtime
        .commands()
        .slice(hostBaseline)
        .map((m) => m.command.type),
    ).not.toContain("SpawnAgent");
  });
  test("a missing initiator runtime refuses creation with a readable reason", async ({
    page,
    request,
  }) => {
    if (!dedicated) throw new Error("missing prior Dedicated runtime");
    await dedicated.close();
    await harness.client.runtime.delete.mutate({ id: dedicated.runtimeId });
    dedicated = undefined;
    const { client, projectId } = harness;
    const threadTs = "1930000200.000100";
    await client.e2e.setSlackFakeThread.mutate({
      projectId,
      integrationId: harness.projectIntegrationId,
      channelId: harness.workspace.channel,
      rootTs: threadTs,
      messages: [
        { ts: threadTs, userId: harness.workspace.human, text: "No eligible initiator runtime" },
      ],
    });
    const before = await client.task.list.query({
      projectId,
      kinds: ["collab"],
    });
    const baseline = harness.runtime.commands().length;
    await postSignedSlack(
      request,
      harness.workspace,
      harness.accountIntegrationId,
      "events",
      slackMentionEventBody(harness.workspace, {
        eventId: "Ev-initiator-unavailable",
        threadTs,
        eventTs: threadTs,
        text: "No eligible initiator runtime",
      }),
    );
    const loop = (await client.loop.list.query({ projectId })).find(
      (row) => row.systemKey === `slack:${harness.accountIntegrationId}:mention`,
    );
    if (!loop) throw new Error("missing initiator loop");
    await expect
      .poll(
        async () =>
          (await client.loop.listEvents.query({ loopId: loop.id })).events.some(
            (event) =>
              event.reason === "initiator_runtime_unavailable" && event.decision === "refused",
          ),
        { timeout: UI_TIMEOUT },
      )
      .toBe(true);
    expect(await client.task.list.query({ projectId, kinds: ["collab"] })).toHaveLength(
      before.length,
    );
    expect(
      harness.runtime
        .commands()
        .slice(baseline)
        .map(({ command }) => command.type),
    ).not.toContain("SpawnAgent");
    await harness.login(page);
    await gotoResolved(page, `${e2eOrigin()}/api/go/project/${projectId}`);
    await openProjectSettings(page, projectId, "loops");
    await page.getByTestId(`loop-row-${loop.id}`).click();
    await page.getByTestId(`loop-events-${loop.id}`).click();
    await expect(page.getByTestId("loop-events-view")).toContainText(
      "The person who triggered this has no eligible Dedicated runtime that can run this workflow.",
    );
  });
});
