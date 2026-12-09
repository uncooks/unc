import { publishedRuntimeCanvas } from "./helpers/behavioral-canvas-publication";
// Covers SLK-02.
import { memoryChanges } from "./helpers/behavioral-memory";
import { required } from "./helpers/behavioral-result-cases";
import { expect, test } from "@playwright/test";
import {
  bagRef,
  awaitsRelease,
  callsTool,
  proposesDocument,
  readAgentTurns,
  readsDocument,
  submitsResult,
} from "./helpers/agent-script";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { acceptResult } from "./helpers/behavioral-review";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import {
  ACCEPTED_CARD_STATUS,
  connectSlack,
  proposalThread,
  slackScenario,
  SLACK_UI_TIMEOUT,
  submittedAttempt,
} from "./helpers/behavioral-slack";

const FIRST_STEP = "Tag the release.";
const CHECKLIST = [FIRST_STEP, "Build the artifacts.", "Announce the release."];
const AGENT_WORDING = "Tag the release from main.";
const SLACK_WORDING = "Tag the release after the code freeze.";
const MERGED_WORDING = "Tag the release from main after the code freeze.";
const REST = CHECKLIST.slice(1);
const MEMORY_BASE = "Release tags are created after CI passes.";
const MEMORY_PROPOSED = "Release tags are created from main after CI passes.";
const MEMORY_CURRENT = "Release tags are created after code freeze and CI passes.";

