import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import { connectFakeRuntime, type FakeRuntime } from "./fake-runtime";
import { loginViaApi } from "./login";
import { createE2eMcpClient } from "./mcp";
import { seedAuthUserAndOrg } from "./seed-auth-user";
import {
  cardActionPayload,
  postSignedSlack,
  postSlackInteractivity,
  rejectModalPayload,
  slackMentionEventBody,
  type SlackResultCardAction,
  type SlackResultCardRef,
  type SlackSigningWorkspace,
} from "./slack-signed";
import { createTrpcClient } from "./trpc-client";

export { type SlackResultCardAction, type SlackResultCardRef } from "./slack-signed";

export const SLACK_RESULT_UI_TIMEOUT = 30_000;
const PASSWORD = "password12345";

type TrpcClient = ReturnType<typeof createTrpcClient>;
type SpawnAgentCommand = Extract<RuntimeCommandBody, { type: "SpawnAgent" }>;
export type SendInputCommand = Extract<RuntimeCommandBody, { type: "SendInput" }>;

export interface SlackResultWorkspace extends SlackSigningWorkspace {
  /** Short slug part for the seeded user, organization and project. */
  slug: string;
  /** Base for the fake runtime's agent pids. */
  pidBase: number;
}

export interface SubmittedSlackResultTask {
  id: string;
  number: number;
  attemptId: string;
  resultId: string;
  coordinatorAgentId: string;
  refId: string;
  threadTs: string;
}

export function e2eOrigin(): string {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Playwright baseURL is not set");
  return value;
}

