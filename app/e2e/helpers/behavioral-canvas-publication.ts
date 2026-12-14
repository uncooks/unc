import { randomUUID } from "node:crypto";
import { expect, request as playwrightRequest, test } from "@playwright/test";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { bagRef, callsTool, responds, script, submitsResult } from "./agent-script";
import { idleReplies } from "./behavioral-programs";
import type { BehavioralRuntime } from "./behavioral-runtime";
import {
  DOCUMENT_UPDATED_NOTICE,
  documentLine,
  submittedAttempt,
  waitForPublishedResultCard,
  type BehavioralSlack,
} from "./behavioral-slack";
import { postSlackInteractivity } from "./slack-signed";

/** Real-runtime agents produce the proposal; signed rendered modal submission authorizes publication. */
export async function publishedRuntimeCanvas(
  fixture: BehavioralRuntime,
  slack: BehavioralSlack,
  input: { title: string; paragraphs: readonly string[]; stepName: string },
) {
  const task = await slack.startThread({
    text: `Write the ${input.title.toLowerCase()} as a document.`,
    program: () =>
      idleReplies(
        script().turn(
          callsTool(
            "create_document",
            {
              title: input.title,
              kind: GENERAL_DOCUMENT_KIND_NAME,
              body: input.paragraphs.join("\n\n"),
              rationale: "Write the document the signed thread requested.",
            },
            { saveAs: "created" },
          ),
          submitsResult({
            command_id: `publish-${randomUUID()}`,
            summary: "Drafted the requested document.",
            include: [bagRef("created.result_ref")],
          }),
        ),
      )
        .onEach(DOCUMENT_UPDATED_NOTICE, responds("The thread's document changed."))
        .build(),
  });
  const submitted = await submittedAttempt(slack, task.id);
  const documentId = submitted.items.find((row) => row.role === "primary")?.documentId;
  if (!documentId) throw new Error("Submitted Canvas publication has no primary document");
  return publishSubmittedRuntimeCanvas(fixture, slack, { ...input, task, submitted, documentId });
}