test("SLK-02 A Slack edit overlaps the proposal", async ({ page }, testInfo) => {
  test.setTimeout(480_000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      scenario: (id) => {
        unique = id;
        const scenario = slackScenario(id);
        return {
          ...scenario,
          memoryKinds: [{ name: "convention", description: "Release conventions" }],
          memories: [
            { kind: "convention", description: "Release tagging convention", content: MEMORY_BASE },
          ],
        };
      },
    },
    async (fixture) => {
      await fixture.boot();
      const slack = await connectSlack(fixture, { unique });
      const { client, projectId } = fixture.seeded;
      const blocksOf = async (documentId: string) =>
        (await client.document.get.query({ projectId, documentId })).body
          .split(/\n{2,}/)
          .map((block) => block.trim());
      try {
        const published = await publishedRuntimeCanvas(fixture, slack, {
          title: "Release checklist",
          paragraphs: CHECKLIST,
          stepName: "SLK-02-Published-Canvas",
        });
        const { documentRef, documentId } = published;
        const repairNotice = `doc get ${documentRef}`;
        const memoryId = required(fixture.seeded.memoryIds[0], "Release memory");
        const memory = required(
          await client.memory.get.query({ projectId, id: memoryId }),
          "Shared release memory",
        );
        const documentGate = fixture.gate("slk-02-document-repair");
        const second = await proposalThread(slack, {
          text: `Say where the first step of ${documentRef} tags from`,
          documentRef,
          body: [AGENT_WORDING, ...REST].join("\n\n"),
          commandId: "slk-02-reword",
          prepare: async (task) => {
            await client.document.attach.mutate({
              projectId,
              documentId,
              taskId: task.id,
              revisionId: published.revisionId,
              role: "dependency",
              agentAccess: "edit",
            });
          },
          beforeSubmit: [
            callsTool("get_memory", { id: memory.seq }),
            callsTool("update_memory", {
              id: memory.seq,
              content: MEMORY_PROPOSED,
              rationale: "Record the reusable release source branch.",
            }),
          ],
          extend: (program) =>
            program.on(
              repairNotice,
              awaitsRelease(documentGate, { timeoutMs: 120_000 }),
              readsDocument(documentRef, "latest"),
              proposesDocument({
                ref: bagRef("latest.ref"),
                body: [MERGED_WORDING, ...REST].join("\n\n"),
                rationale: "Keep the Slack wording and say where the tag comes from.",
              }),
              submitsResult({
                command_id: "slk-02-repaired",
                summary: "Rewords the first step on top of the Slack edit.",
                include: [bagRef("proposal.result_ref")],
              }),
            ),
        });
        const branch = fixture.branch("coordinator", second.task);
        const repairNotices = async () =>
          (await readAgentTurns(fixture.fakeAgentDir, branch)).filter((turn) =>
            turn.input.includes(repairNotice),
          );

        await test.step("SLK-02-Thread-Memory-Direct", async () => {
          const changes = (await memoryChanges(fixture, second.task)).changes;
          expect(changes.filter((entry) => entry.source === "stage")).toEqual([]);
          expect(changes).toContainEqual(
            expect.objectContaining({ source: "changelog", seq: memory.seq, status: "applied" }),
          );
          expect((await client.memory.get.query({ projectId, id: memoryId }))?.content).toBe(
            MEMORY_PROPOSED,
          );
        });
        await client.memory.update.mutate({ projectId, id: memoryId, content: MEMORY_CURRENT });
        await slack.editCanvas(documentId, {
          operation: "replace_matching_block",
          containsText: FIRST_STEP,
          markdown: SLACK_WORDING,
        });
        const memoryNotices = async () =>
          (await readAgentTurns(fixture.fakeAgentDir, branch)).filter((turn) =>
            turn.input.includes("Your staged memory changes need repair before acceptance."),
          );
        const editsBeforeConflict = (await slack.canvas(documentId)).calls.canvasesEdit;
        await fixture.navigate(second.task);
        await acceptResult(page);

        await test.step("SLK-02-Conflict-Repair-Nudge", async () => {
          await fixture.waitForGate(documentGate);
          await expect
            .poll(async () => (await slack.cardState(second.task.id)).attempts[0]?.state, {
              timeout: SLACK_UI_TIMEOUT,
            })
            .toBe("changes_requested");
          const state = await slack.cardState(second.task.id);
          expect(state.items.filter((item) => item.attemptId === state.attempts[0]?.id)).toEqual([
            expect.objectContaining({ documentId, proposalState: "conflicted" }),
          ]);
          expect((await slack.canvas(documentId)).blocks).toEqual([SLACK_WORDING, ...REST]);
          expect(await blocksOf(documentId)).toEqual([SLACK_WORDING, ...REST]);
          expect((await slack.canvas(documentId)).calls.canvasesEdit).toBe(editsBeforeConflict);
          await fixture.release(documentGate);
          await expect
            .poll(async () => (await repairNotices()).length, { timeout: SLACK_UI_TIMEOUT })
            .toBe(1);
        });

        await test.step("SLK-02-Repaired-Resubmission", async () => {
          const repaired = await submittedAttempt(slack, second.task.id, 2);
          expect(repaired.items).toEqual([
            expect.objectContaining({
              registeredType: "document_proposal",
              documentId,
              proposalState: "pending",
            }),
          ]);
          const editsBefore = (await slack.canvas(documentId)).calls.canvasesEdit;
          await page.reload();
          await acceptResult(page);
          await expect
            .poll(async () => (await slack.cardState(second.task.id)).attempts.at(-1)?.state, {
              timeout: SLACK_UI_TIMEOUT,
            })
            .toBe("accepted");
          const canvas = await slack.canvas(documentId);
          expect(canvas.blocks).toEqual([MERGED_WORDING, ...REST]);
          expect(canvas.calls.canvasesEdit - editsBefore).toBe(1);
          expect(await blocksOf(documentId)).toEqual(canvas.blocks);
          expect(
            (await slack.cardState(second.task.id)).attempts.map((attempt) => attempt.state),
          ).toEqual(["changes_requested", "accepted"]);
          expect(await repairNotices()).toHaveLength(1);
          expect(await memoryNotices()).toHaveLength(0);
          expect((await client.memory.get.query({ projectId, id: memoryId }))?.content).toBe(
            MEMORY_CURRENT,
          );
          await slack.waitForCardStatus(second.task.id, repaired.card, ACCEPTED_CARD_STATUS);
        });
        await assertScriptedTurns(fixture, ["coordinator"], published.task);
        await assertScriptedTurns(fixture, ["coordinator"], second.task);
      } finally {
        await slack.close();
      }
    },
  );
});
