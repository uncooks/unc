import { requestRuntimeResultRepair } from "./helpers/behavioral-slack-review";
// Covers SLK-08.
import { expect, test } from "@playwright/test";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import {
  ACCEPTED_CARD_STATUS,
  connectSlack,
  localDocument,
  proposalThread,
  slackScenario,
} from "./helpers/behavioral-slack";
import {
  awaitsRelease,
  bagRef,
  proposesDocument,
  readAgentTurns,
  readsDocument,
  submitsResult,
} from "./helpers/agent-script";

test("SLK-08 A signed Request changes modal preserves feedback and accepts a repaired Result", async ({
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
        const feedback = "Name the rollback command explicitly.";
        const repairGate = fixture.gate("slk-08-repair");
        const proposal = await proposalThread(slack, {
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
          documentRef: document.documentRef,
          body: "Tag the release.\n\nRoll back if needed.",
          commandId: "slk-08-first",
          extend: (program) =>
            program.on(
              feedback,
              awaitsRelease(repairGate, { timeoutMs: 120_000 }),
              readsDocument(document.documentRef, "latest"),
              proposesDocument({
                ref: bagRef("latest.ref"),
                body: "Tag the release.\n\nRevert the tag to roll back.",
                rationale: "Use the requested rollback command.",
              }),
              submitsResult({
                command_id: "slk-08-repaired",
                summary: "Names the rollback command.",
                include: [bagRef("proposal.result_ref")],
              }),
            ),
        });
        const repaired = await requestRuntimeResultRepair(fixture, slack, proposal.task, proposal, {
          feedback,
          repairGate,
        });
        await slack.pressCore(
          await slack.control(proposal.task.id, repaired.card.id, "result.accept"),
        );
        await slack.waitForCardStatus(proposal.task.id, repaired.card, ACCEPTED_CARD_STATUS);
        expect((await slack.cardState(proposal.task.id)).attempts.map((row) => row.state)).toEqual([
          "changes_requested",
          "accepted",
        ]);
        expect((await slack.coreState(proposal.task.id)).reviews).toHaveLength(2);
        const turns = await readAgentTurns(
          fixture.fakeAgentDir,
          fixture.branch("coordinator", proposal.task),
        );
        expect(turns.filter((turn) => turn.input.includes(feedback))).toHaveLength(1);
        expect(
          (await client.document.get.query({ projectId, documentId: document.documentId })).body,
        ).toContain("Revert the tag to roll back.");
      } finally {
        await slack.close();
      }
    },
  );
});
