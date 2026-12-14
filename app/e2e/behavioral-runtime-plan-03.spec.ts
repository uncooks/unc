// Covers PLAN-03.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  bagRef,
  callsTool,
  finishesValidation,
  readAgentTurns,
  reportsFindings,
  resolvesFindings,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED, SETTLEMENT } from "./helpers/behavioral-programs";
import { actOnFinding, answerFindingOption, approvePlan } from "./helpers/behavioral-review";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const KEEP_SCOPE = "Keep the existing thermostat scope and document the excluded refill redesign.";
const EXTEND_SCOPE = "Extend the Plan to include the ladle refill boundary and its tests.";
const SCOPE_TITLE = "Refill redesign exceeds the approved scope";
const EXTENSION_TITLE = "The ladle boundary needs an authorized change";
const REJECT_TITLE = "Replace the entire tray controller";
const REJECT_REASON = "Keep the existing tray controller. Its replacement is outside this task.";

test("PLAN-03 Scope decisions go to the user", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  let projectSlug = "";
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        projectSlug = scenario.slug;
        scenario.tasks = scenario.tasks.map((task) => ({ ...task, validationEffort: "light" }));
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const implementGate = fixture.gate("plan-03-implement-authorized-change");
      const firstPassGate = fixture.gate("plan-03-initial-findings");
      const ref = (position: number) => `unc://${projectSlug}/validation/1/${position}`;
      const planBody =
        "# Thermostat scope\n\nWiden the thermostat window without redesigning the tray controller.\n";
      const ask = (position: number, question: string, options: string[]) =>
        callsTool("finding_decision", {
          ref: ref(position),
          decision: "needs_decision",
          comment: question,
          options,
        });
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan(planBody))
            .on(
              SETTLEMENT,
              responds(
                "The validator has scope questions. I will ask the user before changing scope.",
              ),
              callsTool("read", { ref: bagRef("plan") }, { saveAs: "planFile" }),
              ask(1, "Should the refill redesign stay outside this task?", [
                KEEP_SCOPE,
                "Extend this task to redesign the refill controller.",
              ]),
              callsTool(
                "submit_plan",
                { current_plan: bagRef("plan"), path: bagRef("planFile.path") },
                { expectError: "submit_plan_pending_finding_decisions" },
              ),
              responds("Waiting for the recorded scope answer."),
            )
            .on(
              KEEP_SCOPE,
              responds("I will preserve the existing scope and document the excluded redesign."),
              callsTool("finding_decision", {
                ref: ref(1),
                decision: "fixed",
                comment: "The Plan keeps the thermostat scope and excludes the refill redesign.",
              }),
              ask(2, "May I add the ladle refill boundary and tests to this Plan?", [
                "Keep the current scope and omit the ladle boundary change.",
                EXTEND_SCOPE,
              ]),
              responds("The ladle-boundary scope question is ready for the user."),
            )
            .on(
              EXTEND_SCOPE,
              responds(
                "The user authorized the ladle-boundary change. I will implement it in the next revision.",
              ),
            )
            .on(
              /The user rejected finding/,
              responds("The controller replacement is rejected. I will leave it out."),
              awaitsRelease(implementGate, { busy: true, timeoutMs: 120_000 }),
              callsTool("finding_decision", {
                ref: ref(2),
                decision: "fixed",
                comment: "Added the authorized ladle boundary and tests to the revised Plan.",
              }),
              callsTool("finding_decision", {
                ref: ref(4),
                decision: "fixed",
                comment: "Clarified the test commands.",
              }),
              submitsPlan(
                `${planBody}\nKeep the refill redesign outside this task. Include the ladle refill boundary, its tests, and explicit test commands.\n`,
              ),
            )
            .on(
              SETTLEMENT,
              responds(
                "The authorized scope changes passed re-verification. Waiting for approval.",
              ),
            )
            .on(PLAN_APPROVED, responds("Plan approved. Ready to implement the agreed scope.")),
        ).build(),
      );
      await fixture.program(
        "reviewer",
        idleReplies(
          script()
            .turn(
              reportsFindings([
                {
                  severity: "MINOR",
                  title: SCOPE_TITLE,
                  detail: "Decide whether the refill redesign belongs in this task.",
                  needs_decision: true,
                },
                {
                  severity: "MAJOR",
                  title: EXTENSION_TITLE,
                  detail: "Adding the ladle refill boundary needs explicit authorization.",
                },
                {
                  severity: "MINOR",
                  title: REJECT_TITLE,
                  detail: "Consider replacing the tray controller in full.",
                },
                {
                  severity: "MINOR",
                  title: "The test commands need clarification",
                  detail: "Write down the test commands for the agreed change.",
                },
              ]),
              awaitsRelease(firstPassGate, { busy: true, timeoutMs: 120_000 }),
              finishesValidation("Two scope choices and two advisory findings."),
              responds("Initial Plan validation complete."),
            )
            .turn(
              resolvesFindings(
                "assigned",
                "The revised Plan follows the user's answers and includes the authorized boundary tests.",
              ),
              finishesValidation("Both owner-answered repairs are resolved."),
              responds("Re-verification complete."),
            ),
        ).build(),
      );
      try {
        await fixture.boot();
        await fixture.go();
        let firstPlanId = "";
        let firstValidationId = "";
        await test.step("PLAN-03-Validator-Needs-Decision", async () => {
          await fixture.waitForGate(firstPassGate);
          const validation = await state.waitForValidation({ kind: "plan", status: "running" });
          firstPlanId = validation.planId ?? "";
          firstValidationId = validation.id;
          expect(validation.findings).toHaveLength(4);
          expect(validation.findings.find((finding) => finding.ref === ref(1))).toMatchObject({
            severity: "MINOR",
            decisionStatus: "suggested",
          });
          expect(validation.findings.some((finding) => finding.severity === "MAJOR")).toBe(true);
          await fixture.release(firstPassGate);
          await state.waitForValidation({ kind: "plan", status: "completed", planId: firstPlanId });
          await expect
            .poll(
              async () =>
                (await state.plans()).plans.find((plan) => plan.id === firstPlanId)?.approvalStatus,
              { timeout: 40_000 },
            )
            .toBe("rejected");
          await expect.poll(async () => (await state.task())?.taskState.planGate).toBe("authoring");
          await expect
            .poll(
              async () =>
                (await fixture.seeded.client.task.findingDecisionCards.query(state.owner)).map(
                  (card) => card.ref,
                ),
              { timeout: 40_000 },
            )
            .toContain(ref(1));
          const collapse = page.getByRole("button", { name: "Collapse", exact: true });
          if (await collapse.isVisible()) await collapse.click();
        });

        await test.step("PLAN-03-Pending-Blocks-Resubmit", async () => {
          await observer.waitForTurn("coordinator", SETTLEMENT);
          const turn = (
            await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))
          ).find((candidate) => SETTLEMENT.test(candidate.input));
          expect(turn?.error).toBeNull();
          expect(turn?.toolCalls.find((call) => call.name === "submit_plan")).toMatchObject({
            expectedError: "submit_plan_pending_finding_decisions",
            error: expect.stringContaining("submit_plan_pending_finding_decisions"),
          });
          expect((await state.plans()).plans).toHaveLength(1);
        });

        await test.step("PLAN-03-Answer-Keep-Scope", async () => {
          await answerFindingOption(page, SCOPE_TITLE, 1);
          const notice = await observer.waitForPrompt(
            "coordinator",
            /The user answered: Keep the existing thermostat scope/,
          );
          expect(notice.promptText).toContain(`Finding decision for ${ref(1)}`);
          expect(notice.promptText).toContain(`The user answered: ${KEEP_SCOPE}`);
          expect(notice.promptText).toContain(
            `Act on this answer, then record finding_decision fixed on ${ref(1)}.`,
          );
          await observer.waitForTurn("coordinator", KEEP_SCOPE);
          const answerTurn = (
            await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))
          ).find((turn) => turn.input.includes(KEEP_SCOPE));
          expect(answerTurn?.toolCalls).toContainEqual(
            expect.objectContaining({
              name: "finding_decision",
              arguments: expect.objectContaining({ ref: ref(1), decision: "fixed" }),
            }),
          );
        });

        await test.step("PLAN-03-Answer-Extend-Scope", async () => {
          await expect
            .poll(
              async () =>
                (await fixture.seeded.client.task.findingDecisionCards.query(state.owner)).map(
                  (card) => card.ref,
                ),
              { timeout: 40_000 },
            )
            .toContain(ref(2));
          await answerFindingOption(page, EXTENSION_TITLE, 2);
          const notice = await observer.waitForPrompt(
            "coordinator",
            /The user answered: Extend the Plan/,
          );
          expect(notice.promptText).toContain(`Finding decision for ${ref(2)}`);
          expect(notice.promptText).toContain(`The user answered: ${EXTEND_SCOPE}`);
          expect(notice.promptText).toContain(
            `Act on this answer, then record finding_decision fixed on ${ref(2)}.`,
          );
          await observer.waitForTurn("coordinator", EXTEND_SCOPE);
        });

        await test.step("PLAN-03-Reject-Finding", async () => {
          await page.getByTestId("sidebar-plan-findings").click();
          await actOnFinding(page, REJECT_TITLE, "reject", REJECT_REASON);
          const notice = await observer.waitForPrompt("coordinator", /The user rejected finding/);
          expect(notice.promptText).toContain(
            `The user rejected finding ${ref(3)}: ${REJECT_REASON}`,
          );
          expect(notice.promptText).toContain(
            "The finding is closed: do not repair it and do not record a finding_decision for it.",
          );
          await fixture.waitForGate(implementGate);
          expect(await observer.prompts("reviewer", /The user rejected finding/)).toHaveLength(0);
          expect(
            (await state.validations()).validations
              .find((row) => row.id === firstValidationId)
              ?.findings.find((finding) => finding.ref === ref(3)),
          ).toMatchObject({ status: "closed", closedReason: "rejected", decision: "reject" });
          await page.keyboard.press("Escape");
        });

        await test.step("PLAN-03-Budget-Exhausted", async () => {
          await fixture.release(implementGate);
          await expect
            .poll(async () => (await state.plans()).pendingPlan?.revision, { timeout: 40_000 })
            .toBe(2);
          const secondPlan = (await state.plans()).pendingPlan;
          if (!secondPlan) throw new Error("Revised Plan missing");
          const reverify = await state.waitForValidation(
            { kind: "plan", planId: secondPlan.id, status: "completed" },
            90_000,
          );
          expect(reverify.purpose).toBe("reverify");
          await expect
            .poll(async () => (await state.task())?.taskState.planGate, { timeout: 40_000 })
            .toBe("awaiting_user");
          const validations = (await state.validations()).validations;
          expect(validations).toHaveLength(2);
          expect(validations.filter((row) => row.purpose === "fresh")).toHaveLength(1);
          const original = validations.find((row) => row.id === firstValidationId);
          expect(original?.findings.find((finding) => finding.ref === ref(4))).toMatchObject({
            status: "closed",
            closedReason: "budget_exhausted",
            decision: "fixed",
          });
          for (const position of [1, 2])
            expect(
              original?.findings.find((finding) => finding.ref === ref(position)),
            ).toMatchObject({ status: "closed", closedReason: "resolved", decision: "answer" });
          await observer.waitForTurn("reviewer", /Perform re-verification of your findings/);
          const repairCalls = (
            await readAgentTurns(fixture.fakeAgentDir, fixture.branch("reviewer"))
          )
            .flatMap((turn) => turn.toolCalls)
            .filter((call) => call.name === "update_finding");
          expect(repairCalls.map((call) => call.arguments)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ ref: ref(1), outcome: "resolved" }),
              expect.objectContaining({ ref: ref(2), outcome: "resolved" }),
            ]),
          );
          await approvePlan(page);
          await state.waitForPhase("execute");
          await observer.waitForTurn("coordinator", PLAN_APPROVED);
          for (const handle of ["coordinator", "reviewer"]) {
            const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle));
            expect(turns.length).toBeGreaterThan(0);
            expect(
              turns.filter((turn) => turn.matcher === "fallback" || turn.error !== null),
            ).toEqual([]);
            expect(
              turns
                .flatMap((turn) => turn.toolCalls)
                .filter((call) => call.error && !call.expectedError),
            ).toEqual([]);
          }
        });
      } finally {
        observer.dispose();
      }
    },
  );
});