/** Confirm an actual current runtime-produced document attempt through signed rendered Publish. */
export async function publishSubmittedRuntimeCanvas(
  fixture: BehavioralRuntime,
  slack: BehavioralSlack,
  input: {
    task: import("./behavioral-slack").SlackThreadTask;
    submitted: Awaited<ReturnType<typeof submittedAttempt>>;
    documentId: string;
    title: string;
    paragraphs: readonly string[];
    stepName: string;
    destinationLabels?: readonly string[];
  },
) {
  const { client } = fixture.seeded;
  const projectId = slack.projectId;
  const { task, submitted, documentId } = input;
  const scope = {
    projectId,
    taskId: task.id,
    documentId,
    integrationId: slack.projectIntegrationId,
  };
  const before = await slack.coreState(task.id);
  expect(before.coreOnly).toEqual({ taskSource: "slack", coreChannelCount: expect.any(Number) });
  expect(before.coreOnly.coreChannelCount).toBeGreaterThan(0);
  await slack.pressCore(await slack.control(task.id, submitted.card.id, "result.publish"));
  await expect
    .poll(async () => (await slack.coreState(task.id)).modals.length, { timeout: 40_000 })
    .toBeGreaterThan(before.modals.length);
  const modal = (await slack.coreState(task.id)).modals.at(-1);
  if (!modal) throw new Error("Rendered Publish did not open its production modal");
  expect(modal.callbackId).toBe("result.publish_confirm");
  expect(modal.publicationOptions.map((option) => option.label).toSorted()).toEqual(
    [...(input.destinationLabels ?? [`#channel-${slack.workspace.channel}`])].toSorted(),
  );
  const selected = modal.publicationOptions.find(
    (option) => option.label === `#channel-${slack.workspace.channel}`,
  );
  if (!selected) throw new Error("Publication modal has no frozen choice");
  expect(selected.label).toBe(`#channel-${slack.workspace.channel}`);
  expect(modal.publicationConfirmationText).toContain(input.title);
  expect(modal.publicationConfirmationText).toContain(
    "as a live Canvas. Later edits stay in sync.",
  );
  expect(modal.publicationConfirmationText).toContain(
    modal.publicationOptions.length === 1
      ? `to #channel-${slack.workspace.channel}`
      : "to the channel or person you choose",
  );
  expect((await slack.cardState(task.id)).attempts.at(-1)?.state).toBe("submitted");
  const pending = await client.e2e.getCanvasMirrorState.query(scope);
  expect(pending.publication).toBeNull();
  expect(pending.fakeSlack.canvasCreateCount).toBe(0);
  expect(pending.fakeSlack.canvasGrantCount).toBe(0);
  const payload = {
    type: "view_submission",
    team: { id: slack.workspace.team },
    api_app_id: slack.workspace.appId,
    user: { id: slack.workspace.human },
    view: {
      id: `V_${randomUUID()}`,
      hash: randomUUID(),
      callback_id: modal.callbackId,
      private_metadata: modal.privateMetadata,
      state: {
        values: {
          publication: {
            destination: {
              type: "static_select",
              selected_option: {
                text: { type: "plain_text", text: selected.label },
                value: selected.requestId,
              },
            },
          },
        },
      },
    },
  };
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL missing");
  const signed = await playwrightRequest.newContext({ baseURL });
  try {
    await postSlackInteractivity(signed, slack.workspace, slack.accountIntegrationId, payload);
    await expect
      .poll(async () => (await slack.cardState(task.id)).attempts.at(-1)?.state, {
        timeout: 40_000,
      })
      .toBe("accepted");
    await test.step(input.stepName, async () => {
      await expect
        .poll(
          async () => {
            await slack.sweep(documentId);
            await slack.cardPass();
            const state = await client.e2e.getCanvasMirrorState.query({
              ...scope,
              requestId: selected.requestId,
            });
            return Boolean(state.publication?.confirmedPublicationProof);
          },
          { timeout: 90_000, intervals: [1_000] },
        )
        .toBe(true);
      await waitForPublishedResultCard(slack, {
        taskId: task.id,
        documentId,
        cardId: submitted.card.id,
        title: input.title,
      });
      const state = await client.e2e.getCanvasMirrorState.query({
        ...scope,
        requestId: selected.requestId,
      });
      expect(state.binding).toMatchObject({ state: "live", origin: "owned" });
      expect(state.fakeSlack.canvasCreateCount).toBe(1);
      expect(state.publication).toMatchObject({
        requestId: selected.requestId,
        consumed: true,
        status: "published",
        bindingMatches: true,
        selectedAccessConfirmed: true,
        linkReceiptOutboxConfirmed: true,
      });
      const proof = state.publication?.confirmedPublicationProof;
      if (!proof) throw new Error("Publication label has no canonical selected-target proof");
      expect(proof).toMatchObject({
        documentId,
        documentProjectId: projectId,
        documentPublication: { provider: "slack", requestId: selected.requestId },
        selectedPrincipal: { kind: "channel", id: slack.workspace.channel },
      });
      expect(state.noticeOutbox).toContainEqual(
        expect.objectContaining({ id: proof.outboxId, status: "sent", confirmed: true }),
      );
      expect(state.accessReceipts).toContainEqual(
        expect.objectContaining({
          intent: "grant",
          status: "confirmed",
          principalKind: "channel",
          principalId: slack.workspace.channel,
        }),
      );
      expect((await slack.canvas(documentId)).blocks).toEqual(input.paragraphs);
      const card = await slack.cardState(task.id);
      const message = card.messages.find((row) => row.entity?.externalRefId === submitted.card.id);
      if (!message) throw new Error("Published Result card message missing");
      expect(documentLine(message, input.title)).toContain("Published to Canvas");
      const committed = await slack.coreState(task.id);
      await postSlackInteractivity(signed, slack.workspace, slack.accountIntegrationId, payload);
      await slack.cardPass();
      expect((await slack.coreState(task.id)).reviews).toEqual(committed.reviews);
      expect(
        (await client.e2e.getCanvasMirrorState.query({ ...scope, requestId: selected.requestId }))
          .publication?.confirmedPublicationProof,
      ).toEqual(proof);
    });
  } finally {
    await signed.dispose();
  }
  const document = await client.document.get.query({ projectId, documentId });
  expect(document.kind).toBe(GENERAL_DOCUMENT_KIND_NAME);
  expect(document.placement).toBe("library");
  return {
    task,
    card: submitted.card,
    documentId,
    documentRef: document.resultRef.replace(/-\d+$/, ""),
    revisionId: document.revision.id,
    version: document.version,
    requestId: selected.requestId,
  };
}
