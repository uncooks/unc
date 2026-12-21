import { expect, request as playwrightRequest, test } from "@playwright/test";
import { isTRPCClientError } from "@trpc/client";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import { CANVAS_DOCUMENT_KIND_NAME, GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import {
  bagRef,
  callsTool,
  proposesDocument,
  readsDocument,
  responds,
  script,
  submitsResult,
  type AgentProgram,
  type ScriptComposer,
  type ScriptStep,
} from "./agent-script";
import { idleReplies } from "./behavioral-programs";
import {
  behavioralScenario,
  type BehavioralRuntime,
  type BehavioralTask,
} from "./behavioral-runtime";
import type { FakeGitLabProvider } from "./fake-gitlab";
import { createGitLabWebhooks } from "./gitlab-webhooks";
import type { BehavioralScenarioSpec } from "./scenario";
import {
  cardActionPayload,
  postSignedSlack,
  postSlackInteractivity,
  slackMentionEventBody,
  type SlackResultCardAction,
  type SlackResultCardRef,
  type SlackSigningWorkspace,
} from "./slack-signed";

type RouterInputs = inferRouterInputs<AppRouter>;
type RouterOutputs = inferRouterOutputs<AppRouter>;
export type SlackCardState = RouterOutputs["e2e"]["getSlackResultCardState"];
export type SlackCardMessage = SlackCardState["messages"][number];
export type SlackCanvasEdit = RouterInputs["e2e"]["editSlackFakeCanvas"]["edit"];
export type SlackCanvasEditFault = NonNullable<
  RouterInputs["e2e"]["slackFakeCanvasEditFault"]["fault"]
>;

export type SlackCoreState = RouterOutputs["e2e"]["getSlackCoreRenderedControls"];
export interface CoreControl {
  actionId: string;
  value: string;
  channel: string;
  messageTs: string;
  threadTs: string;
}
export const SLACK_UI_TIMEOUT = 40_000;

/** An accepted card's status names its acceptor: `Accepted by <name>`. */
export const ACCEPTED_CARD_STATUS = /^Accepted by \S/;
/** The notice an idle thread coordinator gets when a document it wrote changes later. */
export const DOCUMENT_UPDATED_NOTICE = "[document updated]";
/** Role prompt marker that names no program, so each thread agent takes the next unassigned one. */
export const SLACK_THREAD_PROMPT =
  "Answer the Slack thread. UNC_E2E_FAKE_AGENT_BRANCH=slack-thread-unassigned";

export interface SlackThreadTask extends BehavioralTask {
  threadTs: string;
}

export interface BehavioralSlack {
  workspace: SlackSigningWorkspace;
  projectId: string;
  runtimeId: string;
  accountIntegrationId: string;
  projectIntegrationId: string;
  /**
   * Post a member's thread mention, write the coordinator program for the task
   * it creates while the runtime is disconnected, then reconnect to start it.
   */
  startThread: (input: {
    text: string;
    program: (task: BehavioralTask) => AgentProgram;
    handle?: string;
    prepare?: (task: BehavioralTask) => Promise<void>;
  }) => Promise<SlackThreadTask>;
  cardPass: () => Promise<void>;
  cardState: (taskId: string) => Promise<SlackCardState>;
  coreState: (taskId: string) => Promise<SlackCoreState>;
  ageDmTime: (
    group: { rootDeliveryId: string; expectedGeneration: number },
    mode: Extract<
      RouterInputs["e2e"]["ageSlackDmFixtureTime"],
      { expectedGeneration: number }
    >["mode"],
  ) => Promise<RouterOutputs["e2e"]["ageSlackDmFixtureTime"]>;

  control: (taskId: string, targetId: string, kind: string) => Promise<CoreControl>;
  pressCore: (
    control: CoreControl,
    overrides?: { user?: string; threadTs?: string },
  ) => Promise<() => Promise<void>>;
  submitFeedback: (taskId: string, feedback: string) => Promise<() => Promise<void>>;
  reply: (channel: string, threadTs: string, text: string) => Promise<void>;
  /** Card passes until the attempt's card is posted; returns the card and its message. */
  postedCard: (
    taskId: string,
    attemptId: string,
  ) => Promise<{ card: SlackResultCardRef; message: SlackCardMessage }>;
  /** Card passes until the card's message shows `status`, on the same message. */
  waitForCardStatus: (
    taskId: string,
    card: SlackResultCardRef,
    status: string | RegExp,
  ) => Promise<SlackCardMessage>;
  press: (card: SlackResultCardRef, action: SlackResultCardAction) => Promise<void>;
  /** One mirror sweep at a clock 30 seconds ahead. A document with no pending work is a no-op. */
  sweep: (documentId: string) => Promise<void>;
  mirror: (taskId: string, documentId: string) => Promise<MirrorState>;
  /** The bound Canvas as Slack shows it, its own `canvases.edit` count, and the binding's total fake call counts. */
  canvas: (documentId: string) => Promise<RouterOutputs["e2e"]["getSlackFakeCanvas"]>;
  editCanvas: (documentId: string, edit: SlackCanvasEdit) => Promise<void>;
  canvasEditFault: (
    documentId: string,
    fault?: SlackCanvasEditFault | null,
  ) => Promise<RouterOutputs["e2e"]["slackFakeCanvasEditFault"]>;
  close: () => Promise<void>;
}

export type MirrorState = RouterOutputs["e2e"]["getCanvasMirrorState"];

let threadSequence = 0;

/**
 * Connect a fake Slack workspace to the booted behavioral project, or to
 * `project`: the scenario runtime, an installation bound
 * to the project's Slack workflow, and the scenario user mapped to the
 * workspace member.
 */
export async function connectSlack(
  fixture: BehavioralRuntime,
  input: {
    unique: string;
    workspaceId?: string;
    project?: { projectId: string; workflowId: string };
  },
): Promise<BehavioralSlack> {
  const { client, user } = fixture.seeded;
  const projectId = input.project?.projectId ?? fixture.seeded.projectId;
  if (input.workspaceId && !/^[TE][A-Z0-9]{8,12}$/.test(input.workspaceId))
    throw new Error("Canonical Slack fixture workspace id required");
  const team =
    input.workspaceId ?? `T${input.unique.replaceAll("-", "").toUpperCase()}`.slice(0, 20);
  const workspace: SlackSigningWorkspace = {
    signingSecret: `behavioral-slack-${input.unique}`,
    team,
    channel: "C0BEHAVIOR",
    bot: "U0BEHAVBOT",
    human: "U0BEHAVHUMAN",
    appId: "A0BEHAVIOR",
  };
  await client.e2e.setHealthOriginOverride.mutate({ accountId: user.accountId, mode: "healthy" });
  const integration = await client.e2e.seedSlackIntegration.mutate({
    projectId,
    runtimeId: fixture.runtimeId,
    workflowId:
      input.project?.workflowId ??
      fixture.seeded.workflowIds[SLACK_WORKFLOW] ??
      fixture.seeded.workflowId,
    externalWorkspaceId: team,
    botToken: `xoxb-behavioral-${input.unique}`,
    signingSecret: workspace.signingSecret,
    botUserId: workspace.bot,
    visualFixture: { healthStatus: "healthy", healthCheckedAt: new Date().toISOString() },
  });
  await client.e2e.seedIntegrationRoutingLoops.mutate({
    projectId,
    integrationId: integration.id,
  });
  const self = await client.user.getSelf.query();
  if (!self) throw new Error("Slack member missing");
  await client.directory.mapIdentity.mutate({
    accountIntegrationId: integration.accountIntegrationId,
    externalUserId: workspace.human,
    userId: self.id,
  });
  await client.e2e.resetSlackFake.mutate({ projectId, integrationId: integration.id });
  await client.e2e.setSlackFakeChannelMembers.mutate({
    projectId,
    integrationId: integration.id,
    channel: workspace.channel,
    members: [workspace.bot, workspace.human],
  });
  const known = new Set<string>();
  type HumanMessage = RouterInputs["e2e"]["setSlackFakeThread"]["messages"][number];
  const transcripts = new Map<string, HumanMessage[]>();
  const transcriptWrites = new Map<string, Promise<void>>();
  const appendHumanMessage = (channelId: string, rootTs: string, message: HumanMessage) => {
    const key = JSON.stringify([channelId, rootTs]);
    const messages = [...(transcripts.get(key) ?? []), message];
    if (messages.length > 200) throw new Error("Slack provider transcript exceeds fixture bound");
    transcripts.set(key, messages);
    // Per-root serialization prevents an older provider snapshot winning a concurrent write.
    const write = (transcriptWrites.get(key) ?? Promise.resolve()).then(() =>
      client.e2e.setSlackFakeThread
        .mutate({
          projectId,
          integrationId: integration.id,
          channelId,
          rootTs,
          messages,
        })
        .then(() => undefined),
    );
    transcriptWrites.set(key, write);
    return write;
  };
  const signed = await playwrightRequest.newContext({ baseURL: e2eBaseURL() });
  const cardState = (taskId: string) =>
    client.e2e.getSlackResultCardState.query({
      projectId,
      taskId,
      integrationId: integration.id,
    });
  const cardPass = async () => {
    await client.e2e.runSlackDueWorkLane.mutate({
      projectId,
      lane: "slack-result-card-projection-refresh",
      limit: 32,
    });
    await client.e2e.runSlackResultCardPass.mutate({ projectId, limit: 32 });
  };
  const coreState = (taskId: string) =>
    client.e2e.getSlackCoreRenderedControls.query({
      projectId,
      taskId,
      integrationId: integration.id,
    });
  const send = async (payload: object) => {
    await postSlackInteractivity(signed, workspace, integration.accountIntegrationId, payload);
  };
  const messageOf = (state: SlackCardState, cardId: string) => {
    const message = state.messages.find((candidate) => candidate.entity?.externalRefId === cardId);
    if (!message) throw new Error(`No Slack message for card ${cardId}: ${JSON.stringify(state)}`);
    return message;
  };

  return {
    workspace,
    projectId,
    runtimeId: fixture.runtimeId,
    accountIntegrationId: integration.accountIntegrationId,
    projectIntegrationId: integration.id,
    startThread: async ({ text, program, prepare, handle = "coordinator" }) => {
      const sequence = ++threadSequence;
      const seconds = 1_930_000_000 + (Math.floor(Date.now() / 1000) % 1_000_000);
      const threadTs = `${String(seconds)}.${String(sequence).padStart(4, "0")}00`;
      if (fixture.providerBridge) fixture.holdRoutedSpawns();
      else await fixture.shutdownRuntime();
      await appendHumanMessage(workspace.channel, threadTs, {
        ts: threadTs,
        userId: workspace.human,
        text,
      });
      await postSignedSlack(
        signed,
        workspace,
        integration.accountIntegrationId,
        "events",
        slackMentionEventBody(workspace, {
          eventId: `Ev-behavioral-${input.unique}-${String(sequence)}`,
          threadTs,
          eventTs: threadTs,
          text,
        }),
      );
      let taskId = "";
      try {
        await expect
          .poll(
            async () => {
              const rows = await client.task.list.query({
                projectId,
                kinds: ["collab"],
              });
              taskId = rows.find((row) => !known.has(row.id))?.id ?? "";
              return taskId;
            },
            { timeout: SLACK_UI_TIMEOUT },
          )
          .not.toBe("");
      } catch (error) {
        const routing = await client.e2e.getSlackPublicIngressFixtureState.query({
          projectId,
          integrationId: integration.id,
          channel: workspace.channel,
          threadTs,
        });
        throw new Error(
          `Public thread admission did not create a task: ${JSON.stringify(routing)}`,
          { cause: error },
        );
      }
      known.add(taskId);
      const snapshot = await client.task.snapshot.query({ projectId, taskId });
      if (!snapshot) throw new Error("Slack task snapshot missing");
      const task = { id: taskId, slug: snapshot.task.slug, number: snapshot.task.number };
      await prepare?.(task);
      await fixture.program(handle, program(task), task);
      if (fixture.providerBridge) fixture.releaseRoutedSpawns();
      else {
        await fixture.restartRuntime();
        await client.e2e.runRoutedTaskAutoStart.mutate({ projectId });
      }
      return { ...task, threadTs };
    },
    cardPass,
    cardState,
    coreState,
    ageDmTime: async (group, mode) => {
      let aged: RouterOutputs["e2e"]["ageSlackDmFixtureTime"] | undefined;
      // A scheduler pass can hold a member's claim briefly; aging waits it out.
      await expect
        .poll(
          async () => {
            try {
              aged = await client.e2e.ageSlackDmFixtureTime.mutate({
                projectId,
                integrationId: integration.id,
                ...group,
                mode,
              });
              return "aged";
            } catch (error) {
              if (isTRPCClientError(error) && error.message === "DM fixture work is leased")
                return "leased";
              throw error;
            }
          },
          { timeout: 20_000 },
        )
        .toBe("aged");
      if (!aged) throw new Error("DM fixture aging returned nothing");
      return aged;
    },
    control: async (taskId, targetId, kind) => {
      const state = await coreState(taskId);
      const projection = state.projections.find((row) => row.id === targetId);
      const offer = state.offers.find((row) => row.id === targetId);
      const root = state.rootControls.find((row) => row.id === targetId);
      const target = projection ?? offer ?? root;
      const control = target?.controls.find((row) => row.actionId === `unc_capability:${kind}`);
      const channelId = projection?.channelId ?? offer?.sourceChannelId ?? root?.sourceChannelId;
      const channel = state.channels.find((row) => row.id === channelId);
      if (
        !control ||
        !target?.messageTs ||
        typeof channel?.coordinates.channel !== "string" ||
        typeof channel.coordinates.thread_ts !== "string"
      )
        throw new Error(`Rendered control unavailable: ${kind} ${JSON.stringify(state)}`);
      return {
        ...control,
        channel: channel.coordinates.channel,
        messageTs: target.messageTs,
        threadTs: channel.coordinates.thread_ts,
      };
    },
    pressCore: async (control, overrides = {}) => {
      threadSequence += 1;
      const payload = {
        type: "block_actions",
        team: { id: workspace.team },
        user: { id: overrides.user ?? workspace.human },
        api_app_id: workspace.appId,
        trigger_id: `e2e:${self.id}:${threadSequence}`,
        channel: { id: control.channel },
        message: { ts: control.messageTs, thread_ts: overrides.threadTs ?? control.threadTs },
        actions: [
          {
            type: "button",
            action_id: control.actionId,
            value: control.value,
            action_ts: `${Math.floor(Date.now() / 1000)}.${String(threadSequence).padStart(6, "0")}`,
          },
        ],
      };
      await send(payload);
      return () => send(payload);
    },
    submitFeedback: async (taskId, feedback) => {
      const modal = (await coreState(taskId)).modals.at(-1);
      if (!modal) throw new Error("Request changes modal was not opened");
      threadSequence += 1;
      const payload = {
        type: "view_submission",
        team: { id: workspace.team },
        user: { id: workspace.human },
        api_app_id: workspace.appId,
        view: {
          id: `V-e2e-${threadSequence}`,
          hash: `h-${threadSequence}`,
          callback_id: modal.callbackId,
          private_metadata: modal.privateMetadata,
          state: {
            values: { feedback: { feedback: { type: "plain_text_input", value: feedback } } },
          },
        },
      };
      await send(payload);
      return () => send(payload);
    },
    reply: async (channel, threadTs, text) => {
      const sequence = ++threadSequence;
      const ts = `${Math.floor(Date.now() / 1000)}.${String(sequence).padStart(6, "0")}`;
      await appendHumanMessage(channel, threadTs, {
        ts,
        threadTs,
        userId: workspace.human,
        text,
      });
      await postSignedSlack(
        signed,
        workspace,
        integration.accountIntegrationId,
        "events",
        JSON.stringify({
          type: "event_callback",
          team_id: workspace.team,
          api_app_id: workspace.appId,
          event_id: `Ev-reply-${input.unique}-${sequence}`,
          event: {
            type: "message",
            user: workspace.human,
            channel,
            channel_type: channel.startsWith("D") ? "im" : "channel",
            thread_ts: threadTs,
            ts,
            event_ts: ts,
            text,
          },
        }),
      );
    },
    postedCard: async (taskId, attemptId) => {
      let posted: { card: SlackResultCardRef; message: SlackCardMessage } | undefined;
      await expect
        .poll(
          async () => {
            await cardPass();
            const state = await cardState(taskId);
            const card = state.cards.find((candidate) => candidate.attemptId === attemptId);
            if (!card?.messageTs) return false;
            posted = { card, message: messageOf(state, card.id) };
            return true;
          },
          { timeout: SLACK_UI_TIMEOUT },
        )
        .toBe(true);
      if (!posted) throw new Error("Card was not posted");
      return posted;
    },
    waitForCardStatus: async (taskId, card, status) => {
      let message: SlackCardMessage | undefined;
      const shown = expect.poll(
        async () => {
          await cardPass();
          message = messageOf(await cardState(taskId), card.id);
          return message.entity?.status ?? "";
        },
        { timeout: SLACK_UI_TIMEOUT },
      );
      await (typeof status === "string" ? shown.toBe(status) : shown.toMatch(status));
      if (!message) throw new Error("Card message missing");
      expect(message.ts).toBe(card.messageTs);
      return message;
    },
    press: async (card, action) => {
      threadSequence += 1;
      await postSlackInteractivity(
        signed,
        workspace,
        integration.accountIntegrationId,
        cardActionPayload(workspace, {
          card,
          action,
          triggerId: `behavioral-${input.unique}-${String(threadSequence)}`,
        }),
      );
    },
    sweep: async (documentId) => {
      // Advance the production core demand/import/binding jobs, not fixture state.
      for (const lane of [
        "slack-canvas-import",
        "slack-canvas-sync-drain",
        "slack-canvas-binding-work",
        "slack-canvas-pull",
      ] as const) {
        await client.e2e.runSlackDueWorkLane.mutate({ projectId, lane, limit: 8 });
      }
      try {
        await client.e2e.runCanvasMirrorSweep.mutate({
          projectId,
          documentId,
          now: new Date(Date.now() + 30_000).toISOString(),
        });
      } catch (error) {
        const code = isTRPCClientError(error) ? error.data?.code : undefined;
        if (code !== "PRECONDITION_FAILED" && code !== "CONFLICT") throw error;
      }
    },
    mirror: (taskId, documentId) =>
      client.e2e.getCanvasMirrorState.query({
        projectId,
        taskId,
        documentId,
        integrationId: integration.id,
      }),
    canvas: (documentId) => client.e2e.getSlackFakeCanvas.query({ projectId, documentId }),
    editCanvas: async (documentId, edit) => {
      await client.e2e.editSlackFakeCanvas.mutate({ projectId, documentId, edit });
    },
    canvasEditFault: (documentId, fault) =>
      client.e2e.slackFakeCanvasEditFault.mutate({
        projectId,
        documentId,
        ...(fault === undefined ? {} : { fault }),
      }),
    close: async () => {
      try {
        await signed.dispose();
      } finally {
        await client.e2e.setHealthOriginOverride.mutate({
          accountId: user.accountId,
          mode: "reset",
        });
      }
    },
  };
}

function e2eBaseURL(): string {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Playwright baseURL is not set");
  return value;
}

export async function bootCanvasMerge(fixture: BehavioralRuntime) {
  const { client, projectId } = fixture.seeded;
  const { provider } = fixture;
  if (!provider) throw new Error("Canvas merge requires Fake GitLab");
  const hooks = createGitLabWebhooks({ provider, baseURL: e2eBaseURL() });
  await fixture.boot({
    deferNavigation: true,
    // afterConnect waits for hook dispatch readiness, including startup maintenance.
    afterConnect: async () => {
      await hooks.ensureRegistered(client, projectId);
    },
  });
  return { provider, hooks };
}

export const SLACK_WORKFLOW = "Slack-threads";

const SLACK_ROLE = {
  name: "Slack-coordinator",
  description: "Answers Slack threads",
  systemPrompt: SLACK_THREAD_PROMPT,
  adapter: "opencode",
  model: "fake/scripted",
} as const;

/**
 * A project whose collab workflow answers Slack threads. Without `provider`
 * it is repo-less and seeds no task. With one it is the repository scenario,
 * whose seeded code task skips plan approval and validation.
 */
export function slackScenario(
  unique: string,
  provider?: FakeGitLabProvider,
): BehavioralScenarioSpec {
  const slackWorkflow = {
    name: SLACK_WORKFLOW,
    coordinatorRole: SLACK_ROLE.name,
    roleNames: [],
    isCollabWorkflow: true,
  };
  const base = behavioralScenario(unique, provider);
  if (!provider) return { ...base, roles: [SLACK_ROLE], workflow: slackWorkflow, tasks: [] };
  return {
    ...base,
    roles: [...base.roles, SLACK_ROLE],
    extraWorkflows: [slackWorkflow],
    tasks: base.tasks.map((task) => ({
      ...task,
      requirePlanApproval: false,
      validationEffort: "off" as const,
    })),
  };
}

/** The card's per-document line, read off its Work Object description. */
export function documentLine(message: SlackCardMessage, title: string): string {
  return (message.entity?.description ?? "").split("\n").find((line) => line.includes(title)) ?? "";
}

/** Publication proof precedes delivery of the card's immutable Published render. */
export async function waitForPublishedResultCard(
  slack: Pick<BehavioralSlack, "sweep" | "cardPass" | "cardState">,
  input: { taskId: string; documentId: string; cardId: string; title: string },
) {
  const observe = async () => {
    await slack.sweep(input.documentId);
    await slack.cardPass();
    const state = await slack.cardState(input.taskId);
    const card = state.cards.find((row) => row.id === input.cardId);
    if (!card) return false;
    if (card.state === "failed")
      throw new Error(`Published Result card delivery failed: ${card.failureCode ?? "unknown"}`);
    const message = state.messages.find(
      (row) =>
        row.entity?.externalRefId === input.cardId &&
        row.channel === card.channel &&
        row.ts === card.messageTs &&
        row.threadTs === card.thread,
    );
    return Boolean(
      card.state === "posted" &&
      card.pendingOp === null &&
      card.sentRevision === card.desiredRevision &&
      message &&
      documentLine(message, input.title).includes("Published to Canvas"),
    );
  };
  await expect.poll(observe, { timeout: 90_000, intervals: [1_000] }).toBe(true);
}

/** Wait for the task's newest Result attempt and its posted card. */
export async function submittedAttempt(slack: BehavioralSlack, taskId: string, count = 1) {
  await expect
    .poll(async () => (await slack.cardState(taskId)).attempts.length, {
      timeout: SLACK_UI_TIMEOUT,
    })
    .toBe(count);
  const state = await slack.cardState(taskId);
  const attempt = state.attempts.at(-1);
  if (!attempt) throw new Error("Result attempt missing");
  expect(attempt.state).toBe("submitted");
  const posted = await slack.postedCard(taskId, attempt.id);
  return {
    attemptId: attempt.id,
    items: state.items.filter((item) => item.attemptId === attempt.id),
    card: posted.card,
    message: posted.message,
  };
}

/** A normal Library document, suitable for local proposal review without Canvas binding. */
export async function localDocument(fixture: BehavioralRuntime, title: string, body: string) {
  const { client, projectId } = fixture.seeded;
  const created = await client.document.create.mutate({
    projectId,
    placement: "library",
    title,
    kind: GENERAL_DOCUMENT_KIND_NAME,
    body,
    rationale: "Create the source document for local review.",
  });
  return {
    documentId: created.id,
    documentRef: created.resultRef.replace(/-\d+$/, ""),
    version: created.version,
    revisionId: created.revisionId,
  };
}

/**
 * A second thread names the document and asks for a change. Its coordinator
 * reads the document, proposes `body` on it and submits the proposal. `extend`
 * adds the program's later turns. Returns the task and its posted card.
 */
export async function proposalThread(
  slack: BehavioralSlack,
  input: {
    text: string;
    documentRef: string;
    body: string;
    commandId: string;
    beforeSubmit?: readonly ScriptStep[];
    extend?: (program: ScriptComposer) => ScriptComposer;
    prepare?: (task: BehavioralTask) => Promise<void>;
  },
) {
  const task = await slack.startThread({
    text: input.text,
    prepare: input.prepare,
    program: () =>
      idleReplies(
        (input.extend ?? ((program) => program))(
          script().turn(
            readsDocument(input.documentRef),
            proposesDocument({
              ref: bagRef("document.ref"),
              body: input.body,
              rationale: "Make the change the thread asked for.",
            }),
            ...(input.beforeSubmit ?? []),
            submitsResult({
              command_id: input.commandId,
              summary: "Makes the change the thread asked for.",
              include: [bagRef("proposal.result_ref")],
            }),
          ),
        ),
      )
        .onEach(DOCUMENT_UPDATED_NOTICE, responds("The thread's document changed."))
        .build(),
  });
  return { task, ...(await submittedAttempt(slack, task.id)) };
}

/**
 * A thread asks for a Canvas. Its coordinator writes a canvas-kind document
 * directly, mirror sweeps run until Slack has it, and the member moves it to
 * the Library. Returns the thread task and the promoted document.
 */
export async function liveCanvasDocument(
  fixture: BehavioralRuntime,
  slack: BehavioralSlack,
  input: { title: string; paragraphs: readonly string[] },
) {
  const { client, projectId } = fixture.seeded;
  const task = await slack.startThread({
    text: `Start a ${input.title.toLowerCase()} Canvas.`,
    program: () =>
      idleReplies(
        script().turn(
          callsTool(
            "create_document",
            {
              title: input.title,
              kind: CANVAS_DOCUMENT_KIND_NAME,
              body: input.paragraphs.join("\n\n"),
              rationale: "Start the Canvas the thread asked for.",
            },
            { saveAs: "created" },
          ),
        ),
      )
        .onEach(DOCUMENT_UPDATED_NOTICE, responds("The thread's Canvas changed."))
        .build(),
  });
  let documentId = "";
  await expect
    .poll(
      async () => {
        const listed = await client.document.list.query({
          projectId,
          taskId: task.id,
          placement: "task",
        });
        documentId = listed.items.find((item) => item.title === input.title)?.id ?? "";
        return documentId;
      },
      { timeout: SLACK_UI_TIMEOUT },
    )
    .not.toBe("");
  await expect
    .poll(
      async () => {
        await slack.sweep(documentId);
        const state = await slack.mirror(task.id, documentId);
        return state.hasCanvas && state.mirroredVersion === 1;
      },
      { timeout: 90_000, intervals: [1_000] },
    )
    .toBe(true);
  const canvas = await slack.canvas(documentId);
  expect(canvas.blocks).toEqual(input.paragraphs);
  const promoted = await client.document.promote.mutate({
    projectId,
    documentId,
    version: 1,
    rationale: "Keep the Canvas in the Library.",
  });
  expect(promoted.placement).toBe("library");
  // Promotion writes a new revision; the mirror observes it before a proposal can apply.
  await expect
    .poll(
      async () => {
        await slack.sweep(documentId);
        return (await slack.mirror(task.id, documentId)).mirroredVersion;
      },
      { timeout: 90_000, intervals: [1_000] },
    )
    .toBe(promoted.version);
  expect((await slack.canvas(documentId)).blocks).toEqual(input.paragraphs);
  return {
    task,
    documentId,
    documentRef: promoted.resultRef.replace(/-\d+$/, ""),
    revisionId: promoted.revisionId,
    version: promoted.version,
  };
}

export interface DevTarget {
  name: string;
  projectId: string;
  workflowId: string;
  runtimeId: string;
  provider: FakeGitLabProvider;
  hooks: ReturnType<typeof createGitLabWebhooks>;
}

/**
 * Three projects on the scenario runtime for a conversation-to-code handoff:
 * a repo-less hub whose collab workflow answers Slack threads, the seeded
 * repository project as the backend, and a frontend repository project on
 * `fixture.extraProviders[0]`. Each target shares the runtime, and the hub
 * links to both.
 */
export async function slackHub(fixture: BehavioralRuntime, unique: string) {
  const { client, user } = fixture.seeded;
  const provider = fixture.provider;
  const frontendProvider = fixture.extraProviders[0];
  if (!provider || !frontendProvider) throw new Error("slackHub needs two fake GitLab providers");
  const baseURL = e2eBaseURL();
  const slugSuffix = unique.slice(-12);
  const hub = await client.projectRemotes.createForAccount.mutate({
    accountId: user.accountId,
    slug: `hub-${slugSuffix}`,
  });
  const hubRole = await client.role.create.mutate({
    projectId: hub.id,
    name: SLACK_ROLE.name,
    description: SLACK_ROLE.description,
    systemPrompt: SLACK_ROLE.systemPrompt,
    agent: { type: SLACK_ROLE.adapter, model: SLACK_ROLE.model },
  });
  if (!hubRole) throw new Error("Hub role was not created");
  const hubWorkflow = await client.workflow.create.mutate({
    projectId: hub.id,
    name: SLACK_WORKFLOW,
    coordinatorRoleId: hubRole.id,
    roleIds: [],
    isCollabWorkflow: true,
  });
  if (!hubWorkflow) throw new Error("Hub workflow was not created");

  const frontend = await client.e2e.seedRepositoryProject.mutate({
    accountId: user.accountId,
    slug: `frontend-${slugSuffix}`,
    repo: {
      repoUrl: frontendProvider.repoUrl,
      defaultBranch: "main",
      gitProvider: "gitlab",
      forgeRepoId: "1",
      gitToken: "loopback-fixture-token",
    },
  });
  const frontendRole = await client.role.create.mutate({
    projectId: frontend.id,
    name: "Coordinator",
    description: "Builds the frontend",
    systemPrompt: "Coordinate the scripted task.",
    agent: { type: "opencode", model: "fake/scripted" },
  });
  if (!frontendRole) throw new Error("Frontend role was not created");
  const frontendWorkflow = await client.workflow.create.mutate({
    projectId: frontend.id,
    name: "Frontend-workflow",
    coordinatorRoleId: frontendRole.id,
    roleIds: [],
  });
  if (!frontendWorkflow) throw new Error("Frontend workflow was not created");

  const target = async (
    name: string,
    projectId: string,
    workflowId: string,
    targetProvider: FakeGitLabProvider,
  ): Promise<DevTarget> => {
    await client.project.addLink.mutate({ projectId: hub.id, targetProjectId: projectId });
    const hooks = createGitLabWebhooks({ provider: targetProvider, baseURL });
    await hooks.ensureRegistered(client, projectId);
    return {
      name,
      projectId,
      workflowId,
      runtimeId: fixture.runtimeId,
      provider: targetProvider,
      hooks,
    };
  };
  return {
    hub: { projectId: hub.id, workflowId: hubWorkflow.id },
    backend: await target("Backend", fixture.seeded.projectId, fixture.seeded.workflowId, provider),
    frontend: await target("Frontend", frontend.id, frontendWorkflow.id, frontendProvider),
  };
}
