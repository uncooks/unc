// Covers RES-05.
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
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  cleanValidationPass,
  idleReplies,
  PLAN_APPROVED,
  SETTLEMENT,
} from "./helpers/behavioral-programs";
import { acceptAndMergeResult, openResultReview } from "./helpers/behavioral-review";
import {
  assertScriptedTurns,
  observeAgentCommit,
  waitForAcceptedResult,
} from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { renderedTaskActionCredentials } from "./helpers/task-action";

test("RES-05 Document proposal goes stale before application", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        const task = scenario.tasks[0];
        if (!task) throw new Error("Default task missing");
        task.requirePlanApproval = false;
        task.validationEffort = "light";
        scenario.documentKinds = [{ name: "spec", description: "Project specification" }];
        scenario.documents = [
          {
            title: "Serving contract",
            kind: "spec",
            body: "# Contract\n\nKeep the existing service boundary.",
          },
        ];
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const documentId = fixture.seeded.documentIds[0];
      if (!documentId) throw new Error("Project document missing");
      const original = await fixture.seeded.client.document.get.query({
        projectId: fixture.seeded.projectId,
        documentId,
      });
      await fixture.seeded.client.document.attach.mutate({
        projectId: fixture.seeded.projectId,
        documentId,
        taskId: fixture.task.id,
        revisionId: original.revision.id,
        role: "dependency",
        agentAccess: "edit",
      });
      const documentRef = original.resultRef.replace(/-\d+$/, "");
      const initialCommit = fixture.gate("res-05-initial-commit");
      const rebase = fixture.gate("res-05-rebase-proposal");
      const proposalBody =
        "# Contract\n\nKeep the existing service boundary.\n\nDebounce refill requests.";
      const userBody =
        "# Contract\n\nKeep the existing service boundary.\n\nPreserve the user's overflow rule.";
      const rebasedBody =
        "# Contract\n\nKeep the existing service boundary.\n\nPreserve the user's overflow rule.\n\nDebounce refill requests.";
      const rebaseNotice = /The approved document changed after this proposal was created/;
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              submitsPlan(
                "# Document proposal\n\nUpdate the repository and propose the serving contract change.",
              ),
            )
            .on(
              PLAN_APPROVED,
              editsFiles({ "src/proposal-result.ts": "export const debounceMs = 500;\n" }),
              commits("test: implement refill debounce", ["src/proposal-result.ts"]),
              awaitsRelease(initialCommit, { timeoutMs: 120_000 }),
              readsDocument(documentRef),
              proposesDocument({
                ref: bagRef("document.ref"),
                body: proposalBody,
                rationale: "Document the refill debounce.",
                saveAs: "initialProposal",
              }),
              submitsResult({
                command_id: "res-05-attempt-1",
                summary: "Refill debounce and contract proposal.",
                include: [bagRef("initialProposal.result_ref")],
              }),
            )
            .on(
              rebaseNotice,
              readsDocument(documentRef, "latestDocument"),
              proposesDocument({
                ref: bagRef("latestDocument.ref"),
                body: rebasedBody,
                rationale: "Reapply the debounce after the owner's update.",
                saveAs: "rebasedProposal",
              }),
              awaitsRelease(rebase, { timeoutMs: 120_000 }),
              submitsResult({
                command_id: "res-05-attempt-2",
                summary: "Rebased contract proposal preserves the user's rule.",
                include: [bagRef("rebasedProposal.result_ref")],
              }),
            )
            .onEach(/^\[document updated\]/, responds("The current document revision is recorded."))
            .onEach(SETTLEMENT, responds("The clean validation is recorded.")),
        ).build(),
      );
      // Every fresh round runs on its own validator instance.
      for (const [handle, summary] of [
        ["reviewer", "The automatic Plan round is clean."],
        ["reviewer_2", "The repository and proposal are clean."],
      ] as const)
        await fixture.program(
          handle,
          idleReplies(script().turn(...cleanValidationPass(summary))).build(),
        );
      let initialProposalRef: string;
      let rebasedProposalRef: string;
      try {
        await fixture.boot();
        await fixture.go();
        await test.step("RES-05-Auto-Release-Notice", async () => {
          await fixture.waitForGate(initialCommit);
          await state.waitForPhase("execute");
          expect((await state.plans()).plans[0]?.approvalStatus).toBe("approved");
          const planRound = await state.waitForValidation({
            kind: "plan",
            status: "completed",
            roundStatus: "settled",
          });
          expect(planRound.automatic).toBe(true);
          await observer.waitForPrompt("coordinator", PLAN_APPROVED);
          expect(await observer.prompts("coordinator", PLAN_APPROVED)).toHaveLength(1);
        });
        await observeAgentCommit(fixture);
        await fixture.release(initialCommit);
        await test.step("RES-05-Proposal-Include", async () => {
          const result = await state.waitForAttempts(1);
          const attempt = result?.attempts[0];
          const proposal = attempt?.items.find((item) => item.type === "document_proposal");
          initialProposalRef = proposal?.displayMetadata.ref as string;
          expect(initialProposalRef).toMatch(/^unc:\/\/.*\/proposal\/\d+$/);
          expect(proposal?.role).toBe("primary");
          expect(attempt?.items).toContainEqual(
            expect.objectContaining({ type: "repository_snapshot", role: "primary" }),
          );
          await state.waitForValidation({
            kind: "result",
            status: "completed",
            roundStatus: "settled",
            attemptId: attempt?.id,
          });
          expect(
            (
              await fixture.seeded.client.document.get.query({
                projectId: fixture.seeded.projectId,
                documentId,
              })
            ).body,
          ).toBe(original.body);
        });
        const changed = await fixture.seeded.client.document.update.mutate({
          projectId: fixture.seeded.projectId,
          documentId,
          version: original.version,
          title: original.title,
          kind: original.kind,
          body: userBody,
          rationale: "Add the user's overflow requirement before acceptance.",
        });
        expect((await state.results()).currentResult?.attempts[0]?.state).toBe("submitted");
        await test.step("RES-05-Stale-Base-Change-Request", async () => {
          const result = (await state.results()).currentResult;
          if (!result?.currentAttemptId) throw new Error("Result missing");
          await expect(
            fixture.seeded.client.task.reviewResult.mutate({
              ...state.owner,
              resultId: result.id,
              attemptId: result.currentAttemptId,
              decision: "accept",
              ...(await renderedTaskActionCredentials(
                fixture.seeded.client,
                fixture.seeded.projectId,
                fixture.task.id,
                "accept_deliverable",
              )),
            }),
          ).rejects.toThrow("document proposal base is no longer current");
          const notice = await observer.waitForPrompt("coordinator", rebaseNotice);
          expect(notice.promptText).toContain(
            `Run \`doc get ${documentRef}\`, apply the change to that revision, create a new proposal with \`doc update\`, and submit a new Result.`,
          );
          await state.waitForPhase("execute");
          await expect
            .poll(async () => (await state.results()).currentResult?.attempts[0]?.state, {
              timeout: 40_000,
            })
            .toBe("changes_requested");
          await fixture.waitForGate(rebase);
          expect(await observer.prompts("coordinator", rebaseNotice)).toHaveLength(1);
          expect(
            (
              await fixture.seeded.client.document.get.query({
                projectId: fixture.seeded.projectId,
                documentId,
              })
            ).body,
          ).toBe(userBody);
        });
        await test.step("RES-05-Rebased-Resubmit", async () => {
          await fixture.release(rebase);
          const result = await state.waitForAttempts(2);
          const attempt = result?.attempts.at(-1);
          rebasedProposalRef = attempt?.items.find((item) => item.type === "document_proposal")
            ?.displayMetadata.ref as string;
          expect(rebasedProposalRef).toMatch(/^unc:\/\//);
          expect(rebasedProposalRef).not.toBe(initialProposalRef);
          expect(attempt?.items).toContainEqual(
            expect.objectContaining({ type: "repository_snapshot" }),
          );
          await expect
            .poll(
              async () =>
                (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).some(
                  (turn) =>
                    turn.input.includes(
                      "The approved document changed after this proposal was created",
                    ),
                ),
              { timeout: 40_000 },
            )
            .toBe(true);
          const repairTurn = (
            await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))
          ).find((turn) =>
            turn.input.includes("The approved document changed after this proposal was created"),
          );
          expect(repairTurn?.toolCalls.map((call) => call.name)).toEqual([
            "read",
            "update_document",
            "submit_result",
          ]);
          expect(repairTurn?.toolCalls[1]?.arguments).toMatchObject({
            ref: original.resultRef.replace(/-\d+$/, `-${changed.version}`),
            body: rebasedBody,
          });
        });
        await test.step("RES-05-Apply-On-Accept", async () => {
          await page.reload();
          await openResultReview(page);
          await expect(page.getByTestId("result-attempt-switcher")).toHaveText(/Attempt 2 of 2/);
          await expect
            .poll(
              async () => (await state.results()).currentResult?.attempts.at(-1)?.publication.state,
              {
                timeout: 40_000,
              },
            )
            .toBe("designated");
          const mainBefore = fixture.provider?.branchHead("main");
          await acceptAndMergeResult(page);
          await waitForAcceptedResult(fixture);
          expect(fixture.provider?.mergeRequestState(1)).toBe("merged");
          expect(fixture.provider?.branchHead("main")).not.toBe(mainBefore);
          const applied = await fixture.seeded.client.document.get.query({
            projectId: fixture.seeded.projectId,
            documentId,
          });
          expect(applied.version).toBe(original.version + 2);
          expect(applied.body).toBe(rebasedBody);
          const context = await fixture.seeded.client.document.proposalContext.query({
            proposalRef: rebasedProposalRef,
            contextProjectId: fixture.seeded.projectId,
          });
          expect(context).toBeDefined();
        });
        expect(await observer.prompts("coordinator", PLAN_APPROVED)).toHaveLength(1);
        await assertScriptedTurns(fixture, ["coordinator", "reviewer", "reviewer_2"]);
      } finally {
        observer.dispose();
      }
    },
  );
});
