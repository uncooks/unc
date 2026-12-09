// Covers RES-02.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  callsTool,
  commits,
  decidesFindings,
  editsFiles,
  finishesValidation,
  readAgentTurns,
  reportsFindings,
  responds,
  script,
  submitsPlan,
  submitsResult,
  updatesFindings,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  cleanValidationPass,
  idleReplies,
  PLAN_APPROVED,
  SETTLEMENT,
} from "./helpers/behavioral-programs";
import { acceptResult, answerFindingOption } from "./helpers/behavioral-review";
import {
  assertResultCaseTurns,
  releaseObservedCommit,
  scriptBag,
  startResultCase,
} from "./helpers/behavioral-result-cases";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const PATH = "src/tray/disputed-window.ts";
const REASON = "The requested wider window changes the agreed thermostat scope.";
const EXTEND = "Extend the thermostat scope and implement the wider window.";

test("RES-02 A disputed finding goes to the user", async ({ page }, info) => {
  test.setTimeout(360_000);
  let slug = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        slug = scenario.slug;
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const original = `unc://${slug}/validation/1/1`;
      const successor = `unc://${slug}/validation/2/1`;
      const firstCommit = fixture.gate("res-02-initial-commit");
      const disputeReady = fixture.gate("res-02-dispute-ready");
      const secondCommit = fixture.gate("res-02-disputed-commit");
      const reverifyGate = fixture.gate("res-02-reverify");
      const answerCommit = fixture.gate("res-02-answer-commit");
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# Plan\n\nImplement the thermostat window and review its scope.\n"))
            .on(
              PLAN_APPROVED,
              editsFiles({ [PATH]: "export const window = 1;\n" }),
              commits("fix: implement initial window", [PATH]),
              awaitsRelease(firstCommit, { timeoutMs: 120_000 }),
              submitsResult({ command_id: "res-02-1", summary: "Initial thermostat window." }),
            )
            .on(
              SETTLEMENT,
              callsTool(
                "finding_decision",
                { ref: original, decision: "wont_fix" },
                { expectError: "wont_fix requires text", saveAs: "missingReason" },
              ),
              decidesFindings([original], "wont_fix", REASON),
              responds("The scope finding is disputed."),
              awaitsRelease(disputeReady, { timeoutMs: 120_000 }),
              editsFiles({ [PATH]: "export const window = 2;\n" }),
              commits("fix: record disputed window implementation", [PATH]),
              awaitsRelease(secondCommit, { timeoutMs: 120_000 }),
              submitsResult({ command_id: "res-02-2", summary: "Window scope disputed." }),
            )
            .on(
              SETTLEMENT,
              callsTool(
                "submit_result",
                { command_id: "res-02-undecided", summary: "Premature successor submission." },
                { expectError: "submit_result_undecided_findings" },
              ),
              callsTool("finding_decision", {
                ref: successor,
                decision: "needs_decision",
                comment: "Should the thermostat scope include the wider window?",
                options: [
                  "Keep the agreed narrow window and do not implement the wider window.",
                  EXTEND,
                ],
              }),
              callsTool(
                "submit_result",
                {
                  command_id: "res-02-pending",
                  summary: "Submission while the scope answer is pending.",
                },
                { expectError: "submit_result_pending_finding_decisions" },
              ),
              responds("Waiting for the user's scope answer."),
            )
            .on(
              /Finding decision for/,
              decidesFindings([successor], "fixed"),
              editsFiles({ [PATH]: "export const window = 3;\n" }),
              commits("fix: implement the user's wider window", [PATH]),
              awaitsRelease(answerCommit, { timeoutMs: 120_000 }),
              submitsResult({ command_id: "res-02-3", summary: "Implemented the scope answer." }),
            )
            .onEach(SETTLEMENT, responds("Validation settlement received.")),
        ).build(),
      );
      await fixture.program(
        "reviewer",
        idleReplies(
          script()
            .turn(
              reportsFindings([
                {
                  severity: "MAJOR",
                  title: "The wider window needs a scope decision",
                  detail: "The window remains narrower than requested.",
                },
              ]),
              ...cleanValidationPass("A MAJOR window finding remains."),
            )
            .turn(
              awaitsRelease(reverifyGate, { busy: true, timeoutMs: 120_000 }),
              updatesFindings(
                "assigned",
                "still_present",
                "The disputed wider window is still missing.",
              ),
              finishesValidation("The disputed scope finding is still present."),
              responds("Scope finding confirmed."),
            )
            .turn(
              updatesFindings(
                "assigned",
                "resolved",
                "The user-authorized wider window is implemented.",
              ),
              ...cleanValidationPass("The user-authorized wider window is correct."),
            ),
        ).build(),
      );
      try {
        await startResultCase(fixture, page, "medium");
        await releaseObservedCommit(fixture, firstCommit);
        await state.waitForAttempts(1);
        const first = await state.waitForValidation({ kind: "result", status: "completed" });
        expect(first.findings[0]?.ref).toBe(original);

        await test.step("RES-02-Wont-Fix-Reason", async () => {
          await fixture.waitForGate(disputeReady);
          expect((await scriptBag(fixture)).missingReason).toMatchObject({
            error: expect.stringContaining("wont_fix requires text"),
          });
          expect(
            (await state.validations()).validations.find((row) => row.id === first.id)?.findings[0],
          ).toMatchObject({ decision: "wont_fix", note: { text: REASON } });
        });
        await test.step("RES-02-Dispute-Reaches-Reverifier", async () => {
          await fixture.release(disputeReady);
          await releaseObservedCommit(fixture, secondCommit);
          await state.waitForAttempts(2);
          await fixture.waitForGate(reverifyGate);
          const prompt = await observer.waitForPrompt("reviewer", /re-verification/i);
          expect(prompt.promptText).toContain(original);
          expect(prompt.promptText).toContain(REASON);
          expect(prompt.promptText).toMatch(/disputed|wont_fix/i);
          const pass = await state.waitForValidation({
            kind: "result",
            status: "running",
            afterId: first.id,
          });
          expect(pass.purpose).toBe("reverify");
        });
        let replacementValidationId = "";
        await test.step("RES-02-Still-Present-Successor", async () => {
          await fixture.release(reverifyGate);
          const pass = await state.waitForValidation({
            kind: "result",
            status: "completed",
            afterId: first.id,
          });
          replacementValidationId = pass.id;
          expect(pass.findings[0]?.ref).toBe(successor);
          expect(
            (await state.validations()).validations.find((row) => row.id === first.id)?.findings[0],
          ).toMatchObject({ status: "closed", closedReason: "superseded" });
          await expect
            .poll(async () => (await scriptBag(fixture, "reviewer")).successorRefs, {
              timeout: 40_000,
            })
            .toEqual([successor]);
        });
        await test.step("RES-02-Undecided-Blocks-Submit", async () => {
          await observer.waitForTurn("coordinator", /reported on unc:\/\/\S+\/validation\/2\b/);
          await expect
            .poll(
              async () =>
                (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator")))
                  .flatMap((turn) => turn.toolCalls)
                  .find((call) => call.expectedError === "submit_result_undecided_findings"),
              { timeout: 40_000 },
            )
            .toMatchObject({ error: expect.stringContaining(successor) });
        });
        await test.step("RES-02-Needs-Decision-Blocks-Resubmit", async () => {
          const cards = await fixture.seeded.client.task.findingDecisionCards.query(state.owner);
          expect(cards).toEqual([
            expect.objectContaining({ ref: successor, options: expect.arrayContaining([EXTEND]) }),
          ]);
          const refusal = (
            await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))
          )
            .flatMap((turn) => turn.toolCalls)
            .find((call) => call.expectedError === "submit_result_pending_finding_decisions");
          expect(refusal?.error).toContain("submit_result_pending_finding_decisions");
          expect((await state.results()).currentResult?.attempts).toHaveLength(2);
        });
        await test.step("RES-02-Answer-Extend-Scope", async () => {
          await answerFindingOption(page, "The wider window needs a scope decision", 2);
          const prompt = await observer.waitForPrompt("coordinator", /Finding decision for/);
          expect(prompt.promptText).toContain(`The user answered: ${EXTEND}`);
          expect(prompt.promptText).toContain(
            `Act on this answer, then record finding_decision fixed on ${successor}.`,
          );
          await fixture.waitForGate(answerCommit);
        });
        await test.step("RES-02-Accept", async () => {
          await releaseObservedCommit(fixture, answerCommit);
          const result = await state.waitForAttempts(3);
          const attempt = result?.attempts.at(-1);
          if (!attempt) throw new Error("Third attempt missing");
          await observer.waitForTurn("coordinator", "Finding decision for");
          const automatic = await state.waitForValidation({
            kind: "result",
            status: "completed",
            attemptId: attempt.id,
            afterId: replacementValidationId,
          });
          expect(automatic.automatic).toBe(true);
          expect(automatic.purpose).toBe("reverify");
          expect(automatic.findings).toHaveLength(0);
          expect((await state.validations()).validations).toHaveLength(3);
          expect((await state.validations()).validationOutlook.result?.freshRemaining).toBe(1);
          expect(
            (await state.validations()).validations
              .flatMap((row) => row.findings)
              .find((row) => row.ref === successor),
          ).toMatchObject({ status: "closed", closedReason: "resolved" });
          await acceptResult(page);
          await state.waitForPhase("closed");
          expect((await state.task())?.taskState.outcome).toBe("success");
          await assertResultCaseTurns(fixture);
        });
      } finally {
        observer.dispose();
      }
    },
  );
});
