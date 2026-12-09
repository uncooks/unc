// Covers PLAN-07.
import { expect, test } from "@playwright/test";
import { responds, script, submitsPlan, submitsResult } from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  cleanValidationPass,
  idleReplies,
  PLAN_APPROVED,
  SETTLEMENT,
} from "./helpers/behavioral-programs";
import { acceptResult, approvePlan, openResultReview } from "./helpers/behavioral-review";
import { assertResultCaseTurns, required } from "./helpers/behavioral-result-cases";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const SUMMARY = "Serve the soup at sixty-two degrees.";

test("PLAN-07 An Other task validates its Plan and Result", async ({ page }, info) => {
  test.setTimeout(300_000);
  await withBehavioralRuntime(
    page,
    info,
    { scenario: (unique) => behavioralScenario(unique) },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# Plan\n\nAnswer the serving temperature in the Result.\n"))
            .onEach(SETTLEMENT, responds("Validation settlement received."))
            .on(PLAN_APPROVED, submitsResult({ command_id: "plan-07-result", summary: SUMMARY })),
        ).build(),
      );
      // Every fresh round runs on its own validator instance.
      for (const [reviewer, summary] of [
        ["reviewer", "The Plan is clean."],
        ["reviewer_2", "The Result is clean."],
        ["reviewer_3", "The Result is still clean."],
      ] as const)
        await fixture.program(
          reviewer,
          idleReplies(script().turn(...cleanValidationPass(summary))).build(),
        );
      const task = () =>
        fixture.seeded.client.task.get.query({
          projectId: state.owner.projectId,
          id: fixture.task.id,
        });
      try {
        page.setDefaultTimeout(20_000);
        await fixture.boot();
        await test.step("PLAN-07-Setup-Dial", async () => {
          expect(await task()).toMatchObject({
            deliveryCode: "not_required",
            validationEffort: "off",
          });
          // Setup edits are ignored until the view can start the task.
          await expect(page.getByTestId("task-setup-primary")).toBeEnabled();
          await page.getByTestId("validation-effort-light").click();
          await expect(page.getByTestId("validation-effort-light")).toHaveAttribute(
            "aria-pressed",
            "true",
          );
          await expect.poll(async () => (await task())?.validationEffort).toBe("light");
          await fixture.go();
        });
        await test.step("PLAN-07-Automatic-Pass", async () => {
          const plan = await state.waitForPlan();
          const pass = await state.waitForValidation({
            kind: "plan",
            status: "completed",
            planId: plan.id,
          });
          expect(pass).toMatchObject({ automatic: true, findings: [] });
          await observer.waitForTurn("coordinator", SETTLEMENT);
          expect((await state.plans()).plans[0]?.approvalStatus).toBe("pending");
          expect(await state.phase()).toBe("plan");
        });
        await test.step("PLAN-07-Approve", async () => {
          await approvePlan(page);
          await expect
            .poll(async () => (await state.plans()).plans[0]?.approvalStatus)
            .toBe("approved");
          await observer.waitForPrompt("coordinator", PLAN_APPROVED);
        });
        let attemptId = "";
        let automaticPassId = "";
        await test.step("PLAN-07-Result-Pass", async () => {
          const result = required(await state.waitForAttempts(1), "Result");
          const attempt = required(result.attempts[0], "Result attempt");
          attemptId = attempt.id;
          const pass = await state.waitForValidation({
            kind: "result",
            status: "completed",
            attemptId,
          });
          automaticPassId = pass.id;
          expect(pass).toMatchObject({ automatic: true, findings: [] });
          await observer.waitForPrompt("reviewer_2", /Run a review pass for Result/);
          await expect
            .poll(async () => (await state.results()).currentResult?.attempts[0])
            .toMatchObject({ state: "submitted", validation: { status: "passed" } });
          expect(await state.phase()).toBe("assess");
          expect(
            (await state.artifacts()).artifacts.filter((row) => row.type === "commit"),
          ).toEqual([]);
          await openResultReview(page);
          await expect(
            page
              .getByTestId("result-panel")
              .getByRole("heading", { name: "Result review", exact: true }),
          ).toBeVisible();
          await page.keyboard.press("Escape");
        });
        await test.step("PLAN-07-Manual-Validate", async () => {
          await page.getByTestId("result-review-open-chevron").click();
          const validate = page.getByTestId("status-validate-code");
          await expect(validate).toContainText(/^Validate result/);
          await validate.click();
          const pass = await state.waitForValidation({
            kind: "result",
            status: "completed",
            attemptId,
            afterId: automaticPassId,
          });
          expect(pass).toMatchObject({ automatic: false, findings: [] });
          await observer.waitForPrompt("reviewer_3", /Run a review pass for Result/);
          expect((await state.results()).currentResult?.attempts[0]?.state).toBe("submitted");
        });
        await test.step("PLAN-07-Accept", async () => {
          await acceptResult(page);
          await state.waitForPhase("closed");
          expect((await state.task())?.taskState.outcome).toBe("success");
          expect((await state.results()).winningAcceptedResult?.attempts.at(-1)?.state).toBe(
            "accepted",
          );
          await assertResultCaseTurns(fixture, ["reviewer", "reviewer_2", "reviewer_3"]);
        });
      } finally {
        observer.dispose();
      }
    },
  );
});
