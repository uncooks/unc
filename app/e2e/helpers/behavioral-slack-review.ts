import { expect } from "@playwright/test";
import type { BehavioralRuntime, BehavioralTask } from "./behavioral-runtime";
import {
  ACCEPTED_CARD_STATUS,
  submittedAttempt,
  SLACK_UI_TIMEOUT,
  type BehavioralSlack,
} from "./behavioral-slack";

/** Current signed feedback and a genuinely submitted replacement, without deciding that replacement. */
export async function requestRuntimeResultRepair(
  fixture: BehavioralRuntime,
  slack: BehavioralSlack,
  task: BehavioralTask,
  initial: Awaited<ReturnType<typeof submittedAttempt>>,
  input: { feedback: string; repairGate: string },
) {
  const oldAccept = await slack.control(task.id, initial.card.id, "result.accept");
  const opener = await slack.control(task.id, initial.card.id, "result.request_changes_open");
  const before = await slack.coreState(task.id);
  await slack.pressCore(opener, { threadTs: "1999999999.999999" });
  expect((await slack.coreState(task.id)).modals).toEqual(before.modals);
  expect((await slack.coreState(task.id)).reviews).toEqual(before.reviews);
  await slack.pressCore(opener);
  await expect
    .poll(async () => (await slack.coreState(task.id)).modals.length, {
      timeout: SLACK_UI_TIMEOUT,
    })
    .toBe(1);
  const replayModal = await slack.submitFeedback(task.id, input.feedback);
  await fixture.waitForGate(input.repairGate, 120_000);
  expect((await slack.cardState(task.id)).attempts[0]?.state).toBe("changes_requested");
  expect((await slack.coreState(task.id)).reviews).toHaveLength(1);
  await fixture.release(input.repairGate);
  const repaired = await submittedAttempt(slack, task.id, 2);
  const historical = await slack.coreState(task.id);
  await slack.pressCore(oldAccept);
  await replayModal();
  await slack.cardPass();
  expect((await slack.coreState(task.id)).reviews).toEqual(historical.reviews);
  expect((await slack.cardState(task.id)).attempts.map((row) => row.state)).toEqual([
    "changes_requested",
    "submitted",
  ]);
  return repaired;
}

/** Plain signed Accept applies the exact proposal to Library without creating any Canvas. */
export async function acceptRuntimeLibraryProposal(
  fixture: BehavioralRuntime,
  slack: BehavioralSlack,
  task: BehavioralTask,
  initial: Awaited<ReturnType<typeof submittedAttempt>>,
  input: { documentId: string; version: number; expectedBody: string },
) {
  const { client, projectId } = fixture.seeded;
  const before = await slack.coreState(task.id);
  expect(initial.message.entity?.primaryActions.map((action) => action.actionId)).toEqual([
    "unc_capability:result.request_changes_open",
    "unc_capability:result.publish",
  ]);
  await slack.pressCore(await slack.control(task.id, initial.card.id, "result.publish"));
  await slack.cardPass();
  expect((await slack.coreState(task.id)).reviews).toEqual(before.reviews);
  expect((await slack.cardState(task.id)).attempts[0]?.state).toBe("submitted");
  expect(
    (await client.document.get.query({ projectId, documentId: input.documentId })).version,
  ).toBe(input.version);
  const replay = await slack.pressCore(
    await slack.control(task.id, initial.card.id, "result.accept"),
  );
  const accepted = await slack.waitForCardStatus(task.id, initial.card, ACCEPTED_CARD_STATUS);
  expect(accepted.ts).toBe(initial.card.messageTs);
  expect(accepted.entity?.primaryActions).toEqual([]);
  const applied = await client.document.get.query({
    projectId,
    documentId: input.documentId,
  });
  expect(applied.body).toContain(input.expectedBody);
  const settled = await slack.coreState(task.id);
  expect(settled.reviews).toHaveLength(1);
  expect((await slack.cardState(task.id)).fakeSlack.noCanvasCalls).toBe(true);
  await replay();
  await slack.cardPass();
  expect((await slack.coreState(task.id)).reviews).toEqual(settled.reviews);
  expect(
    (await client.document.get.query({ projectId, documentId: input.documentId })).version,
  ).toBe(applied.version);
  expect((await slack.cardState(task.id)).messages).toHaveLength(1);
}
