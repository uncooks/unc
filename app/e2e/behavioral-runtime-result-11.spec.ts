// Covers RES-11.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  bagRef,
  callsTool,
  responds,
  script,
  submitsResult,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { cleanValidationPass, idleReplies, SETTLEMENT } from "./helpers/behavioral-programs";
import { acceptResult } from "./helpers/behavioral-review";
import { assertResultCaseTurns, required } from "./helpers/behavioral-result-cases";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const SUMMARY = "The serving report is ready for review.";
const EFFORT_SET = "res-11-effort-set";

test("RES-11 The user validates a Collab Result", async ({ page }, info) => {
  test.setTimeout(300_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      scenario: (unique) => {
        const scenario = behavioralScenario(unique);
        scenario.workflow.isCollabWorkflow = true;
        const task = required(scenario.tasks[0], "Scenario task");
        task.requirePlanApproval = false;
        // A Collab's agents share one scratch workspace, so each names its script.
        for (const role of scenario.roles)
          role.systemPrompt = `UNC_E2E_FAKE_AGENT_BRANCH=${role.isValidator ? "reviewer" : "coordinator"}\n${role.systemPrompt}`;
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              // The report waits until the user has set the effort.
              awaitsRelease(EFFORT_SET, { timeoutMs: 120_000 }),
              callsTool(
                "create_document",
                {
                  title: "Serving report",
                  kind: "general",
                  body: "# Serving\n\nServe the soup at sixty-two degrees.",
                  rationale: "Record the serving temperature.",
                },
                { saveAs: "report" },
              ),
              submitsResult({
                command_id: "res-11-result",
                summary: SUMMARY,
                include: [bagRef("report.result_ref")],
              }),
            )
            .onEach(SETTLEMENT, responds("Result validation settlement received.")),
        ).build(),
      );
      // Every validator instance of the Collab reads the same script: the
      // automatic pass, then the manual pass on a fresh instance.
      await fixture.program(
        "reviewer",
        idleReplies(
          script()
            .turn(...cleanValidationPass("The serving report is clean."))
            .turn(...cleanValidationPass("The serving report is still clean.")),
        ).build(),
      );
      const task = () =>
        fixture.seeded.client.task.get.query({
          projectId: state.owner.projectId,
          id: fixture.task.id,
        });
      try {
        page.setDefaultTimeout(20_000);
        await fixture.boot();
        await fixture.go();
        let attemptId = "";
        let resultId = "";
        let automaticPass: { id: string; validatorAgentId: number | null } | null = null;
        await test.step("RES-11-Sidebar-Dial", async () => {
          expect(await task()).toMatchObject({
            kind: "collab",
            deliveryCode: "not_required",
            validationEffort: "off",
          });
          const dial = page.getByTestId("task-setting-validation");
          await expect(dial).toHaveAttribute("aria-label", "Validation effort: Off");
          await dial.click();
          const light = page.getByTestId("task-setting-validation-light");
          await expect(light).toContainText("One fresh pass on the result.");
          await expect(light).not.toContainText("plan");
          await light.click();
          // A radio item keeps the menu open.
          await page.keyboard.press("Escape");
          await expect(light).toBeHidden();
          await expect(dial).toHaveAttribute("aria-label", "Validation effort: Light");
          await expect.poll(async () => (await task())?.validationEffort).toBe("light");
          await fixture.release(EFFORT_SET);
        });
        await test.step("RES-11-Automatic-Pass", async () => {
          const result = required(await state.waitForAttempts(1), "Result");
          const attempt = required(result.attempts[0], "Result attempt");
          attemptId = attempt.id;
          resultId = result.id;
          expect(attempt).toMatchObject({ state: "submitted", summary: SUMMARY });
          const pass = await state.waitForValidation({
            kind: "result",
            status: "completed",
            attemptId,
          });
          expect(pass).toMatchObject({ automatic: true, findings: [] });
          automaticPass = pass;
          await observer.waitForTurn("coordinator", SETTLEMENT);
          expect((await state.results()).currentResult?.attempts[0]?.state).toBe("submitted");
        });
        await test.step("RES-11-Manual-Validate", async () => {
          const first = required(automaticPass, "Automatic pass");
          await page.getByTestId("result-review-open-chevron").click();
          const validate = page.getByTestId("status-validate-code");
          await expect(validate).toContainText(/^Validate result/);
          await validate.click();
          const pass = await state.waitForValidation({
            kind: "result",
            status: "completed",
            attemptId,
            afterId: first.id,
          });
          expect(pass).toMatchObject({ automatic: false, findings: [] });
          expect(pass.validatorAgentId).not.toBe(first.validatorAgentId);
          expect((await state.results()).currentResult?.attempts[0]?.state).toBe("submitted");
        });
        await test.step("RES-11-Accept-Checkpoint", async () => {
          await acceptResult(page);
          // An accepted Collab checkpoint is neither open nor the winner before close.
          await expect.poll(async () => (await state.results()).currentResult).toBeNull();
          const view = await fixture.seeded.client.project.getResultView.query({
            projectId: state.owner.projectId,
            resultId,
          });
          expect(view?.attempts.find((row) => row.id === attemptId)?.state).toBe("accepted");
          await expect(page.getByTestId("result-review-open-primary")).toHaveCount(0);
          // A Collab stays open after its Result is accepted.
          expect(await state.phase()).not.toBe("closed");
          // Its transcript card reads accepted while the task is still open.
          const card = page.getByTestId("result-card").filter({ hasText: SUMMARY });
          await expect(card).toHaveClass(/\bis-accepted\b/);
          await expect(card).toContainText("Accepted");
          await assertResultCaseTurns(fixture);
        });
      } finally {
        observer.dispose();
      }
    },
  );
});
