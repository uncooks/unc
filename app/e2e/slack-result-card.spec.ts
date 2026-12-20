import { dmCanvasPublicationJourney } from "./helpers/slack-private-canvas";
import {
  SlackCanvasPublicationHarness,
  selectPublication,
  expectPublicationFitsMobile,
} from "./helpers/slack-canvas-publication";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { isJsonObject } from "@/lib/json-value";
import { expect, test, type Page } from "@playwright/test";
import { isTRPCClientError } from "@trpc/client";
import { loginViaApi } from "./helpers/login";
import { readInvitationToken, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { gotoResolved } from "./helpers/nav";
import { openProjectSettings } from "./helpers/sidebar";
import { createTrpcClient } from "./helpers/trpc-client";
import {
  e2eOrigin as origin,
  screenshotPath,
  SLACK_RESULT_UI_TIMEOUT as UI_TIMEOUT,
  SlackResultTaskHarness,
  type SubmittedSlackResultTask as SubmittedTask,
} from "./helpers/slack-result-task";

const CHANNEL = "C0RESULTCARD";
const PUBLICATION_CHANNEL_LABEL = `#channel-${CHANNEL}`;

/**
 * Horizontal scroll of the open drawer panel. A panel that a menu can scroll
 * sideways hides the left part of the Result.
 */
async function drawerScrollLeft(page: Page): Promise<number> {
  return page.locator('[data-slot="drawer-content"]').evaluate((element) => element.scrollLeft);
}

test.describe("Slack Result card public lifecycle", () => {
  test.describe.configure({ mode: "serial", timeout: 180_000 });

  const harness = new SlackResultTaskHarness({
    slug: "slack-card",
    signingSecret: "e2e-slack-result-card-signing-secret",
    team: "T0RESULTCARD",
    channel: CHANNEL,
    bot: "U0RESULTCARDBOT",
    human: "U0RESULTCARDMEMBER",
    appId: "A0RESULTCARD",
    pidBase: 5750,
  });
  const canvas = new SlackCanvasPublicationHarness(harness);
  let client: SlackResultTaskHarness["client"];
  let runtime: SlackResultTaskHarness["runtime"];
  let projectId = "";
  let projectIntegrationId = "";

  test.afterAll(async () => {
    await harness.close();
  });

  const cardState = (taskId: string) => harness.cardState(taskId);
  const postSignedTask: SlackResultTaskHarness["postSignedTask"] = (request, input) =>
    harness.postSignedTask(request, input);
  const createAndSubmitDocument = (taskId: string, summary: string, threadTs: string) =>
    harness.createAndSubmitDocument(taskId, summary, threadTs);

  async function deliveredCardState(taskId: string, attemptId: string) {
    await expect
      .poll(
        async () => {
          const state = await cardState(taskId);
          const card = state.cards.find((candidate) => candidate.attemptId === attemptId);
          if (
            card?.messageTs &&
            card.sentRevision >= card.desiredRevision &&
            card.pendingOp === null
          )
            return true;
          await client.e2e.runSlackResultCardPass.mutate({ projectId, limit: 8 });
          return false;
        },
        { timeout: UI_TIMEOUT },
      )
      .toBe(true);
    return cardState(taskId);
  }

  async function acceptThroughBrowser(page: Page, task: SubmittedTask): Promise<void> {
    await harness.login(page);
    await gotoResolved(page, `${origin()}/api/go/task/${task.id}`);
    const target = new URL(page.url());
    target.searchParams.set("result", "1");
    await page.goto(target.toString());
    const resultDialog = page.getByRole("dialog", { name: "Result" });
    const panel = page.getByTestId("result-panel");
    await expect(resultDialog).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(panel).toContainText(`Slack Result document ${String(task.number)}`);
    // The footer has no Complete control; the Result is decided in its review panel.
    await expect(page.getByTestId("sidebar-complete-task")).toHaveCount(0);
    const accept = panel.getByRole("button", { name: "Accept", exact: true });
    const publishMenu = panel.getByTestId("result-publish-chevron");
    await expect(accept.or(publishMenu)).toBeEnabled({ timeout: UI_TIMEOUT });
    if (await accept.isVisible()) {
      await accept.click();
    } else {
      await publishMenu.click();
      await page.getByTestId("result-accept-skip-canvas").click();
    }
    await expect
      .poll(
        async () =>
          (await cardState(task.id)).attempts.find((row) => row.id === task.attemptId)?.state,
        { timeout: UI_TIMEOUT },
      )
      .toBe("accepted");
    await harness.closeConversation(page, task.id);
    await runtime.sendSignal({
      type: "AgentExited",
      agentId: task.coordinatorAgentId,
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
    });
  }

  test("setup creates a checked Slack installation, mapped member, public queue, and live runtime", async ({
    page,
    request,
  }) => {
    await harness.setup(page, request, { agentCapacity: 4 });
    ({ client, runtime, projectId, projectIntegrationId } = harness);
  });

  test("signed ingress submits a document, posts one card, and acceptance updates it in place", async ({
    page,
    request,
  }) => {
    const threadTs = "1910000000.000100";
    const taskId = await postSignedTask(request, {
      eventId: "Ev-result-card",
      threadTs,
      eventTs: "1910000000.000200",
      text: "Prepare the Result card document.",
    });
    const task = await createAndSubmitDocument(
      taskId,
      "The signed Slack task produced its durable document Result.",
      threadTs,
    );
    const conversation = await client.e2e.getSlackConversationState.query({
      projectId,
      taskId,
      integrationId: projectIntegrationId,
    });
    expect(conversation).toMatchObject({ openMainRefCount: 1, mainRefId: task.refId });

    const posted = await deliveredCardState(taskId, task.attemptId);
    const card = posted.cards.find((candidate) => candidate.attemptId === task.attemptId);
    if (!card?.messageTs) throw new Error(`Result card was not posted: ${JSON.stringify(posted)}`);
    expect(card).toMatchObject({ state: "posted", pendingOp: null, failureCode: null });
    expect(card.sentRevision).toBe(card.desiredRevision);
    expect(posted.messages).toHaveLength(1);
    const [message] = posted.messages;
    expect(message).toMatchObject({
      channel: CHANNEL,
      ts: card.messageTs,
      threadTs,
      entity: {
        entityType: "slack#/entities/task",
        externalRefId: card.id,
        externalRefType: "result_card",
        displayId: null,
        displayType: null,
      },
    });
    expect(message?.entity?.title).toContain(`#${String(task.number)}`);
    // The card names no Result ref, and its status shows only in the status field.
    const status = message?.entity?.status ?? "";
    expect(status).not.toBe("");
    expect(message?.entity?.description ?? "").not.toContain("unc://");
    expect(message?.entity?.description ?? "").not.toContain(status);
    expect(message?.entity?.url).toContain("?result=1");
    expect(message?.entity?.status).not.toBe("Accepted");
    expect(posted.fakeSlack).toMatchObject({
      deletes: 0,
      noCanvasCalls: true,
    });

    await acceptThroughBrowser(page, task);
    const accepted = await cardState(taskId);
    expect(accepted.attempts).toContainEqual(
      expect.objectContaining({ id: task.attemptId, resultId: task.resultId, state: "accepted" }),
    );
    expect(accepted.task).toMatchObject({ phase: "closed", outcome: "success" });
    const bumped = accepted.cards.find((candidate) => candidate.id === card.id);
    expect(bumped?.desiredRevision).toBeGreaterThan(card.sentRevision);

    const updated = await deliveredCardState(taskId, task.attemptId);
    const updatedCard = updated.cards.find((candidate) => candidate.id === card.id);
    expect(updatedCard).toMatchObject({
      state: "posted",
      messageTs: card.messageTs,
      pendingOp: null,
      failureCode: null,
    });
    expect(updatedCard?.sentRevision).toBe(updatedCard?.desiredRevision);
    expect(updated.messages).toHaveLength(1);
    expect(updated.messages[0]).toMatchObject({
      ts: card.messageTs,
      threadTs,
      op: "update",
      entity: {
        externalRefId: card.id,
        // The status names the browser acceptor.
        status: expect.stringMatching(/^Accepted by \S/),
        primaryActions: [],
        overflowActions: [],
      },
    });
    expect(updated.messages[0]?.entity?.description ?? "").not.toContain("Accepted");
    expect(updated.fakeSlack).toMatchObject({
      postedMessages: posted.fakeSlack.postedMessages,
      deletes: 0,
    });
    expect(updated.fakeSlack.updates).toBeGreaterThanOrEqual(1);

    await client.e2e.runSlackResultCardPass.mutate({ projectId, limit: 8 });
    const retried = await cardState(taskId);
    expect(retried.cards).toEqual(updated.cards);
    expect(retried.messages).toEqual(updated.messages);
    expect(retried.fakeSlack).toEqual(updated.fakeSlack);
  });

  test("Accept and publish from the Result drawer publishes the Library document to Canvas", async ({
    page,
    request,
  }) => {
    const threadTs = "1910000100.000100";
    const taskId = await postSignedTask(request, {
      eventId: "Ev-result-card-publish",
      threadTs,
      eventTs: "1910000100.000200",
      text: "Prepare the document to publish to Canvas.",
    });
    const task = await createAndSubmitDocument(
      taskId,
      "The signed Slack task produced a document to publish to Canvas.",
      threadTs,
    );
    const submitted = await cardState(taskId);
    const documentId = submitted.items.find(
      (item) => item.attemptId === task.attemptId && item.role === "primary",
    )?.documentId;
    if (!documentId) throw new Error(`Proposal item has no document: ${JSON.stringify(submitted)}`);
    const title = `Slack Result document ${String(task.number)}`;
    const beforeAccept = await client.document.list.query({ projectId, placement: "library" });
    expect(beforeAccept.items.map((item) => item.id)).not.toContain(documentId);

    await page.setViewportSize({ width: 390, height: 844 });
    await harness.login(page);
    await gotoResolved(page, `${origin()}/api/go/task/${task.id}`);
    const target = new URL(page.url());
    target.searchParams.set("result", "1");
    await page.goto(target.toString());
    const resultDialog = page.getByRole("dialog", { name: "Result" });
    await expect(resultDialog).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(resultDialog).toContainText(title);
    const decisions = resultDialog.getByTestId("result-decisions");
    await expect(resultDialog.getByTestId("result-item-publish-status")).toHaveCount(0);
    expect(await drawerScrollLeft(page)).toBe(0);
    const publish = decisions.getByTestId("result-publish-primary");
    await expect(publish).toHaveText("Publish");
    await expect(decisions.getByTestId("result-request-changes-submit")).toHaveText(
      "Request changes",
    );
    await expect(decisions.getByTestId("result-publish-chevron")).toBeVisible();
    await expect(decisions.getByTestId("result-accept-primary")).toHaveCount(0);
    await expect(page.getByTestId("result-accept-and-merge")).toHaveCount(0);
    expect(await drawerScrollLeft(page)).toBe(0);
    await page.screenshot({
      path: screenshotPath("e944-accept-publish-menu.png"),
      animations: "disabled",
    });
    await page.route(
      /\/api\/trpc\/.*task\.prepareResultDocumentPublication/,
      (route) => route.abort("failed"),
      { times: 1 },
    );
    await publish.click();
    const confirmation = page.getByRole("dialog", { name: "Publish to Canvas", exact: true });
    await expect(confirmation.getByRole("alert")).toHaveCount(1);
    await expect(confirmation.getByRole("alert")).toContainText("Couldn't load destinations: ");
    await expect(confirmation.getByTestId("result-publication-prepare-retry")).toHaveText("Retry");
    await page.screenshot({
      path: screenshotPath("canvas-web-retry-390.png"),
      animations: "disabled",
    });
    await confirmation.getByTestId("result-publication-prepare-retry").click();
    const selection = await selectPublication(
      page.getByRole("dialog", { name: "Publish to Canvas", exact: true }),
      title,
      CHANNEL,
      PUBLICATION_CHANNEL_LABEL,
    );
    expect((await cardState(taskId)).attempts.find((row) => row.id === task.attemptId)?.state).toBe(
      "submitted",
    );
    await expectPublicationFitsMobile(page, selection.form);
    await page.screenshot({
      path: screenshotPath("canvas-web-confirm-390.png"),
      animations: "disabled",
    });
    const beforeConfirmation = await canvas.mirror(taskId, documentId);
    expect(beforeConfirmation.publication).toBeNull();
    expect(beforeConfirmation.fakeSlack.canvasGrantCount).toBe(0);
    await selection.form.getByTestId("result-publication-cancel").click();
    expect((await cardState(taskId)).attempts.find((row) => row.id === task.attemptId)?.state).toBe(
      "submitted",
    );
    await decisions.getByTestId("result-publish-primary").click();
    const confirmedSelection = await selectPublication(
      page.getByRole("dialog", { name: "Publish to Canvas", exact: true }),
      title,
      CHANNEL,
      PUBLICATION_CHANNEL_LABEL,
    );
    await confirmedSelection.form.getByTestId("result-publication-confirm").click();

    await expect
      .poll(
        async () =>
          (await cardState(task.id)).attempts.find((attempt) => attempt.id === task.attemptId)
            ?.state,
        { timeout: UI_TIMEOUT },
      )
      .toBe("accepted");
    await runtime.sendSignal({
      type: "AgentExited",
      agentId: task.coordinatorAgentId,
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
    });

    // Accepted conversation checkpoints remain available in retained history.
    await expect(resultDialog).toBeHidden({ timeout: UI_TIMEOUT });
    await gotoResolved(page, `${origin()}/api/go/task/${task.id}`);
    await page
      .getByRole("button", { name: /^Open Result(?: review)?$/ })
      .last()
      .click();
    await expect(resultDialog).toBeVisible({ timeout: UI_TIMEOUT });
    // The transcript card also mounts a Publish control; only the accepted
    // drawer's absence matters, and it settles once the result slice catches up.
    await expect(resultDialog.getByTestId("result-publish-primary")).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    expect(await drawerScrollLeft(page)).toBe(0);

    const library = await client.document.list.query({ projectId, placement: "library" });
    expect(library.items.find((item) => item.id === documentId)).toMatchObject({
      title,
      placement: "library",
    });

    const status = resultDialog.getByTestId("result-item-publish-status");
    await expect(status).toBeVisible({ timeout: UI_TIMEOUT });
    const seen: string[] = [];
    await expect
      .poll(
        async () => {
          const current = (await status.getAttribute("data-publish-status")) ?? "";
          if (seen.at(-1) !== current) seen.push(current);
          if (current === "published") return current;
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
          return current;
        },
        { timeout: 90_000, intervals: [1_000] },
      )
      .toBe("published");
    expect(seen).not.toContain("failed");
    await expect(status).toHaveText("Published to Canvas");
    await expect(resultDialog.getByTestId("result-item-open-canvas")).toHaveAttribute(
      "href",
      /^https:\/\//,
    );
    expect(await drawerScrollLeft(page)).toBe(0);
    // Read the exact historical checkpoint again from a fresh task page.
    await page.reload();
    await page
      .getByRole("button", { name: /^Open Result(?: review)?$/ })
      .last()
      .click();
    await expect(resultDialog).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(status).toHaveAttribute("data-publish-status", "published", {
      timeout: UI_TIMEOUT,
    });
    await expect(status).toHaveText("Published to Canvas");
    await expect(resultDialog.getByTestId("result-accept-primary")).toHaveCount(0);
    // No review ran, so the Code review section drops once its query settles.
    await expect(resultDialog.getByTestId("result-code-review")).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    await page.screenshot({
      path: screenshotPath("e944-published-status.png"),
      animations: "disabled",
    });

    const accepted = await cardState(taskId);
    expect(accepted.attempts).toContainEqual(
      expect.objectContaining({ id: task.attemptId, state: "accepted" }),
    );
    expect(accepted.fakeSlack.noCanvasCalls).toBe(false);
    await canvas.published(taskId, documentId, confirmedSelection.requestId, CHANNEL);
  });
  test("rendered public Publish refuses actor, choice and stale substitutions; exact lost-response replay is inert", async ({
    page,
    request,
  }) => {
    const unselectedChannel = "C0UNSELECTED";
    await canvas.configureMentionAudiences([unselectedChannel]);
    const make = async (key: string, threadTs: string) => {
      const taskId = await postSignedTask(request, {
        eventId: `Ev-publish-${key}`,
        threadTs,
        eventTs: threadTs.replace(/100$/, "200"),
        text: `Prepare ${key} for signed publication.`,
      });
      const task = await createAndSubmitDocument(taskId, `Signed publication ${key}.`, threadTs);
      const state = await deliveredCardState(taskId, task.attemptId);
      const card = state.cards.find(
        (row) => row.attemptId === task.attemptId && row.frozenTaskRefId === task.refId,
      );
      const documentId = state.items.find(
        (row) => row.attemptId === task.attemptId && row.role === "primary",
      )?.documentId;
      if (!card || !documentId) throw new Error("Missing actual publication Result");
      return { task, card, documentId };
    };
    const a = await make("stale", "1910000200.000100");
    const b = await make("replay", "1910000210.000100");
    const modalA = await canvas.open(request, a.task.id, a.card);
    const modalB = await canvas.open(request, b.task.id, b.card);
    const choiceA = modalA.publicationOptions.find(
      (row) => row.label === PUBLICATION_CHANNEL_LABEL,
    );
    const choiceB = modalB.publicationOptions.find(
      (row) => row.label === PUBLICATION_CHANNEL_LABEL,
    );
    if (!choiceA || !choiceB) throw new Error("Missing rendered publication choices");
    expect((await canvas.core(a.task.id)).channels).toContainEqual(
      expect.objectContaining({
        coordinates: expect.objectContaining({ channel: unselectedChannel }),
      }),
    );
    expect(modalA.publicationOptions.map((row) => row.label).sort()).toEqual(
      [PUBLICATION_CHANNEL_LABEL, `#channel-${unselectedChannel}`].sort(),
    );
    expect(modalB.publicationOptions.map((row) => row.label).sort()).toEqual(
      [PUBLICATION_CHANNEL_LABEL, `#channel-${unselectedChannel}`].sort(),
    );
    expect(choiceA.requestId).not.toBe(choiceB.requestId);

    const refuse = async (
      taskId: string,
      payload: ReturnType<SlackCanvasPublicationHarness["submission"]>,
    ) => {
      const before = await canvas.core(taskId);
      await canvas.submit(request, payload);
      await expect
        .poll(async () => (await canvas.core(taskId)).refusedCount, { timeout: UI_TIMEOUT })
        .toBeGreaterThan(before.refusedCount);
      expect((await canvas.core(taskId)).reviews).toEqual(before.reviews);
    };
    await refuse(a.task.id, canvas.submission(modalA, choiceA, "U0WRONGACTOR"));
    // A valid UUID from a different actual prepared opening cannot authorize this modal.
    await refuse(a.task.id, canvas.submission(modalA, choiceB));
    await harness.pressCardAction(request, {
      card: a.card,
      action: "publish",
      triggerId: "retired-token-refusal",
    });
    await canvas.cardPass();
    expect(
      (await cardState(a.task.id)).attempts.find((row) => row.id === a.task.attemptId)?.state,
    ).toBe("submitted");
    expect((await canvas.core(a.task.id)).reviews).toEqual([]);
    expect((await canvas.mirror(a.task.id, a.documentId)).fakeSlack.canvasGrantCount).toBe(0);

    const { mcp } = await harness.coordinatorMcp(a.task.id);
    await mcp.callToolJson("create_document", {
      title: "Revised publication scope",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Revised scope\n\nA second proposal changes this attempt.\n",
      rationale: "Invalidate the exact rendered opening through the production producer",
    });
    await expect
      .poll(
        async () =>
          (await cardState(a.task.id)).attempts.find((row) => row.id === a.task.attemptId)?.state,
        { timeout: UI_TIMEOUT },
      )
      .toBe("invalidated");
    await refuse(a.task.id, canvas.submission(modalA, choiceA));
    expect((await canvas.mirror(a.task.id, a.documentId)).publication).toBeNull();
    expect((await canvas.mirror(a.task.id, a.documentId)).fakeSlack.linkPostCount).toBe(0);

    const submission = canvas.submission(modalB, choiceB);
    await harness.login(page);
    await canvas.loseSubmissionResponse(page, submission);
    await expect
      .poll(
        async () =>
          (await cardState(b.task.id)).attempts.find((row) => row.id === b.task.attemptId)?.state,
        { timeout: UI_TIMEOUT },
      )
      .toBe("accepted");
    await harness.agentExited(b.task.coordinatorAgentId);
    const published = await canvas.published(b.task.id, b.documentId, choiceB.requestId, CHANNEL);
    expect(
      published.fakeSlack.accessCalls.filter((row) => row.principal.id === unselectedChannel),
    ).toEqual([]);
    // Read-only fixture relationship fences: legitimate objects do not authorize cross-source/project/request reads.
    const unrelatedProject = await client.projectRemotes.createForAccount.mutate({
      accountId: harness.seed.organizationId,
      slug: `unrelated-${crypto.randomUUID().slice(0, 8)}`,
    });
    if (!unrelatedProject) throw new Error("Unrelated project creation failed");
    for (const target of [
      { projectId, taskId: a.task.id, documentId: b.documentId, requestId: choiceB.requestId },
      { projectId, taskId: b.task.id, documentId: a.documentId },
      { projectId, taskId: b.task.id, documentId: b.documentId, requestId: choiceA.requestId },
      {
        projectId: unrelatedProject.id,
        taskId: b.task.id,
        documentId: b.documentId,
        requestId: choiceB.requestId,
      },
    ]) {
      try {
        await client.e2e.getCanvasMirrorState.query({
          ...target,
          integrationId: projectIntegrationId,
        });
        throw new Error("Unrelated Canvas inspection unexpectedly succeeded");
      } catch (error) {
        expect(isTRPCClientError(error)).toBe(true);
        if (!isTRPCClientError(error)) throw error;
        expect(error.data?.code).toBe("NOT_FOUND");
      }
    }
    const committed = await canvas.core(b.task.id);
    await canvas.submit(request, submission);
    await canvas.sweep(b.documentId);
    const replay = await canvas.mirror(b.task.id, b.documentId, choiceB.requestId);
    expect((await canvas.core(b.task.id)).reviews).toEqual(committed.reviews);
    expect(replay.publication).toEqual(published.publication);
    expect(replay.accessReceipts).toEqual(published.accessReceipts);
    expect(replay.noticeOutbox).toEqual(published.noticeOutbox);
    expect(replay.fakeSlack.canvasCreateCount).toBe(1);
    expect(replay.fakeSlack.canvasGrantCount).toBe(published.fakeSlack.canvasGrantCount);
  });
});

test("signed DM chooser, burst title promotion and both outcomes use DM-origin tasks", async ({
  page,
  request,
  browser,
}) => {
  test.setTimeout(240_000);
  const { postSignedSlack, postSlackInteractivity } = await import("./helpers/slack-signed");
  const harness = new SlackResultTaskHarness({
    slug: "dm-chooser",
    signingSecret: "e2e-dm-chooser-signing",
    team: "T0DMCHOOSER",
    channel: "D0DMCHOOSER",
    bot: "U0DMCHOOSERBOT",
    human: "U0DMCHOOSERMEMBER",
    appId: "A_E2E_FAKE",
    pidBase: 6850,
  });
  try {
    await harness.setup(page, request, { agentCapacity: 4 });
    const { client, projectId, projectIntegrationId, accountIntegrationId, workspace } = harness;
    const seed = (await client.loop.list.query({ projectId })).find(
      (row) => row.systemKey === `slack:${accountIntegrationId}:dm`,
    );
    if (!seed) throw new Error("missing DM seed");
    await client.loop.setEnabled.mutate({ loopId: seed.id, enabled: true });
    async function send(text: string, sequence: number) {
      const ts = `194000000${String(sequence)}.000100`;
      await client.e2e.setSlackFakeThread.mutate({
        projectId,
        integrationId: projectIntegrationId,
        channelId: workspace.channel,
        rootTs: ts,
        messages: [{ ts, userId: workspace.human, text }],
      });
      await postSignedSlack(
        request,
        workspace,
        accountIntegrationId,
        "events",
        JSON.stringify({
          type: "event_callback",
          team_id: workspace.team,
          api_app_id: workspace.appId,
          event_id: `Ev-dm-${accountIntegrationId}-${String(sequence)}`,
          event: {
            type: "message",
            channel_type: "im",
            channel: workspace.channel,
            user: workspace.human,
            ts,
            text,
          },
        }),
      );
    }
    await send("hi", 1);
    await expect
      .poll(
        async () =>
          (await client.loop.listEvents.query({ loopId: seed.id })).events.some(
            (row) => row.decision === "created",
          ),
        { timeout: UI_TIMEOUT },
      )
      .toBe(true);
    const initial = (await client.loop.listEvents.query({ loopId: seed.id })).events.find(
      (row) => row.decision === "created",
    );
    if (!initial?.taskId) throw new Error("missing direct DM task");
    const taskId = initial.taskId;
    expect((await client.task.snapshot.query({ projectId, taskId }))?.task.title).toMatch(
      /^DM with /,
    );
    await send("Investigate the signed DM regression", 2);
    await expect
      .poll(
        async () => {
          await client.e2e.runSlackResultCardPass.mutate({ projectId, limit: 16 });
          return (await client.loop.listEvents.query({ loopId: seed.id })).events.filter(
            (row) => row.taskId === taskId,
          ).length;
        },
        { timeout: UI_TIMEOUT },
      )
      .toBe(2);
    expect((await client.task.snapshot.query({ projectId, taskId }))?.task.title).toBe(
      "Investigate the signed DM regression",
    );
    const inspect = () =>
      client.e2e.getSlackCoreRenderedControls.query({
        projectId,
        taskId,
        integrationId: projectIntegrationId,
      });
    expect((await inspect()).channels.every((channel) => channel.privacy === "private")).toBe(true);
    expect((await inspect()).dmChoosers).toHaveLength(0);
    const burst = (await inspect()).ingress.deliveries.find(
      (delivery) =>
        delivery.taskId === taskId && !delivery.decisionGroupId && delivery.decisionGeneration > 0,
    );
    if (!burst) throw new Error("missing signed DM burst root");
    const aging = await client.e2e.ageSlackDmFixtureTime.mutate({
      projectId,
      integrationId: projectIntegrationId,
      rootDeliveryId: burst.id,
      expectedGeneration: burst.decisionGeneration,
      mode: "outside_burst",
    });
    expect(aging.deltaMs).toBe(91_000);
    for (const [sequence, kind] of [
      [3, "existing"],
      [4, "new"],
    ] as const) {
      await send(`Separate signed DM request ${String(sequence)}`, sequence);
      await expect
        .poll(
          async () => {
            await client.e2e.runSlackResultCardPass.mutate({ projectId, limit: 16 });
            const chooser = (await inspect()).dmChoosers.at(-1);
            return Boolean(
              chooser?.messageTs && chooser.choices.some((control) => control.kind === kind),
            );
          },
          { timeout: UI_TIMEOUT },
        )
        .toBe(true);
      const chooser = (await inspect()).dmChoosers.at(-1);
      const choice = chooser?.choices.find((control) => control.kind === kind);
      const messageTs = chooser?.messageTs;
      if (!choice || !messageTs) throw new Error("missing rendered chooser");
      const payload = {
        type: "block_actions",
        team: { id: workspace.team },
        api_app_id: workspace.appId,
        user: { id: workspace.human },
        channel: { id: workspace.channel },
        message: { ts: messageTs },
        trigger_id: `e2e-dm-${String(sequence)}`,
        actions: [
          { action_id: choice.actionId, value: choice.value, action_ts: String(Date.now() / 1000) },
        ],
      };
      await postSlackInteractivity(request, workspace, accountIntegrationId, payload);
      await postSlackInteractivity(request, workspace, accountIntegrationId, payload);
      await expect
        .poll(
          async () => {
            await client.e2e.runSlackResultCardPass.mutate({ projectId, limit: 16 });
            const events = (await client.loop.listEvents.query({ loopId: seed.id })).events;
            return events.some(
              (row) =>
                row.inbox.envelope !== null &&
                isJsonObject(row.inbox.envelope) &&
                row.inbox.envelope.text === `Separate signed DM request ${String(sequence)}` &&
                row.decision === (kind === "new" ? "created" : "followup"),
            );
          },
          { timeout: UI_TIMEOUT },
        )
        .toBe(true);
    }
    // Both DM tasks spawned a coordinator. Input waits for a committed
    // AgentSpawned, so bring each process up as the runtime would; the
    // accepted SendInputs then settle the runtime handoff.
    const spawnCommands = () =>
      harness.runtime
        .commands()
        .map((message) => message.command)
        .filter(
          (command): command is Extract<typeof command, { type: "SpawnAgent" }> =>
            command.type === "SpawnAgent",
        );
    await expect.poll(() => spawnCommands().length, { timeout: UI_TIMEOUT }).toBe(2);
    for (const spawn of spawnCommands()) {
      await harness.runtime.emitAgentSpawned(spawn, { pid: harness.nextPid() });
      await harness.runtime.sendSignal({
        type: "AgentStateChanged",
        agentId: spawn.agentId,
        state: { newState: "idle" },
      });
    }
    // Compare both members' views after the durable runtime handoff has settled.
    await expect
      .poll(
        async () => {
          const current = (await client.loop.listEvents.query({ loopId: seed.id })).events;
          return current
            .filter((row) => row.decision === "created" || row.decision === "followup")
            .every((row) => row.decisionRuntimeSettledAt !== null);
        },
        { timeout: UI_TIMEOUT },
      )
      .toBe(true);
    const events = (await client.loop.listEvents.query({ loopId: seed.id })).events;
    expect(new Set(events.flatMap((row) => (row.taskId ? [row.taskId] : []))).size).toBe(2);
    const readerId = crypto.randomUUID().slice(0, 8);
    const reader = await seedAuthUserAndOrg(request, {
      email: `dm-reader-${readerId}@example.com`,
      password: "password12345",
      handle: `dm-reader-${readerId}`,
      organizationHandle: `dm-reader-${readerId}`,
    });
    await client.invitation.create.mutate({
      accountId: harness.seed.organizationId,
      identifier: reader.email,
      role: "member",
    });
    const readerContext = await browser.newContext();
    try {
      const readerPage = await readerContext.newPage();
      await loginViaApi(readerPage, reader);
      const readerClient = createTrpcClient(
        origin(),
        (await readerContext.cookies())
          .map((cookie) => `${cookie.name}=${cookie.value}`)
          .join("; "),
      );
      await readerClient.invitation.accept.mutate({
        token: await readInvitationToken(reader.email),
      });
      const dmEvents = (await readerClient.loop.listEvents.query({ loopId: seed.id })).events;
      const taskEvents = events.filter(
        (row) => row.decision === "created" || row.decision === "followup",
      );
      expect(taskEvents.some((row) => row.decision === "created")).toBe(true);
      expect(
        taskEvents.some(
          (row) =>
            isJsonObject(row.inbox.envelope) &&
            row.inbox.envelope.text === "Separate signed DM request 3" &&
            row.decision === "followup",
        ),
      ).toBe(true);
      for (const event of taskEvents)
        expect(dmEvents.find((row) => row.id === event.id)).toEqual(event);
      await gotoResolved(readerPage, `${origin()}/api/go/project/${projectId}`);
      await openProjectSettings(readerPage, projectId, "loops");
      await readerPage.getByTestId(`loop-row-${seed.id}`).click();
      await readerPage.getByTestId(`loop-events-${seed.id}`).click();
      for (const event of taskEvents) {
        const row = readerPage.getByTestId(`loop-event-${event.id}`);
        await expect(row.getByRole("link")).toHaveCount(1);
        await row.click();
        const detail = readerPage.getByTestId("loop-delivery-drawer");
        await expect(detail).toContainText("Rendered intent");
        await expect(detail.getByRole("link")).toHaveCount(1);
        await detail.getByRole("button", { name: "Close", exact: true }).click();
      }
    } finally {
      await readerContext.close();
    }
    const self = await client.user.getSelf.query();
    if (!self) throw new Error("missing member");
    const identity = (await client.directory.listIdentities.query({ accountIntegrationId })).find(
      (row) => row.externalUserId === workspace.human && row.userId === self.id,
    );
    if (!identity) throw new Error("missing current identity mapping");
    await client.directory.unmapIdentity.mutate({ accountIntegrationId, identityId: identity.id });
    await send("Held DM awaits identity linking", 5);
    await expect
      .poll(
        async () =>
          (await client.loop.listEvents.query({ loopId: seed.id })).events.some(
            (row) => row.decision === "awaiting_identity",
          ),
        { timeout: UI_TIMEOUT },
      )
      .toBe(true);
    const home = {
      type: "block_actions",
      team: { id: workspace.team },
      api_app_id: workspace.appId,
      user: { id: workspace.human },
      container: { type: "view", view_id: "V_DM_HOME" },
      view: { id: "V_DM_HOME", hash: "dm-home" },
      trigger_id: "e2e-dm-home-link",
      actions: [
        { type: "button", action_id: "unc_identity_link", action_ts: String(Date.now() / 1000) },
      ],
    };
    await postSlackInteractivity(request, workspace, accountIntegrationId, home);
    await postSlackInteractivity(request, workspace, accountIntegrationId, home);
    await client.directory.mapIdentity.mutate({
      accountIntegrationId,
      externalUserId: workspace.human,
      userId: self.id,
    });
    await expect
      .poll(
        async () => {
          await client.e2e.runSlackResultCardPass.mutate({ projectId, limit: 16 });
          return (await client.loop.listEvents.query({ loopId: seed.id })).events.some(
            (row) =>
              isJsonObject(row.inbox.envelope) &&
              row.inbox.envelope.text === "Held DM awaits identity linking" &&
              row.decision === "followup",
          );
        },
        { timeout: UI_TIMEOUT },
      )
      .toBe(true);
    const afterLink = (await client.loop.listEvents.query({ loopId: seed.id })).events;
    expect(afterLink.filter((row) => row.decision === "created")).toHaveLength(2);
    const identityEvents = afterLink.filter((row) => row.inbox.type === "slack.identity_link");
    expect(identityEvents).toHaveLength(1);
    expect(identityEvents[0]).toMatchObject({ taskId: null, reason: "identity_linked" });
  } finally {
    await harness.close();
  }
});

for (const surface of ["card", "web"] as const) {
  test(`DM ${surface} Publish freezes one audience, carries later edits, and withdraws a lost channel`, async ({
    page,
    request,
  }) => {
    test.setTimeout(600_000);
    await dmCanvasPublicationJourney(page, request, surface);
  });
}
