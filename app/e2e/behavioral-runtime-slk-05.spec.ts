// Covers SLK-05.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  bagRef,
  commits,
  editsFiles,
  proposesDocument,
  readAgentTurns,
  readsDocument,
  responds,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { releaseObservedCommit, required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { acceptResult } from "./helpers/behavioral-review";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import {
  connectSlack,
  DOCUMENT_UPDATED_NOTICE,
  liveCanvasDocument,
  slackScenario,
} from "./helpers/behavioral-slack";
import { behavioralState } from "./helpers/behavioral-state";
import { createGitLabWebhooks } from "./helpers/gitlab-webhooks";

const POSTMERGE_NOTICE = "The code Result is merged at";
const ROLLOUT = ["Enable the flag for staff.", "Enable the flag for everyone."];
const ROLLOUT_PROPOSED = [ROLLOUT[0], "Pause if the error rate doubles.", ROLLOUT[1]];
const ONCALL_FIRST = "Page the platform on-call.";
const ONCALL = [ONCALL_FIRST, "Open an incident channel."];
const ONCALL_AGENT = "Page the platform on-call and the flag owner.";
const ONCALL_SLACK = "Page the platform on-call through the pager rotation.";
const ONCALL_REPAIRED = "Page the platform on-call and the flag owner through the pager rotation.";
const PATH = "src/rollout/flag.ts";

const blocks = (body: string) => body.split(/\n{2,}/).map((block) => block.trim());

test("SLK-05 A post-merge Canvas conflict is repaired without a second merge", async ({
  page,
}, testInfo) => {
  test.setTimeout(720_000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      scenario: (id, provider) => {
        unique = id;
        return slackScenario(id, provider);
      },
    },
    async (fixture) => {
      const provider = required(fixture.provider, "Fake GitLab");
      const { client, projectId } = fixture.seeded;
      const state = behavioralState(fixture);
      const hooks = createGitLabWebhooks({
        provider,
        baseURL: required(testInfo.project.use.baseURL, "Playwright baseURL"),
      });
      const commitGate = fixture.gate("slk-05-commit");
      const repairGate = fixture.gate("slk-05-repair");
      // Holding the submission turn across the merge moves the coordinator's
      // closure memory review after the close, so teardown waits for it and the
      // post-merge repair retries while the task is still cleaning up.
      const busyGate = fixture.gate("slk-05-busy");
      await fixture.boot();
      await hooks.ensureRegistered(client, projectId);
      const slack = await connectSlack(fixture, { unique });
      try {
        const rollout = await liveCanvasDocument(fixture, slack, {
          title: "Rollout plan",
          paragraphs: ROLLOUT,
        });
        const oncall = await liveCanvasDocument(fixture, slack, {
          title: "On-call notes",
          paragraphs: ONCALL,
        });
        for (const live of [rollout, oncall]) {
          await client.document.attach.mutate({
            projectId,
            documentId: live.documentId,
            taskId: fixture.task.id,
            revisionId: live.revisionId,
            role: "dependency",
            agentAccess: "edit",
          });
        }
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .onEach(DOCUMENT_UPDATED_NOTICE, responds("Noted the document update."))
              .turn(submitsPlan("# Plan\n\nShip the rollout flag and update both Canvases."))
              .on(
                PLAN_APPROVED,
                readsDocument(rollout.documentRef, "rollout"),
                readsDocument(oncall.documentRef, "oncall"),
                editsFiles({ [PATH]: "export const rolloutFlag = true;\n" }),
                commits("Add the rollout flag", [PATH]),
                awaitsRelease(commitGate, { timeoutMs: 120_000 }),
                proposesDocument({
                  ref: bagRef("rollout.ref"),
                  body: ROLLOUT_PROPOSED.join("\n\n"),
                  rationale: "Add the pause rule the flag needs.",
                  saveAs: "rolloutProposal",
                }),
                proposesDocument({
                  ref: bagRef("oncall.ref"),
                  body: [ONCALL_AGENT, ...ONCALL.slice(1)].join("\n\n"),
                  rationale: "Page the flag owner too.",
                  saveAs: "oncallProposal",
                }),
                submitsResult({
                  command_id: "slk-05-result",
                  summary: "The rollout flag ships with both Canvas updates.",
                  include: [
                    bagRef("rolloutProposal.result_ref"),
                    bagRef("oncallProposal.result_ref"),
                  ],
                }),
                awaitsRelease(busyGate, { timeoutMs: 120_000 }),
              )
              .on(
                POSTMERGE_NOTICE,
                awaitsRelease(repairGate, { timeoutMs: 120_000 }),
                readsDocument(oncall.documentRef, "oncallLatest"),
                proposesDocument({
                  ref: bagRef("oncallLatest.ref"),
                  body: [ONCALL_REPAIRED, ...ONCALL.slice(1)].join("\n\n"),
                  rationale: "Page the flag owner through the pager rotation.",
                  saveAs: "oncallRepair",
                }),
                submitsResult({
                  command_id: "slk-05-repaired",
                  summary: "The on-call notes page the flag owner through the rotation.",
                  include: [bagRef("oncallRepair.result_ref")],
                }),
              ),
          ).build(),
        );
        await fixture.navigate();
        await fixture.go();
        const commit = await releaseObservedCommit(fixture, commitGate);
        const original = required(await state.waitForAttempts(1), "Submitted Result");
        await expect
          .poll(async () => (await state.results()).currentResult?.attempts[0]?.publication, {
            timeout: 120_000,
          })
          .toMatchObject({
            state: "designated",
            designation: { submittedHeadSha: commit.sha, pullRequestNumber: 1 },
          });
        const rolloutEditsBefore = (await slack.canvas(rollout.documentId)).edits;
        const repairNotices = async () =>
          (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).filter(
            (turn) => turn.input.includes(POSTMERGE_NOTICE),
          );
        const mrCreates = () =>
          provider.requests.filter(
            (request) => request.method === "POST" && request.path.endsWith("/merge_requests"),
          );
        await slack.editCanvas(oncall.documentId, {
          operation: "replace_matching_block",
          containsText: ONCALL_FIRST,
          markdown: ONCALL_SLACK,
        });
        await provider.mergeOnProvider(1);
        await hooks.deliver(hooks.mergeRequestHook(1));
        await state.waitForPhase("closed");
        await fixture.release(busyGate);

        await test.step("SLK-05-Partial-Apply", async () => {
          // The repair nudge's turn holds at the gate; its turn record lands after release.
          await fixture.waitForGate(repairGate, 180_000);
          expect((await slack.canvas(rollout.documentId)).blocks).toEqual(ROLLOUT_PROPOSED);
          expect((await slack.canvas(oncall.documentId)).blocks).toEqual([
            ONCALL_SLACK,
            ...ONCALL.slice(1),
          ]);
          const first = await client.document.get.query({
            projectId,
            documentId: rollout.documentId,
          });
          expect(blocks(first.body)).toEqual(ROLLOUT_PROPOSED);
          const second = await client.document.get.query({
            projectId,
            documentId: oncall.documentId,
          });
          expect(blocks(second.body)).toEqual([ONCALL_SLACK, ...ONCALL.slice(1)]);
          await state.waitForPhase("execute");
          expect((await state.results()).winningAcceptedResult).toBeFalsy();
        });

        await test.step("SLK-05-Repair-Without-Merge", async () => {
          await fixture.release(repairGate);
          await expect
            .poll(
              async () => {
                const current = (await state.results()).currentResult;
                return current?.id !== original.id && current?.attempts.at(-1)?.state;
              },
              { timeout: 120_000 },
            )
            .toBe("submitted");
          const replacement = required((await state.results()).currentResult, "Replacement Result");
          const repairedAttempt = required(replacement.attempts.at(-1), "Replacement attempt");
          const originalAttempt = required(original.attempts[0], "Original attempt");
          await page.reload();
          // Cards render from the cache before the task visit finishes
          // syncing, and rows the sync appends scroll the pinned transcript
          // under the pointer. Wait for the sync to finish, then for the pin
          // to the latest review controls, before clicking a card higher in
          // the viewport.
          await expect(page.getByTestId("result-review-open-primary")).toBeVisible();
          await expect(page.getByTestId("task-sync-status")).toHaveCount(0);
          await expect(page.getByTestId("result-review-open-primary")).toBeInViewport({ ratio: 1 });
          // A reader can still inspect the original Result; it cannot accept the repair.
          await page
            .getByTestId("result-card")
            .filter({ hasText: originalAttempt.summary })
            .getByRole("button", { name: "Open Result review", exact: true })
            .click();
          const historical = page
            .getByRole("dialog")
            .filter({ has: page.getByTestId("result-panel") });
          await expect(historical.getByText(originalAttempt.ref, { exact: true })).toBeVisible();
          await expect(
            historical.getByRole("button", { name: /^Accept( and merge)?$/ }),
          ).toHaveCount(0);
          await acceptResult(page, repairedAttempt);
          await expect
            .poll(
              async () => (await state.results()).winningAcceptedResult?.attempts.at(-1)?.state,
              {
                timeout: 180_000,
              },
            )
            .toBe("accepted");
          expect((await slack.canvas(oncall.documentId)).blocks).toEqual([
            ONCALL_REPAIRED,
            ...ONCALL.slice(1),
          ]);
          const second = await client.document.get.query({
            projectId,
            documentId: oncall.documentId,
          });
          expect(blocks(second.body)).toEqual([ONCALL_REPAIRED, ...ONCALL.slice(1)]);
          const rolloutCanvas = await slack.canvas(rollout.documentId);
          expect(rolloutCanvas.blocks).toEqual(ROLLOUT_PROPOSED);
          expect(rolloutCanvas.edits - rolloutEditsBefore).toBe(1);
          expect(mrCreates()).toHaveLength(1);
          expect(provider.mergeRequestState(1)).toBe("merged");
          expect(await repairNotices()).toHaveLength(1);
        });
        await assertScriptedTurns(fixture, ["coordinator"]);
      } finally {
        await slack.close();
      }
    },
  );
});
