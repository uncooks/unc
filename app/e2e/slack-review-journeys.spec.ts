import { slackCardCompletion } from "../tests/helpers/slack-card-completion";
import { type SlackCardCompletionTarget } from "../tests/helpers/slack-card-completion";
import { writeFile } from "node:fs/promises";
import {
  SlackCanvasPublicationHarness,
  selectPublication,
} from "./helpers/slack-canvas-publication";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { SLACK_REVIEW_EXPIRED_COPY } from "@/components/slack-review-embed-message";
import { CANVAS_DOCUMENT_KIND_NAME, GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { cspNonce, cspViolations, inlineNonces, recordCspViolations } from "./helpers/embed-csp";
import { gotoResolved } from "./helpers/nav";
import { postSlackInteractivity } from "./helpers/slack-signed";
import {
  e2eOrigin as origin,
  screenshotPath,
  SLACK_RESULT_UI_TIMEOUT as UI_TIMEOUT,
  SlackResultTaskHarness,
  type SendInputCommand,
  type SlackResultCardRef,
  type SubmittedSlackResultTask,
} from "./helpers/slack-result-task";

/**
 * End-to-end document review journeys on the Slack fake: Canvas documents
 * written directly, proposals reviewed through Result
 * cards, the details panel and its embed, card buttons, the Reject modal,
 * invalidation, a change notice whose card counts run from the proposal's
 * base, Canvas publication, the web decisions on a Slack task, and a Canvas
 * revision item whose card counts run from the revision the thread attached.
 * The test calls the MCP tools as the agent; the fake runtime stands in for
 * the agent processes.
 */

const CHANNEL = "C0JOURNEYS";
const HUMAN = "U0JRNYMEMBR";
/** In the workspace, never mapped to a unc member. */
const GUEST = "U0JOURNEYSGUEST";
const CARD_STATUS = {
  ready: "Ready for review",
  changesRequested: "Changes requested",
  /** An accepted card's status names its acceptor. */
  accepted: /^Accepted by \S/,
} as const;

type CardState = Awaited<ReturnType<SlackResultTaskHarness["cardState"]>>;
type CardMessage = CardState["messages"][number];
type CardRow = CardState["cards"][number];

test.describe("Slack document review journeys", () => {
  test.describe.configure({ mode: "serial", timeout: 240_000 });

  const harness = new SlackResultTaskHarness({
    slug: "slack-journeys",
    signingSecret: "e2e-slack-review-journeys-signing-secret",
    team: "T0JOURNEYS",
    channel: CHANNEL,
    bot: "U0JOURNEYSBOT",
    human: HUMAN,
    appId: "A0JOURNEYS",
    pidBase: 5950,
  });
  const canvas = new SlackCanvasPublicationHarness(harness);
  /** Project ref parsed from the release checklist proposal. */
  let projectRef = "";
  /** Journey 1's Canvas document, at the revision journey 1 last wrote. */
  let incidentCanvas = { id: "", revisionRef: "" };
  /** Journey 2's accepted Library document, which journey 9's thread revises. */
  let releaseChecklistId = "";
  let triggerSequence = 0;

  test.afterAll(async () => {
    await harness.close();
  });

  async function expectDocumentReadRef(agentId: string, revisionRef: string): Promise<void> {
    const assignment = await harness.runtime.waitForCommand(
      (command): command is SendInputCommand =>
        command.type === "SendInput" && command.agentId === agentId,
    );
    expect(assignment.text).toContain(`- Read ${revisionRef} for the attached document.`);
    expect(assignment.text).not.toContain("file://");
  }

  async function cardPass(): Promise<void> {
    await canvas.cardPass();
  }

  function messageOf(state: CardState, cardId: string): CardMessage {
    const message = state.messages.find((candidate) => candidate.entity?.externalRefId === cardId);
    if (!message) throw new Error(`No Slack message for card ${cardId}: ${JSON.stringify(state)}`);
    return message;
  }

  function cardRef(state: CardState, attemptId: string): CardRow {
    const card = state.cards.find((candidate) => candidate.attemptId === attemptId);
    if (!card?.messageTs)
      throw new Error(`Card of ${attemptId} not posted: ${JSON.stringify(state)}`);
    return card;
  }

  /** Run a card pass, then return the attempt's posted card and its message. */
  async function passAndRead(taskId: string, attemptId: string) {
    const baseline = await harness.cardState(taskId);
    const own = baseline.cards.filter((card) => card.attemptId === attemptId);
    expect(own, "one exact submitted card").toHaveLength(1);
    const initial = own[0];
    if (!initial?.channel) throw new Error("Submitted card has no exact channel");
    const expected: SlackCardCompletionTarget = {
      projectId: harness.projectId,
      taskId,
      attemptId,
      projectionId: initial.id,
      channelId: initial.frozenTaskRefId,
      generation: initial.desiredRevision,
      channel: initial.channel,
      thread: initial.thread,
      messageTs: initial.messageTs,
    };
    const counts = await canvas.cardPass();
    let state = baseline;
    try {
      await expect
        .poll(
          async () => {
            state = await harness.cardState(taskId);
            const outcome = slackCardCompletion(expected, state.deliveryEvidence, state.messages);
            if (outcome !== "ready") return outcome;
            const sample = state.cards.find((card) => card.id === expected.projectionId);
            if (
              !sample ||
              sample.attemptId !== expected.attemptId ||
              sample.desiredRevision !== expected.generation ||
              sample.frozenTaskRefId !== expected.channelId ||
              sample.channel !== expected.channel ||
              sample.thread !== expected.thread
            )
              return "invalid";
            // Both allowlisted reads must observe settlement, not opposite sides of its commit.
            return sample.state === "posted" &&
              sample.pendingOp === null &&
              sample.failureCode === null &&
              sample.sentRevision === expected.generation &&
              sample.messageTs !== null
              ? "ready"
              : "pending";
          },
          { message: `exact card completion ${JSON.stringify({ expected, counts })}` },
        )
        .not.toBe("pending");
    } catch (error) {
      throw new Error(
        `Exact card did not settle: ${JSON.stringify({
          expected,
          counts,
          evidence: state.deliveryEvidence,
          fakeSlack: state.fakeSlack,
          messages: state.messages.map((message) => ({
            channel: message.channel,
            ts: message.ts,
            threadTs: message.threadTs,
            op: message.op,
            updates: message.updates,
            externalRefId: message.entity?.externalRefId,
          })),
        })}`,
        { cause: error },
      );
    }
    expect(
      slackCardCompletion(expected, state.deliveryEvidence, state.messages),
      JSON.stringify({ expected, counts, evidence: state.deliveryEvidence }),
    ).toBe("ready");
    const card = cardRef(state, attemptId);
    expect(card.id).toBe(expected.projectionId);
    expect(card.desiredRevision).toBe(expected.generation);
    const message = messageOf(state, card.id);
    expect(card).toMatchObject({ state: "posted", pendingOp: null, failureCode: null });
    expect(card.sentRevision).toBe(card.desiredRevision);
    return { state, card, message };
  }

  /** Card passes until the card's message shows `status`, on the same message. */
  async function expectCardStatus(
    taskId: string,
    card: SlackResultCardRef,
    status: string | RegExp,
  ): Promise<CardMessage> {
    let message: CardMessage | undefined;
    const shown = expect.poll(
      async () => {
        await cardPass();
        message = messageOf(await harness.cardState(taskId), card.id);
        return message.entity?.status ?? "";
      },
      { timeout: UI_TIMEOUT },
    );
    await (typeof status === "string" ? shown.toBe(status) : shown.toMatch(status));
    if (!message) throw new Error("Card message missing");
    expect(message.ts).toBe(card.messageTs);
    return message;
  }

  async function attemptState(taskId: string, attemptId: string) {
    return (await harness.cardState(taskId)).attempts.find((attempt) => attempt.id === attemptId)
      ?.state;
  }

  async function sweep(documentId: string): Promise<void> {
    await canvas.sweep(documentId);
  }

  /** The card's per-document line, read off its Work Object description. */
  function documentLine(message: CardMessage, title: string): string {
    const line = (message.entity?.description ?? "")
      .split("\n")
      .find((candidate) => candidate.includes(title.replaceAll(" ", " ")));
    return line ?? "";
  }

  /**
   * Mirror sweeps and card passes until the card's line for the document
   * shows the publish label. Returns every label seen, in order.
   */
  async function publishUntil(
    taskId: string,
    card: SlackResultCardRef,
    documentId: string,
    label: string,
  ): Promise<string[]> {
    const title = (
      await harness.client.document.get.query({ projectId: harness.projectId, documentId })
    ).title;
    const seen: string[] = [];
    try {
      await expect
        .poll(
          async () => {
            await cardPass();
            const message = messageOf(await harness.cardState(taskId), card.id);
            const description = documentLine(message, title);
            const current =
              ["Publishing to Canvas", "Published to Canvas", "Canvas publish failed"].find(
                (candidate) => description.includes(candidate),
              ) ?? "";
            if (seen.at(-1) !== current) seen.push(current);
            if (current !== label) await sweep(documentId);
            return current;
          },
          { timeout: 90_000, intervals: [1_000] },
        )
        .toBe(label);
    } catch (error) {
      const diagnostic = screenshotPath("canvas-publication-state.json");
      await writeFile(
        diagnostic,
        JSON.stringify(
          {
            seen,
            mirror: await canvas.mirror(taskId, documentId),
            core: await canvas.core(taskId),
            card: messageOf(await harness.cardState(taskId), card.id),
          },
          null,
          2,
        ),
      );
      await test.info().attach("canvas-publication-state", {
        contentType: "application/json",
        path: diagnostic,
      });
      throw error;
    }
    return seen;
  }

  async function libraryIds(): Promise<string[]> {
    const library = await harness.client.document.list.query({
      projectId: harness.projectId,
      placement: "library",
    });
    return library.items.map((item) => item.id);
  }

  async function primaryDocumentId(taskId: string, attemptId: string): Promise<string> {
    const state = await harness.cardState(taskId);
    const documentId = state.items.find(
      (item) => item.attemptId === attemptId && item.role === "primary",
    )?.documentId;
    if (!documentId) throw new Error(`Attempt has no primary document: ${JSON.stringify(state)}`);
    return documentId;
  }

  const coreState = (taskId: string) =>
    harness.client.e2e.getSlackCoreRenderedControls.query({
      projectId: harness.projectId,
      taskId,
      integrationId: harness.projectIntegrationId,
    });

  async function pressCoreCard(
    request: APIRequestContext,
    taskId: string,
    card: SlackResultCardRef,
    kind: "result.accept" | "result.request_changes_open",
  ) {
    const state = await coreState(taskId);
    const projection = state.projections.find((row) => row.id === card.id);
    const control = projection?.controls.find((row) => row.actionId === `unc_capability:${kind}`);
    if (!control) throw new Error(`Rendered card control missing: ${kind}`);
    const self = await harness.client.user.getSelf.query();
    if (!self) throw new Error("Fixture user missing");
    await postSlackInteractivity(request, harness.workspace, harness.accountIntegrationId, {
      type: "block_actions",
      team: { id: harness.workspace.team },
      user: { id: HUMAN },
      api_app_id: harness.workspace.appId,
      trigger_id: `e2e:${self.id}:${nextTrigger()}`,
      channel: { id: card.channel },
      message: { ts: card.messageTs, thread_ts: card.thread },
      actions: [
        {
          type: "button",
          action_id: control.actionId,
          value: control.value,
          action_ts: `${Math.floor(Date.now() / 1000)}.${String(triggerSequence).padStart(6, "0")}`,
        },
      ],
    });
  }

  async function submitCoreFeedback(request: APIRequestContext, taskId: string, feedback: string) {
    const modal = (await coreState(taskId)).modals.at(-1);
    if (!modal) throw new Error("Request changes modal missing");
    await postSlackInteractivity(request, harness.workspace, harness.accountIntegrationId, {
      type: "view_submission",
      team: { id: harness.workspace.team },
      user: { id: HUMAN },
      api_app_id: harness.workspace.appId,
      view: {
        id: nextTrigger(),
        hash: `journeys-${String(triggerSequence)}`,
        callback_id: modal.callbackId,
        private_metadata: modal.privateMetadata,
        state: {
          values: { feedback: { feedback: { type: "plain_text_input", value: feedback } } },
        },
      },
    });
  }

  function nextTrigger(): string {
    triggerSequence += 1;
    return `journeys-trigger-${String(triggerSequence)}`;
  }

  /** Submit a document Result on a fresh thread and post its card. */
  async function submittedTask(
    request: APIRequestContext,
    key: string,
    threadTs: string,
    text: string,
  ) {
    const taskId = await harness.postSignedTask(request, {
      eventId: `Ev-journeys-${key}`,
      threadTs,
      eventTs: threadTs.replace(/\d{3}$/, "200"),
      text,
    });
    const task = await harness.createAndSubmitDocument(taskId, text, threadTs);
    const posted = await passAndRead(taskId, task.attemptId);
    expect(posted.message).toMatchObject({ threadTs, channel: CHANNEL, ts: posted.card.messageTs });
    const documentId = await primaryDocumentId(taskId, task.attemptId);
    return { task, card: posted.card, message: posted.message, documentId };
  }

  async function openResultDrawer(page: Page, task: SubmittedSlackResultTask, historical = false) {
    await harness.login(page);
    await gotoResolved(page, `${origin()}/api/go/task/${task.id}`);
    if (historical) {
      await page
        .getByRole("button", { name: /^Open Result(?: review)?$/ })
        .last()
        .click();
    } else {
      const target = new URL(page.url());
      target.searchParams.set("result", "1");
      await page.goto(target.toString());
    }
    const resultDialog = page.getByRole("dialog", { name: "Result" });
    await expect(resultDialog).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(resultDialog).toContainText(`Slack Result document ${String(task.number)}`);
    return resultDialog;
  }

  async function waitAccepted(task: SubmittedSlackResultTask): Promise<void> {
    await expect
      .poll(() => attemptState(task.id, task.attemptId), { timeout: UI_TIMEOUT })
      .toBe("accepted");
    await harness.agentExited(task.coordinatorAgentId);
  }

  test("setup connects a Slack workspace with a mapped member and a live runtime", async ({
    page,
    request,
  }) => {
    // Journeys leave their tasks open, so the runtime runs more than one agent.
    await harness.setup(page, request, { agentCapacity: 16 });
  });

  test("2, 3 and 5. a proposal stays out of Slack until submitted; one card goes from Ready for review to Accepted from its rendered control", async ({
    request,
  }) => {
    const threadTs = "1930000200.000100";
    const taskId = await harness.postSignedTask(request, {
      eventId: "Ev-journeys-lifecycle",
      threadTs,
      eventTs: "1930000200.000200",
      text: "Write the release checklist.",
    });
    const { mcp, coordinatorAgentId } = await harness.coordinatorMcp(taskId);
    const before = await harness.cardState(taskId);
    const proposal = await mcp.callToolJson<{ result_ref: string }>("create_document", {
      title: "Release checklist",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Release checklist\n\nTag, build, announce.\n",
      rationale: "Draft the release checklist for review",
    });

    const proposalProjectRef = /^unc:\/\/[^/]+/.exec(proposal.result_ref)?.[0];
    if (!proposalProjectRef)
      throw new Error(`Document proposal ref missing: ${proposal.result_ref}`);
    projectRef = proposalProjectRef;

    // 2. Nothing reaches Slack before submit_result.
    await cardPass();
    const unsubmitted = await harness.cardState(taskId);
    expect(unsubmitted.attempts).toEqual([]);
    expect(unsubmitted.cards).toEqual([]);
    expect(unsubmitted.messages).toEqual([]);
    // Scoped Result messages stay empty while independent status notices may converge.
    expect(unsubmitted.fakeSlack.canvasCreates).toBe(before.fakeSlack.canvasCreates);

    await mcp.callToolText("submit_result", {
      command_id: `journeys-lifecycle-${taskId}`,
      summary: "The release checklist is ready.",
      include: [proposal.result_ref],
    });
    await harness.agentIdle(coordinatorAgentId);
    const submitted = await harness.cardState(taskId);
    const attempt = submitted.attempts.at(-1);
    if (!attempt) throw new Error("Submission recorded no attempt");
    const documentId = await primaryDocumentId(taskId, attempt.id);
    expect((await libraryIds()).includes(documentId)).toBe(false);

    // The rendered controls carry the core capabilities for this exact card.
    const posted = await passAndRead(taskId, attempt.id);
    const card = posted.card;
    expect(posted.message).toMatchObject({ threadTs, ts: card.messageTs });
    expect(posted.message.entity).toMatchObject({
      status: CARD_STATUS.ready,
      primaryActions: [
        {
          text: "Request changes",
          actionId: "unc_capability:result.request_changes_open",
          style: null,
        },
        { text: "Publish", actionId: "unc_capability:result.publish", style: "primary" },
      ],
      overflowActions: [
        { text: "Accept (library only)", actionId: "unc_capability:result.accept", style: null },
      ],
    });
    expect(documentLine(posted.message, "Release checklist")).toContain("created, +3 -0");

    // Accept moves the document to the Library without Canvas publication.
    await pressCoreCard(request, taskId, card, "result.accept");
    await expect
      .poll(() => attemptState(taskId, attempt.id), { timeout: UI_TIMEOUT })
      .toBe("accepted");
    await harness.agentExited(coordinatorAgentId);
    expect(await libraryIds()).toContain(documentId);
    releaseChecklistId = documentId;
    const accepted = await expectCardStatus(taskId, card, CARD_STATUS.accepted);
    expect(accepted.entity).toMatchObject({ primaryActions: [], overflowActions: [] });
    const final = await harness.cardState(taskId);
    expect(final.messages).toHaveLength(1);
    expect(final.messages[0]).toMatchObject({ op: "update", ts: card.messageTs, threadTs });
    expect(final.messages[0]?.updates).toBeGreaterThanOrEqual(1);
    expect(final.cards).toHaveLength(1);
    // A plain accept publishes nothing.
    expect(documentLine(accepted, "Release checklist")).not.toContain("Canvas");
    const plainEvidence = await canvas.mirror(taskId, documentId);
    expect(plainEvidence.publication).toBeNull();
    expect(plainEvidence.fakeSlack.canvasGrantCount).toBe(0);
    expect(plainEvidence.fakeSlack.linkPostCount).toBe(0);
  });

  test("4 and 7. the details panel opens the review for linked members only; Reject works from the embed and from the card", async ({
    page,
    request,
  }) => {
    const threadTs = "1930000400.000100";
    const { task, card } = await submittedTask(
      request,
      "panel",
      threadTs,
      "Write the on-call handover.",
    );
    const taskId = task.id;

    // 4. A linked member's details request mints the embed link.
    const linkedTrigger = await harness.requestDetails(request, {
      taskId,
      card,
      user: HUMAN,
      n: 1,
    });
    let previewPath = "";
    await expect
      .poll(
        async () => {
          const state = await harness.cardState(taskId);
          const answer = state.presentedDetails.find((entry) => entry.triggerId === linkedTrigger);
          previewPath = answer?.previewPath ?? "";
          return answer;
        },
        { timeout: UI_TIMEOUT },
      )
      .toMatchObject({ externalRefId: card.id, errorStatus: null });
    expect(previewPath).toMatch(/^\/embed\/slack\/result\/[A-Za-z0-9_-]{43}$/);

    // An unmapped Slack user gets the link prompt and no review link.
    const guestTrigger = await harness.requestDetails(request, {
      taskId,
      card,
      user: GUEST,
      n: 2,
    });
    await expect
      .poll(
        async () =>
          (await harness.cardState(taskId)).presentedDetails.find(
            (entry) => entry.triggerId === guestTrigger,
          ),
        { timeout: UI_TIMEOUT },
      )
      .toMatchObject({
        externalRefId: null,
        previewPath: null,
        errorStatus: "custom",
        errorTitle: "Link your Slack account",
      });

    // The embed runs without a session and shows the proposal's diff.
    expect(await page.context().cookies()).toEqual([]);
    const response = await page.goto(`${origin()}${previewPath}`);
    expect(response?.status()).toBe(200);
    const status = page.getByTestId("slack-review-status");
    await expect(status).toHaveAttribute("data-status", "ready_for_review", {
      timeout: UI_TIMEOUT,
    });
    const item = page.getByTestId("slack-review-item");
    await expect(item).toContainText(`Slack Result document ${String(task.number)}`);
    await item.getByTestId("slack-review-item-toggle").click();
    await expect(item.getByTestId("slack-review-document-body")).toContainText(
      "Write the on-call handover.",
    );

    // 7a. Reject from the embed with a note.
    const feedback = "Add the escalation path.";
    await page.getByTestId("slack-review-reject").click();
    const rejectPanel = page.getByTestId("slack-review-reject-panel");
    await rejectPanel.getByLabel("What needs to change").fill(feedback);
    const baseline = harness.runtime.commands().length;
    await page.getByTestId("slack-review-reject-send").click();
    await expect(status).toHaveAttribute("data-status", "changes_requested", {
      timeout: UI_TIMEOUT,
    });
    const embedFeedback = await harness.deliverNextInput(task.coordinatorAgentId, baseline);
    expect(embedFeedback.text).toContain(`Additional feedback:\n\n${feedback}`);
    await expectCardStatus(taskId, card, CARD_STATUS.changesRequested);

    // 4. The link expires: the same page now shows the expired copy.
    const { expired } = await harness.client.e2e.expireSlackReviewCapabilities.mutate({
      projectId: harness.projectId,
      taskId,
    });
    expect(expired).toBeGreaterThanOrEqual(1);
    await page.goto(`${origin()}${previewPath}`);
    await expect(page.getByTestId("slack-review-message")).toHaveText(SLACK_REVIEW_EXPIRED_COPY);
    await expect(page.getByTestId("slack-review-status")).toHaveCount(0);

    // 7b. The coordinator resubmits; Reject from the new card's modal.
    const second = await harness.createAndSubmitDocument(
      taskId,
      "The handover names the escalation path now.",
      threadTs,
      { attempt: 2 },
    );
    const resubmitted = await passAndRead(taskId, second.attemptId);
    expect(resubmitted.message).toMatchObject({ threadTs, ts: resubmitted.card.messageTs });
    expect(resubmitted.card.messageTs).not.toBe(card.messageTs);
    const viewsBefore = resubmitted.state.fakeSlack.viewsOpened;
    await pressCoreCard(request, taskId, resubmitted.card, "result.request_changes_open");
    await expect
      .poll(async () => (await harness.cardState(taskId)).fakeSlack.viewsOpened, {
        timeout: UI_TIMEOUT,
      })
      .toBe(viewsBefore + 1);
    // The press only opens the modal.
    expect(await attemptState(taskId, second.attemptId)).toBe("submitted");
    const modalFeedback = "Split the handover by weekday and weekend.";
    const modalBaseline = harness.runtime.commands().length;
    await submitCoreFeedback(request, taskId, modalFeedback);
    const cardFeedback = await harness.deliverNextInput(task.coordinatorAgentId, modalBaseline);
    expect(cardFeedback.text).toContain(modalFeedback);
    expect(await attemptState(taskId, second.attemptId)).toBe("changes_requested");
    await expectCardStatus(taskId, resubmitted.card, CARD_STATUS.changesRequested);
    // The first card keeps its own decision.
    expect(messageOf(await harness.cardState(taskId), card.id).entity?.status).toBe(
      CARD_STATUS.changesRequested,
    );
    await harness.agentIdle(task.coordinatorAgentId);
  });

  test("8. a new proposal during review invalidates the attempt, deletes its card, and the resubmission posts a new card", async ({
    request,
  }) => {
    const threadTs = "1930000800.000100";
    const taskId = await harness.postSignedTask(request, {
      eventId: "Ev-journeys-revision",
      threadTs,
      eventTs: "1930000800.000200",
      text: "Write the deploy runbook.",
    });
    const { mcp, coordinatorAgentId } = await harness.coordinatorMcp(taskId);
    const first = await mcp.callToolJson<{ result_ref: string }>("create_document", {
      title: "Deploy runbook",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Deploy runbook\n\nRoll out region by region.\n",
      rationale: "Draft the deploy runbook",
    });
    await mcp.callToolText("submit_result", {
      command_id: `journeys-revision-${taskId}-1`,
      summary: "The deploy runbook is ready.",
      include: [first.result_ref],
    });
    const submitted = await harness.cardState(taskId);
    const firstAttempt = submitted.attempts.at(-1);
    if (!firstAttempt) throw new Error("Submission recorded no attempt");
    const posted = await passAndRead(taskId, firstAttempt.id);
    expect(posted.message.ts).toBe(posted.card.messageTs);

    const second = await mcp.callToolJson<{ result_ref: string }>("create_document", {
      title: "Rollback runbook",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Rollback runbook\n\nRevert the last region first.\n",
      rationale: "The deploy runbook needs its rollback twin",
    });
    await expect
      .poll(() => attemptState(taskId, firstAttempt.id), { timeout: UI_TIMEOUT })
      .toBe("invalidated");
    // The live outbox dispatcher may hold the deletion's lease, so one pass is no delivery barrier.
    await expect
      .poll(
        async () => {
          await cardPass();
          const state = await harness.cardState(taskId);
          return {
            op: messageOf(state, posted.card.id).op,
            card: state.cards.find((card) => card.id === posted.card.id)?.state,
          };
        },
        { timeout: UI_TIMEOUT },
      )
      .toEqual({ op: "delete", card: "deleted" });
    expect(messageOf(await harness.cardState(taskId), posted.card.id).ts).toBe(
      posted.card.messageTs,
    );

    await mcp.callToolText("submit_result", {
      command_id: `journeys-revision-${taskId}-2`,
      summary: "The deploy and rollback runbooks are ready.",
      include: [first.result_ref, second.result_ref],
    });
    await harness.agentIdle(coordinatorAgentId);
    const resubmitted = await harness.cardState(taskId);
    const secondAttempt = resubmitted.attempts.at(-1);
    if (!secondAttempt || secondAttempt.id === firstAttempt.id) {
      throw new Error(`Resubmission recorded no new attempt: ${JSON.stringify(resubmitted)}`);
    }
    const reposted = await passAndRead(taskId, secondAttempt.id);
    expect(reposted.message).toMatchObject({ threadTs, ts: reposted.card.messageTs });
    expect(reposted.card.messageTs).not.toBe(posted.card.messageTs);
    expect(reposted.message.entity?.status).toBe(CARD_STATUS.ready);
    expect(documentLine(reposted.message, "Deploy runbook")).toContain("created");
    expect(documentLine(reposted.message, "Rollback runbook")).toContain("created");
    const final = await harness.cardState(taskId);
    expect(final.messages).toHaveLength(2);
    expect(final.messages.map((message) => message.entity?.externalRefId).sort()).toEqual(
      [posted.card.id, reposted.card.id].sort(),
    );
  });

  test("14. Accept from the web drawer acts on a Slack task as the card does", async ({
    page,
    request,
  }) => {
    const plain = await submittedTask(
      request,
      "web-accept",
      "1930001400.000100",
      "Write the onboarding guide.",
    );
    const resultDialog = await openResultDrawer(page, plain.task);
    await resultDialog.getByTestId("result-publish-chevron").click();
    await page.getByTestId("result-accept-skip-canvas").click();
    await waitAccepted(plain.task);
    expect(await libraryIds()).toContain(plain.documentId);
    const accepted = await expectCardStatus(plain.task.id, plain.card, CARD_STATUS.accepted);
    expect(accepted.entity).toMatchObject({ primaryActions: [], overflowActions: [] });
    expect(accepted.entity?.description ?? "").not.toContain("Canvas");

    await page.goto("about:blank");
  });

  test("9. a proposal revising an existing document counts its card lines from the proposal base", async ({
    page,
    request,
  }) => {
    expect(releaseChecklistId).not.toBe("");
    const library = await harness.client.document.list.query({
      projectId: harness.projectId,
      placement: "library",
    });
    const release = library.items.find((item) => item.id === releaseChecklistId);
    if (!release)
      throw new Error(`Release checklist not in the Library: ${JSON.stringify(library)}`);
    const documentRef = `${projectRef}/document/${String(release.seq)}`;
    const attachedRef = `${documentRef}-${String(release.version)}`;
    const threadTs = "1930000900.000100";
    const taskId = await harness.postSignedTask(request, {
      eventId: "Ev-journeys-change-notice",
      threadTs,
      eventTs: "1930000900.000200",
      text: `Add an owner and a rollback step to ${documentRef}`,
    });
    const { mcp, coordinatorAgentId } = await harness.coordinatorMcp(taskId);
    const documentAuthority = await harness.client.document.get.query({
      projectId: harness.projectId,
      documentId: releaseChecklistId,
      actingTaskId: taskId,
    });
    expect(documentAuthority.attachment).not.toBeNull();
    await expectDocumentReadRef(coordinatorAgentId, attachedRef);
    // The second edit also replaces a word of the attached revision.
    const base = "# Release checklist\n\nTag, build, announce.\n";
    const reworded = "# Release checklist\n\nTag, build, publish.\n";
    const owner = "Owner: the release manager.";
    // The image is external: the embed draws its alt text and fetches nothing.
    const rollback =
      "Rollback: revert the tag. ![rollback chart](https://img.example.test/rollback.png)";
    // A Slack task revises a non-Canvas document through a proposal; the
    // second edit revises that proposal.
    const firstEdit = await mcp.callToolJson<{ result_ref: string }>("update_document", {
      ref: attachedRef,
      body: `${base}\n${owner}\n`,
      rationale: "Name the release owner",
    });
    const secondEdit = await mcp.callToolJson<{ result_ref: string }>("update_document", {
      ref: firstEdit.result_ref,
      body: `${reworded}\n${owner}\n\n${rollback}\n`,
      rationale: "Add the rollback step",
    });
    await mcp.callToolText("submit_result", {
      command_id: `journeys-change-notice-${taskId}`,
      summary: "The release checklist names its owner and rollback step.",
      include: [secondEdit.result_ref],
    });
    await harness.agentIdle(coordinatorAgentId);
    const submitted = await harness.cardState(taskId);
    const attempt = submitted.attempts.at(-1);
    if (!attempt) throw new Error("Change notice recorded no attempt");
    expect(
      submitted.items
        .filter((item) => item.attemptId === attempt.id)
        .map(({ role, registeredType, documentId }) => ({ role, registeredType, documentId })),
    ).toEqual([
      { role: "primary", registeredType: "document_proposal", documentId: releaseChecklistId },
    ]);
    const posted = await passAndRead(taskId, attempt.id);
    // Proposal card counts run from the proposal's base revision, the attached
    // revision the first edit named, so both edits count.
    expect(documentLine(posted.message, "Release checklist")).toContain("updated, +5 -1");
    expect(posted.message.entity?.status).toBe(CARD_STATUS.ready);

    const minted = await harness.client.e2e.mintSlackReviewCapability.mutate({
      projectId: harness.projectId,
      integrationId: harness.projectIntegrationId,
      taskId,
      slackUserId: HUMAN,
    });
    if (minted.kind !== "minted") throw new Error(`Capability not minted: ${minted.kind}`);
    await recordCspViolations(page);
    const imageRequests: string[] = [];
    page.on("request", (sent) => {
      if (new URL(sent.url()).hostname === "img.example.test") imageRequests.push(sent.url());
    });
    const response = await page.goto(`${origin()}${minted.path}`);
    const nonce = cspNonce(response?.headers()["content-security-policy"] ?? "");
    expect(nonce).not.toBe("");
    const item = page.getByTestId("slack-review-item").filter({ hasText: "Release checklist" });
    await expect(item).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(item.getByTestId("slack-review-document-changes")).toHaveCount(0);

    // Expanded, the edited document shows its changed paragraphs only.
    await item.getByTestId("slack-review-item-toggle").click();
    const diff = item.getByTestId("slack-review-document-diff");
    const inserted = diff.locator('[data-diff="inserted"]');
    await expect(inserted.filter({ hasText: owner })).toHaveCount(1, { timeout: UI_TIMEOUT });
    await expect(inserted.filter({ hasText: "Rollback: revert the tag." })).toHaveCount(1);
    // The reworded paragraph shows the removed word beside its replacement.
    await expect(diff.locator('[data-diff="deleted"]').filter({ hasText: "announce" })).toHaveCount(
      1,
    );
    await expect(inserted.filter({ hasText: "publish" })).toHaveCount(1);
    await expect(diff.getByRole("heading", { name: "Release checklist" })).toHaveCount(0);
    // ProseMirror's own src-less separator image may follow an inline atom.
    await expect(diff.locator("img[src]")).toHaveCount(0);
    await expect(diff.locator(".md-image-alt")).toHaveText("rollback chart");
    await page.setViewportSize({ width: 600, height: 900 });
    await page.screenshot({
      path: screenshotPath("e2465-review-embed-edited-document-600.png"),
      animations: "disabled",
    });

    // Every inline script and style, the diff's included, carries the nonce.
    const tagged = await inlineNonces(page);
    expect(tagged.length).toBeGreaterThan(0);
    for (const element of tagged) expect(element).toEqual({ tag: element.tag, nonce });
    expect(await cspViolations(page)).toEqual([]);
    expect(imageRequests).toEqual([]);
  });

  test("1. a Canvas document is written directly, then mirrored and shared with the thread", async ({
    request,
  }) => {
    const threadTs = "1930000100.000100";
    const taskId = await harness.postSignedTask(request, {
      eventId: "Ev-journeys-canvas",
      threadTs,
      eventTs: "1930000100.000200",
      text: "Start the incident canvas.",
    });
    const { mcp, coordinatorAgentId } = await harness.coordinatorMcp(taskId);
    const created = await mcp.callToolJson<{ result_ref: string }>("create_document", {
      title: "Incident canvas",
      kind: CANVAS_DOCUMENT_KIND_NAME,
      body: "# Incident canvas\n\nStatus: investigating.\n",
      rationale: "Keep the incident notes where the thread can read them",
    });
    expect(created.result_ref).toMatch(/\/document\/\d+-1$/);
    const listed = await harness.client.document.list.query({
      projectId: harness.projectId,
      taskId,
      placement: "task",
    });
    const document = listed.items.find((item) => item.title === "Incident canvas");
    if (!document) throw new Error(`Canvas document not listed: ${JSON.stringify(listed)}`);
    expect(document).toMatchObject({ kind: CANVAS_DOCUMENT_KIND_NAME, placement: "task" });
    const canvasId = document.id;
    projectRef = created.result_ref.replace(/\/document\/\d+-\d+$/, "");

    // A direct write: no proposal, no Result and no card.
    await cardPass();
    const direct = await harness.cardState(taskId);
    expect(direct.attempts).toEqual([]);
    expect(direct.cards).toEqual([]);
    expect(direct.messages).toEqual([]);

    const mirror = () =>
      harness.client.e2e.getCanvasMirrorState.query({
        projectId: harness.projectId,
        taskId,
        documentId: canvasId,
        integrationId: harness.projectIntegrationId,
      });
    await expect
      .poll(
        async () => {
          const state = await mirror();
          if (state.mirroredVersion !== 1 || !state.grantedToSourceChannel) await sweep(canvasId);
          return state;
        },
        { timeout: 90_000, intervals: [1_000] },
      )
      .toMatchObject({
        hasCanvas: true,
        mirroredVersion: 1,
        degraded: false,
        grantedPrincipalKinds: ["channel"],
        grantedToSourceChannel: true,
      });
    const shared = await harness.client.e2e.getSlackConversationState.query({
      projectId: harness.projectId,
      taskId,
      integrationId: harness.projectIntegrationId,
    });
    expect(shared.fakeSlack.canvasAccessCalls).toContainEqual({
      operation: "set",
      principal: { kind: "channel", id: CHANNEL },
    });
    const createdCount = (await mirror()).fakeSlack.canvasCreateCount;
    const editedCount = (await mirror()).fakeSlack.canvasEditCount;

    const updated = await mcp.callToolJson<{ result_ref: string }>("update_document", {
      ref: created.result_ref,
      body: "# Incident canvas\n\nStatus: mitigated.\n",
      rationale: "Record that the incident is mitigated",
    });
    expect(updated.result_ref).toMatch(/\/document\/\d+-2$/);
    incidentCanvas = { id: canvasId, revisionRef: updated.result_ref };
    await expect
      .poll(
        async () => {
          const state = await mirror();
          if (state.mirroredVersion !== 2) await sweep(canvasId);
          return state.mirroredVersion;
        },
        { timeout: 90_000, intervals: [1_000] },
      )
      .toBe(2);
    const edited = await mirror();
    expect(edited.fakeSlack.canvasCreateCount).toBe(createdCount);
    expect(edited.fakeSlack.canvasEditCount).toBeGreaterThan(editedCount);
    expect(edited).toMatchObject({ hasCanvas: true, degraded: false });
    expect((await harness.cardState(taskId)).messages).toEqual([]);
    await harness.agentIdle(coordinatorAgentId);
  });

  test("6. Publish from the card puts the document in the Library and on Canvas; a failed mirror leaves the Result accepted", async ({
    request,
  }) => {
    const published = await submittedTask(
      request,
      "publish",
      "1930000600.000100",
      "Write the support rota.",
    );
    const title = `Slack Result document ${String(published.task.number)}`;
    const opening = await canvas.open(request, published.task.id, published.card);
    expect(opening.publicationOptions).toHaveLength(1);
    const option = opening.publicationOptions[0];
    if (!option) throw new Error("Public card has no source audience");
    expect(option.label).toBe(`#channel-${CHANNEL}`);
    expect(opening.publicationConfirmationText).toContain(title);
    const payload = canvas.submission(opening, option);
    await canvas.submit(request, payload);
    await waitAccepted(published.task);
    expect(await libraryIds()).toContain(published.documentId);
    const accepted = await expectCardStatus(
      published.task.id,
      published.card,
      CARD_STATUS.accepted,
    );
    expect(accepted.entity).toMatchObject({ primaryActions: [], overflowActions: [] });
    const seen = await publishUntil(
      published.task.id,
      published.card,
      published.documentId,
      "Published to Canvas",
    );
    expect(seen).not.toContain("Canvas publish failed");
    const after = await harness.cardState(published.task.id);
    const proof = await canvas.published(
      published.task.id,
      published.documentId,
      option.requestId,
      CHANNEL,
    );
    expect(proof.fakeSlack.canvasCreateCount).toBe(1);
    const beforeReplay = await canvas.core(published.task.id);
    await canvas.submit(request, payload);
    await canvas.sweep(published.documentId);
    expect((await canvas.core(published.task.id)).reviews).toEqual(beforeReplay.reviews);
    expect(
      (await canvas.mirror(published.task.id, published.documentId, option.requestId)).publication
        ?.confirmedPublicationProof,
    ).toEqual(proof.publication?.confirmedPublicationProof);
    expect(documentLine(messageOf(after, published.card.id), title)).toContain(
      "Published to Canvas",
    );

    await harness.client.e2e.setSlackFakeCanvasCreateFailure.mutate({
      projectId: harness.projectId,
      integrationId: harness.projectIntegrationId,
      code: "canvas_too_large",
    });
    try {
      const failing = await submittedTask(
        request,
        "publish-failed",
        "1930000650.000100",
        "Write the vendor contacts.",
      );
      const failingModal = await canvas.open(request, failing.task.id, failing.card);
      const failingChoice = failingModal.publicationOptions[0];
      if (!failingChoice) throw new Error("Failed publication has no rendered audience");
      await canvas.submit(request, canvas.submission(failingModal, failingChoice));
      await waitAccepted(failing.task);
      const failedSeen = await publishUntil(
        failing.task.id,
        failing.card,
        failing.documentId,
        "Canvas publish failed",
      );
      expect(failedSeen).not.toContain("Published to Canvas");
      const failed = await harness.cardState(failing.task.id);
      expect(failed.attempts.find((attempt) => attempt.id === failing.task.attemptId)?.state).toBe(
        "accepted",
      );
      expect(messageOf(failed, failing.card.id).entity?.status).toMatch(CARD_STATUS.accepted);
      expect(await libraryIds()).toContain(failing.documentId);
    } finally {
      await harness.client.e2e.setSlackFakeCanvasCreateFailure.mutate({
        projectId: harness.projectId,
        integrationId: harness.projectIntegrationId,
        code: null,
      });
    }
  });

  test("14. Accept and publish from the web drawer publishes a Slack task document to Canvas", async ({
    page,
    request,
  }) => {
    const publishing = await submittedTask(
      request,
      "web-publish",
      "1930001450.000100",
      "Write the offboarding guide.",
    );
    const publishDialog = await openResultDrawer(page, publishing.task);
    await publishDialog.getByTestId("result-publish-primary").click();
    const selected = await selectPublication(
      page.getByRole("dialog", { name: "Publish to Canvas", exact: true }),
      `Slack Result document ${String(publishing.task.number)}`,
      CHANNEL,
    );
    expect(await attemptState(publishing.task.id, publishing.task.attemptId)).toBe("submitted");
    await selected.form.getByTestId("result-publication-confirm").click();
    await waitAccepted(publishing.task);
    expect(await libraryIds()).toContain(publishing.documentId);
    await expectCardStatus(publishing.task.id, publishing.card, CARD_STATUS.accepted);
    await publishUntil(
      publishing.task.id,
      publishing.card,
      publishing.documentId,
      "Published to Canvas",
    );
    await canvas.published(publishing.task.id, publishing.documentId, selected.requestId, CHANNEL);
    // The drawer closes once the decision persists. Reopen it to read the publication.
    await expect(publishDialog).toBeHidden({ timeout: UI_TIMEOUT });
    const reopened = await openResultDrawer(page, publishing.task, true);
    await expect(reopened.getByTestId("result-item-publish-status")).toHaveAttribute(
      "data-publish-status",
      "published",
      { timeout: UI_TIMEOUT },
    );
    await page.goto("about:blank");
  });

  test("a Canvas document a thread mentions, written twice and submitted without a read, counts its card line from the attached revision", async ({
    request,
  }) => {
    expect(incidentCanvas.id).not.toBe("");
    const documentRef = incidentCanvas.revisionRef.replace(/-\d+$/, "");
    const threadTs = "1930001500.000100";
    const taskId = await harness.postSignedTask(request, {
      eventId: "Ev-journeys-frozen-base",
      threadTs,
      eventTs: "1930001500.000200",
      text: `Add the owner and the next step to ${documentRef}`,
    });
    const { mcp, coordinatorAgentId } = await harness.coordinatorMcp(taskId);
    await expectDocumentReadRef(coordinatorAgentId, incidentCanvas.revisionRef);
    const base = "# Incident canvas\n\nStatus: mitigated.\n";
    const owner = "Owner: the on-call engineer.";
    const next = "Next: write the postmortem.";
    // Direct Canvas writes: each advances the task's attachment to the
    // revision it wrote, so the second names the first's ref with no read.
    const firstEdit = await mcp.callToolJson<{ result_ref: string }>("update_document", {
      ref: incidentCanvas.revisionRef,
      body: `${base}\n${owner}\n`,
      rationale: "Name the incident owner",
    });
    expect(firstEdit.result_ref).toBe(`${documentRef}-3`);
    const secondEdit = await mcp.callToolJson<{ result_ref: string }>("update_document", {
      ref: firstEdit.result_ref,
      body: `${base}\n${owner}\n\n${next}\n`,
      rationale: "Add the next step",
    });
    expect(secondEdit.result_ref).toBe(`${documentRef}-4`);
    await mcp.callToolText("submit_result", {
      command_id: `journeys-frozen-base-${taskId}`,
      summary: "The incident canvas names its owner and next step.",
      include: [secondEdit.result_ref],
    });
    await harness.agentIdle(coordinatorAgentId);
    const submitted = await harness.cardState(taskId);
    const attempt = submitted.attempts.at(-1);
    if (!attempt) throw new Error("Frozen-base submission recorded no attempt");
    expect(
      submitted.items
        .filter((item) => item.attemptId === attempt.id)
        .map(({ role, registeredType, documentId }) => ({ role, registeredType, documentId })),
    ).toEqual([
      { role: "primary", registeredType: "document_revision", documentId: incidentCanvas.id },
      // Each Canvas write's action receipt rides along with the Result.
      { role: "receipt", registeredType: "action_receipt", documentId: null },
      { role: "receipt", registeredType: "action_receipt", documentId: null },
    ]);
    const posted = await passAndRead(taskId, attempt.id);
    // Counted from revision 2, the one the thread attached: both edits count.
    // From the intermediate revision 3 the line would read +2 -0.
    const line = documentLine(posted.message, "Incident canvas");
    expect(line).toContain("updated, +4 -0");
    expect(line).not.toContain("+2 -0");
    expect(posted.message.entity?.status).toBe(CARD_STATUS.ready);
  });
  test("a real human Canvas paste imports an editable task Canvas, writes remotely, and pulls a later human edit authoritatively", async ({
    request,
  }) => {
    const namespace = `human-${crypto.randomUUID().slice(0, 8)}`;
    const imported = await canvas.pasteHumanCanvas(request, {
      namespace,
      canvasId: "F0HUMANCAN1",
      title: "Human incident Canvas",
      bodyHtml: "Human-authored initial incident notes.",
      ts: "1930001600.000100",
    });
    expect(imported.document.body).toContain("Human-authored initial incident notes.");
    expect(imported.document.access.edit).toBe(false);
    expect(imported.document.sourceTask.id).toBe(imported.taskId);
    const { mcp, coordinatorAgentId } = await harness.coordinatorMcp(imported.taskId);
    const before = await canvas.mirror(imported.taskId, imported.documentId);
    const write = await mcp.callToolJson<{ result_ref: string }>("update_document", {
      ref: imported.document.resultRef,
      body: "# Human incident Canvas\n\nAgent follow-up on the human Canvas.\n",
      rationale: "Use the actual imported editable attachment and production provider writer",
    });
    expect(write.result_ref).not.toBe(imported.document.resultRef);
    const remote = await harness.client.e2e.getSlackFakeCanvas.query({
      projectId: harness.projectId,
      documentId: imported.documentId,
    });
    expect(JSON.stringify(remote.blocks)).toContain("Agent follow-up on the human Canvas.");
    const written = await canvas.mirror(imported.taskId, imported.documentId);
    expect(written.binding?.id).toBe(before.binding?.id);
    expect(written.binding?.origin).toBe("imported");
    expect(written.fakeSlack.canvasCreateCount).toBe(0);
    expect(written.fakeSlack.canvasEditCount).toBeGreaterThan(before.fakeSlack.canvasEditCount);
    // Only the external provider is edited here; document.get must perform real read-back/observation application.
    await harness.client.e2e.editSlackFakeCanvas.mutate({
      projectId: harness.projectId,
      documentId: imported.documentId,
      edit: { operation: "insert_at_end", markdown: "A later edit made by the human in Slack." },
    });
    const readBeforePull = written.fakeSlack.canvasReadCount;
    let authoritative = await harness.client.document.get.query({
      projectId: harness.projectId,
      documentId: imported.documentId,
      actingTaskId: imported.taskId,
    });
    await expect
      .poll(
        async () => {
          authoritative = await harness.client.document.get.query({
            projectId: harness.projectId,
            documentId: imported.documentId,
            actingTaskId: imported.taskId,
          });
          return authoritative.body;
        },
        { timeout: 90_000, intervals: [1_000] },
      )
      .toContain("A later edit made by the human in Slack.");
    expect(authoritative.body).toContain("Agent follow-up on the human Canvas.");
    expect(authoritative.version).toBeGreaterThan(imported.document.version);
    expect(authoritative.backing.kind).toBe("provider");
    const afterPull = await canvas.mirror(imported.taskId, imported.documentId);
    expect(afterPull.fakeSlack.canvasReadCount).toBeGreaterThan(readBeforePull);
    expect(afterPull.fakeSlack.canvasCreateCount).toBe(0);
    expect(afterPull.binding?.id).toBe(before.binding?.id);
    expect(afterPull.publication).toBeNull();
    const finalVersion = authoritative.version;
    const secondRead = await harness.client.document.get.query({
      projectId: harness.projectId,
      documentId: imported.documentId,
      actingTaskId: imported.taskId,
    });
    expect(secondRead.version).toBe(finalVersion);
    expect((await harness.cardState(imported.taskId)).attempts).toEqual([]);
    const human = await harness.client.e2e.getSlackHumanCanvasState.query({
      projectId: harness.projectId,
      integrationId: harness.projectIntegrationId,
      workspaceId: harness.workspace.team,
      namespace,
      canvasId: imported.remote.canvasId,
    });
    expect(human.creates).toBe(0);
    expect(human.edits).toBeGreaterThan(0);
    await harness.agentIdle(coordinatorAgentId);
  });
});
