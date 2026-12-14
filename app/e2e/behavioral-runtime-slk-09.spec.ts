// Covers SLK-09.
import { expect, test } from "@playwright/test";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import {
  ACCEPTED_CARD_STATUS,
  connectSlack,
  localDocument,
  slackScenario,
  submittedAttempt,
} from "./helpers/behavioral-slack";
import {
  awaitsRelease,
  bagRef,
  proposesDocument,
  readsDocument,
  script,
  submitsResult,
} from "./helpers/agent-script";
import { idleReplies } from "./helpers/behavioral-programs";

test("SLK-09 A core Result create reconciles before a signed Accept updates the same message", async ({
  page,
}, testInfo) => {
  test.setTimeout(420_000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      scenario: (id) => {
        unique = id;
        return slackScenario(id);
      },
    },
    async (fixture) => {
      await fixture.boot();
      const slack = await connectSlack(fixture, { unique });
      const { client, projectId } = fixture.seeded;
      try {
        const document = await localDocument(fixture, "Release checklist", "Tag the release.");
        const submitGate = fixture.gate("slk-09-submit");
        const task = await slack.startThread({
          prepare: async (task) => {
            await client.document.attach.mutate({
              projectId,
              documentId: document.documentId,
              taskId: task.id,
              revisionId: document.revisionId,
              role: "dependency",
              agentAccess: "edit",
            });
          },
          text: `Add rollback to ${document.documentRef}`,
          program: () =>
            idleReplies(
              script().turn(
                awaitsRelease(submitGate, { timeoutMs: 120_000 }),
                readsDocument(document.documentRef),
                proposesDocument({
                  ref: bagRef("document.ref"),
                  body: "Tag the release.\n\nRevert the tag to roll back.",
                  rationale: "Add a rollback command.",
                }),
                submitsResult({
                  command_id: "slk-09-local",
                  summary: "Adds rollback.",
                  include: [bagRef("proposal.result_ref")],
                }),
              ),
            ).build(),
        });
        await fixture.waitForGate(submitGate, 120_000);
        const main = (await slack.coreState(task.id)).channels.find((row) => !row.side);
        if (!main) throw new Error("Core main channel missing");
        await client.e2e.loseSlackResultCreateResponse.mutate({
          projectId,
          taskId: task.id,
          integrationId: slack.projectIntegrationId,
          channelId: main.id,
        });
        await fixture.release(submitGate);
        const proposal = await submittedAttempt(slack, task.id);
        const reconciled = await slack.coreState(task.id);
        expect(reconciled.resultCreateFault).toMatchObject({ remaining: 0, lost: 1 });
        expect((await slack.cardState(task.id)).messages).toHaveLength(1);
        expect(reconciled.outbox.filter((row) => row.op === "result_card")).toEqual([
          expect.objectContaining({ status: "sent" }),
        ]);
        const replay = await slack.pressCore(
          await slack.control(task.id, proposal.card.id, "result.accept"),
        );
        const accepted = await slack.waitForCardStatus(
          task.id,
          proposal.card,
          ACCEPTED_CARD_STATUS,
        );
        expect(accepted.ts).toBe(proposal.card.messageTs);
        const settled = await slack.coreState(task.id);
        await replay();
        await slack.cardPass();
        expect((await slack.coreState(task.id)).reviews).toEqual(settled.reviews);
        expect((await slack.cardState(task.id)).messages).toHaveLength(1);
        expect(
          (await client.document.get.query({ projectId, documentId: document.documentId })).body,
        ).toContain("Revert the tag to roll back.");
      } finally {
        await slack.close();
      }
    },
  );
});
