// Covers SLK-10.
import { expect, test } from "@playwright/test";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import {
  ACCEPTED_CARD_STATUS,
  connectSlack,
  localDocument,
  proposalThread,
  slackScenario,
  submittedAttempt,
  SLACK_UI_TIMEOUT,
} from "./helpers/behavioral-slack";
import {
  awaitsRelease,
  bagRef,
  proposesDocument,
  readAgentTurns,
  readsDocument,
  submitsResult,
} from "./helpers/agent-script";

test("SLK-10 A stale signed Result control cannot accept a replacement attempt", async ({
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
      let diagnosticTaskId: string | undefined;
      const snapshots: { stage: string; state: Awaited<ReturnType<typeof slack.coreState>> }[] = [];
      const controls: {
        stage: string;
        control: Awaited<ReturnType<typeof slack.control>>;
        threadTs?: string;
      }[] = [];
      try {
        const document = await localDocument(fixture, "Release checklist", "Tag the release.");
        const feedback = "Name the rollback command explicitly.";
        const repairGate = fixture.gate("slk-10-repair");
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
          commandId: "slk-10-first",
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
                command_id: "slk-10-repaired",
                summary: "Names the rollback command.",
                include: [bagRef("proposal.result_ref")],
              }),
            ),
        });
        diagnosticTaskId = proposal.task.id;
        await slack.press(proposal.card, "publish");
        expect((await slack.coreState(proposal.task.id)).reviews).toHaveLength(0);
        const oldAccept = await slack.control(proposal.task.id, proposal.card.id, "result.accept");
        const opener = await slack.control(
          proposal.task.id,
          proposal.card.id,
          "result.request_changes_open",
        );
        const before = await slack.coreState(proposal.task.id);
        snapshots.push({ stage: "before-wrong-thread", state: before });
        controls.push({ stage: "wrong-thread", control: opener, threadTs: "1999999999.999999" });
        await slack.pressCore(opener, { threadTs: "1999999999.999999" });
        snapshots.push({
          stage: "after-wrong-thread",
          state: await slack.coreState(proposal.task.id),
        });
        expect((await slack.coreState(proposal.task.id)).modals).toEqual(before.modals);
        expect((await slack.coreState(proposal.task.id)).reviews).toEqual(before.reviews);
        snapshots.push({
          stage: "before-correct-thread",
          state: await slack.coreState(proposal.task.id),
        });
        controls.push({ stage: "correct-thread", control: opener });
        await slack.pressCore(opener);
        snapshots.push({
          stage: "after-correct-thread",
          state: await slack.coreState(proposal.task.id),
        });
        await expect
          .poll(async () => (await slack.coreState(proposal.task.id)).modals.length, {
            timeout: SLACK_UI_TIMEOUT,
          })
          .toBe(1);
        const replayModal = await slack.submitFeedback(proposal.task.id, feedback);
        await fixture.waitForGate(repairGate, 120_000);
        expect((await slack.cardState(proposal.task.id)).attempts[0]?.state).toBe(
          "changes_requested",
        );
        expect((await slack.coreState(proposal.task.id)).reviews).toHaveLength(1);
        await fixture.release(repairGate);
        const repaired = await submittedAttempt(slack, proposal.task.id, 2);
        const historical = await slack.coreState(proposal.task.id);
        await slack.pressCore(oldAccept);
        await expect
          .poll(async () => (await slack.coreState(proposal.task.id)).refusedCount)
          .toBeGreaterThan(historical.refusedCount);
        await replayModal();
        await slack.cardPass();
        expect((await slack.coreState(proposal.task.id)).reviews).toEqual(historical.reviews);
        expect((await slack.cardState(proposal.task.id)).attempts.map((row) => row.state)).toEqual([
          "changes_requested",
          "submitted",
        ]);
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
      } catch (error) {
        await testInfo.attach("SLK-10-signed-control-state", {
          contentType: "application/json",
          body: Buffer.from(
            JSON.stringify(
              {
                controls,
                snapshots,
                failure: diagnosticTaskId ? await slack.coreState(diagnosticTaskId) : null,
              },
              null,
              2,
            ),
          ),
        });
        throw error;
      } finally {
        await slack.close();
      }
    },
  );
});