export function screenshotPath(name: string): string {
  const agentDir = process.env.UNC_AGENT_DIR;
  if (!agentDir) return test.info().outputPath(name);
  const dir = path.join(agentDir, "scratch");
  mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

/**
 * One Slack workspace connected to a collab project with a live fake runtime.
 * `setup` runs once in a serial describe; the other methods drive signed
 * Slack tasks through the public events endpoint and submit document Results.
 */
export class SlackResultTaskHarness {
  seed!: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  client!: TrpcClient;
  runtime!: FakeRuntime;
  projectId = "";
  projectIntegrationId = "";
  accountIntegrationId = "";
  private readonly taskIds = new Set<string>();
  private pidOffset = 0;

  constructor(readonly workspace: SlackResultWorkspace) {}

  async setup(
    page: Page,
    request: APIRequestContext,
    options: { agentCapacity?: number } = {},
  ): Promise<void> {
    const { slug } = this.workspace;
    const suffix = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    this.seed = await seedAuthUserAndOrg(request, {
      email: `pw-${slug}-${suffix}@example.com`,
      password: PASSWORD,
      handle: `pw${slug.replaceAll("-", "")}${suffix.slice(0, 6)}`,
      organizationHandle: `${slug}-${suffix}`,
    });
    await this.login(page);
    const cookies = await page.context().cookies();
    this.client = createTrpcClient(
      e2eOrigin(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    const project = await this.client.projectRemotes.createForAccount.mutate({
      accountId: this.seed.organizationId,
      slug: `${slug}-${suffix}`,
    });
    if (!project) throw new Error("Slack Result project creation failed");
    this.projectId = project.id;
    // Result cards link to an https origin and `submit_result` refuses
    // without one. The loopback test server has none, so the capstone seam
    // supplies it until `close()`.
    await this.client.e2e.setHealthOriginOverride.mutate({
      accountId: this.seed.organizationId,
      mode: "healthy",
    });
    const role = await this.client.role.create.mutate({
      projectId: this.projectId,
      name: "Coordinator",
      description: "Produces Slack Result documents",
      systemPrompt: "Create and submit the requested document Result.",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Slack Result role creation failed");
    const workflow = await this.client.workflow.create.mutate({
      projectId: this.projectId,
      name: "slack-result",
      coordinatorRoleId: role.id,
      roleIds: [],
      isCollabWorkflow: true,
    });
    if (!workflow) throw new Error("Slack Result workflow creation failed");
    this.runtime = await connectFakeRuntime(this.client, e2eOrigin(), {
      name: `${slug}-${suffix}`,
      ackCommands: true,
      ...(options.agentCapacity
        ? {
            capacity: {
              cpuCores: options.agentCapacity,
              totalRamBytes: options.agentCapacity * 2 * 2 ** 30,
            },
          }
        : {}),
    });
    const integration = await this.client.e2e.seedSlackIntegration.mutate({
      projectId: this.projectId,
      runtimeId: this.runtime.runtimeId,
      workflowId: workflow.id,
      externalWorkspaceId: this.workspace.team,
      botToken: `xoxb-e2e-${slug}-placeholder`,
      signingSecret: this.workspace.signingSecret,
      botUserId: this.workspace.bot,
      visualFixture: { healthStatus: "healthy", healthCheckedAt: new Date().toISOString() },
    });
    await this.client.e2e.seedIntegrationRoutingLoops.mutate({
      projectId: this.projectId,
      integrationId: integration.id,
    });
    this.projectIntegrationId = integration.id;
    this.accountIntegrationId = integration.accountIntegrationId;
    const self = await this.client.user.getSelf.query();
    if (!self) throw new Error("Slack Result member missing");
    await this.client.directory.mapIdentity.mutate({
      accountIntegrationId: this.accountIntegrationId,
      externalUserId: this.workspace.human,
      userId: self.id,
    });
    await this.client.e2e.resetSlackFake.mutate({
      projectId: this.projectId,
      integrationId: this.projectIntegrationId,
    });
    await this.client.e2e.setSlackFakeChannelMembers.mutate({
      projectId: this.projectId,
      integrationId: this.projectIntegrationId,
      channel: this.workspace.channel,
      members: [this.workspace.bot, this.workspace.human],
    });
  }

  /** A fresh fake pid for the next spawned agent. */
  nextPid(): number {
    this.pidOffset += 1;
    return this.workspace.pidBase + this.pidOffset;
  }

  async login(page: Page): Promise<void> {
    await loginViaApi(page, { email: this.seed.email, password: this.seed.password });
  }

  /** Close on the accepted Result through the member Archive dialog, without giving a session to the embed under test. */
  async closeConversation(page: Page, taskId: string): Promise<void> {
    const browser = page.context().browser();
    if (!browser) throw new Error("Conversation closure requires a browser context");
    const context = await browser.newContext();
    try {
      const member = await context.newPage();
      await this.login(member);
      await member.goto(`${e2eOrigin()}/api/go/task/${taskId}`);
      const archive = member.getByRole("button", { name: "Archive", exact: true });
      await expect(archive).toBeEnabled({ timeout: SLACK_RESULT_UI_TIMEOUT });
      await archive.click();
      const dialog = member.getByRole("alertdialog", { name: "Close or cancel task?" });
      await expect(dialog).toBeVisible();
      await dialog.getByTestId("sidebar-archive-close").click();
      await expect
        .poll(
          async () =>
            (
              await this.client.task.snapshot.query({
                projectId: this.projectId,
                taskId,
              })
            )?.taskState.phase,
          { timeout: SLACK_RESULT_UI_TIMEOUT },
        )
        .toBe("closed");
    } finally {
      await context.close();
    }
  }

  async close(): Promise<void> {
    try {
      await this.client.e2e.setHealthOriginOverride.mutate({
        accountId: this.seed.organizationId,
        mode: "reset",
      });
    } finally {
      await this.runtime.close();
    }
  }

  async cardState(taskId: string) {
    return this.client.e2e.getSlackResultCardState.query({
      projectId: this.projectId,
      taskId,
      integrationId: this.projectIntegrationId,
    });
  }

  /** A signed `block_actions` press of one Work Object card button. */
  async pressCardAction(
    request: APIRequestContext,
    input: {
      card: SlackResultCardRef;
      action: SlackResultCardAction;
      user?: string;
      triggerId: string;
    },
  ): Promise<void> {
    await postSlackInteractivity(
      request,
      this.workspace,
      this.accountIntegrationId,
      cardActionPayload(this.workspace, input),
    );
  }
  /** The Reject modal's signed `view_submission`, carrying the typed feedback. */
  async submitRejectModal(
    request: APIRequestContext,
    input: { card: SlackResultCardRef; feedback: string; user?: string },
  ): Promise<void> {
    await postSlackInteractivity(
      request,
      this.workspace,
      this.accountIntegrationId,
      rejectModalPayload(this.workspace, this, input),
    );
  }
  /**
   * A signed `entity_details_requested`: `user` opened the card's details
   * panel. Trigger ids are `<taskId>:<n>`, which is how the card projection
   * tells this task's error answers from other tasks'.
   */
  async requestDetails(
    request: APIRequestContext,
    input: { taskId: string; card: SlackResultCardRef; user: string; n: number },
  ): Promise<string> {
    const triggerId = `${input.taskId}:${String(input.n)}`;
    await postSignedSlack(
      request,
      this.workspace,
      this.accountIntegrationId,
      "events",
      JSON.stringify({
        type: "event_callback",
        team_id: this.workspace.team,
        api_app_id: this.workspace.appId,
        event_id: `Ev-details-${triggerId}`,
        event: {
          type: "entity_details_requested",
          user: input.user,
          trigger_id: triggerId,
          external_ref: { id: input.card.id, type: "result_card" },
          channel: input.card.channel,
          message_ts: input.card.messageTs,
          thread_ts: input.card.thread,
          event_ts: `${String(Math.floor(Date.now() / 1000))}.000001`,
        },
      }),
    );
    return triggerId;
  }

  /** The task's coordinator agent and an MCP client acting as it. */
  async coordinatorMcp(taskId: string) {
    const { client, projectId } = this;
    const snapshot = await client.task.snapshot.query({ projectId, taskId });
    if (!snapshot) throw new Error("Slack task snapshot missing");
    const agentSlice = await client.e2e.agentRows.query({ projectId, taskId });
    const coordinator = agentSlice.agents.find((agent) => agent.wireName === "coordinator");
    if (!coordinator) throw new Error("Slack task coordinator missing");
    const mcp = await createE2eMcpClient(e2eOrigin(), {
      projectId,
      task: `task_${String(snapshot.task.number)}`,
      sub: "coordinator",
      role: "coordinator",
      executionGeneration: coordinator.executionGeneration,
    });
    return { mcp, coordinatorAgentId: String(coordinator.id), number: snapshot.task.number };
  }

  /**
   * Bring the next spawned agent after `baseline` to a delivered first input,
   * as the runtime would. Returns its agent id.
   */
  async startNextSpawn(baseline: number, pid: number): Promise<string> {
    const spawn = await this.runtime.waitForCommand(
      (command): command is SpawnAgentCommand => command.type === "SpawnAgent",
      { after: baseline, timeoutMs: SLACK_RESULT_UI_TIMEOUT },
    );
    await this.runtime.emitAgentSpawned(spawn, { pid });
    await this.runtime.sendSignal({
      type: "AgentStateChanged",
      agentId: spawn.agentId,
      state: { newState: "idle" },
    });
    const assignment = await this.runtime.waitForCommand(
      (command): command is SendInputCommand =>
        command.type === "SendInput" && command.agentId === spawn.agentId,
      { after: baseline, timeoutMs: SLACK_RESULT_UI_TIMEOUT },
    );
    await this.deliver(assignment);
    return spawn.agentId;
  }

  /** Wait for the agent's next input after `baseline`, deliver it and return it. */
  async deliverNextInput(agentId: string, baseline: number): Promise<SendInputCommand> {
    const input = await this.runtime.waitForCommand(
      (command): command is SendInputCommand =>
        command.type === "SendInput" && command.agentId === agentId,
      { after: baseline, timeoutMs: SLACK_RESULT_UI_TIMEOUT },
    );
    await this.deliver(input);
    return input;
  }

  async agentExited(agentId: string): Promise<void> {
    await this.runtime.sendSignal({
      type: "AgentExited",
      agentId,
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
    });
  }

  async agentIdle(agentId: string): Promise<void> {
    await this.runtime.sendSignal({
      type: "AgentStateChanged",
      agentId,
      state: { newState: "idle" },
    });
  }

  /** Post a signed thread mention and bring the spawned coordinator to working. */
  async postSignedTask(
    request: APIRequestContext,
    input: { eventId: string; threadTs: string; eventTs: string; text: string },
  ): Promise<string> {
    const { client, runtime } = this;
    await client.e2e.setSlackFakeThread.mutate({
      projectId: this.projectId,
      integrationId: this.projectIntegrationId,
      channelId: this.workspace.channel,
      rootTs: input.threadTs,
      messages: [
        {
          ts: input.threadTs,
          userId: this.workspace.human,
          text: `Thread root for ${input.text}`,
        },
        ...(input.eventTs === input.threadTs
          ? []
          : [
              {
                ts: input.eventTs,
                threadTs: input.threadTs,
                userId: this.workspace.human,
                text: input.text,
              },
            ]),
      ],
    });
    const existingTasks = await client.task.list.query({
      projectId: this.projectId,
      kinds: ["collab"],
    });
    const existingTaskIds = new Set(existingTasks.map((task) => task.id));
    const body = slackMentionEventBody(this.workspace, input);
    const baseline = runtime.commands().length;
    await postSignedSlack(request, this.workspace, this.accountIntegrationId, "events", body);

    let taskId = "";
    await expect
      .poll(
        async () => {
          const rows = await client.task.list.query({
            projectId: this.projectId,
            kinds: ["collab"],
          });
          taskId =
            rows.find((row) => !existingTaskIds.has(row.id) && !this.taskIds.has(row.id))?.id ?? "";
          return taskId;
        },
        { timeout: SLACK_RESULT_UI_TIMEOUT },
      )
      .not.toBe("");
    this.taskIds.add(taskId);

    await this.startNextSpawn(baseline, this.nextPid());
    return taskId;
  }

  /** Acknowledge one input to the agent and mark its turn as started. */
  async deliver(input: SendInputCommand): Promise<void> {
    await this.runtime.emitInputSentFor(input);
    await this.runtime.sendSignal({
      type: "AgentStateChanged",
      agentId: input.agentId,
      state: { newState: "working" },
      ...(input.deliveryAttemptId ? { startedDeliveryId: input.deliveryAttemptId } : {}),
    });
  }

  /**
   * The coordinator creates one document and submits it as the task's next
   * Result attempt, then goes idle. `attempt` keys the submit command so a
   * resubmission after changes is its own command.
   */
  async createAndSubmitDocument(
    taskId: string,
    summary: string,
    threadTs: string,
    options: { attempt?: number; body?: string } = {},
  ): Promise<SubmittedSlackResultTask> {
    const { client, projectId } = this;
    const attemptNumber = options.attempt ?? 1;
    const { mcp, coordinatorAgentId, number } = await this.coordinatorMcp(taskId);
    const title =
      attemptNumber === 1
        ? `Slack Result document ${String(number)}`
        : `Slack Result document ${String(number)}, attempt ${String(attemptNumber)}`;
    const document = await mcp.callToolJson<{ result_ref: string }>("create_document", {
      title,
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: options.body ?? `# Slack Result\n\n${summary}\n`,
      rationale: "Create the durable document submitted through the Slack Result lifecycle E2E",
    });
    await mcp.callToolText("submit_result", {
      command_id:
        attemptNumber === 1
          ? `slack-result-submit-${taskId}`
          : `slack-result-submit-${taskId}-${String(attemptNumber)}`,
      summary,
      include: [document.result_ref],
    });
    await this.agentIdle(coordinatorAgentId);

    const state = await this.cardState(taskId);
    const attempt = state.attempts.at(-1);
    const item = state.items.find(
      (candidate) => candidate.attemptId === attempt?.id && candidate.role === "primary",
    );
    const card = state.cards.find(
      (candidate) =>
        candidate.attemptId === attempt?.id &&
        candidate.channel === this.workspace.channel &&
        candidate.thread === threadTs,
    );
    if (!attempt || !item || !card) {
      throw new Error(
        `Document Result did not arm its Slack Result card: ${JSON.stringify(state)}`,
      );
    }
    expect(state.task).toMatchObject({ phase: "assess", outcome: null });
    expect(attempt).toMatchObject({ state: "submitted", resultState: "open" });
    expect(card).toMatchObject({ channel: this.workspace.channel, thread: threadTs });
    const expectedRevision = card.desiredRevision;
    await expect
      .poll(
        async () => {
          const current = await this.cardState(taskId);
          const delivered = current.cards.find((candidate) => candidate.id === card.id);
          if (delivered?.messageTs && delivered.sentRevision >= expectedRevision) return true;
          await client.e2e.runSlackResultCardPass.mutate({ projectId, limit: 8 });
          return false;
        },
        { timeout: SLACK_RESULT_UI_TIMEOUT },
      )
      .toBe(true);
    const conversation = await client.e2e.getSlackConversationState.query({
      projectId,
      taskId,
      integrationId: this.projectIntegrationId,
    });
    const core = await client.e2e.getSlackCoreRenderedControls.query({
      projectId,
      taskId,
      integrationId: this.projectIntegrationId,
    });
    const source = core.channels.find((row) => row.id === card.frozenTaskRefId);
    if (
      !source ||
      source.coordinates.channel !== this.workspace.channel ||
      source.coordinates.thread_ts !== threadTs
    )
      throw new Error("Slack Result source channel identity does not match the rendered card");
    if (conversation.mainRefId !== null) expect(conversation.mainRefId).toBe(source.id);
    return {
      id: taskId,
      number,
      attemptId: attempt.id,
      resultId: attempt.resultId,
      coordinatorAgentId,
      refId: source.id,
      threadTs,
    };
  }
}
