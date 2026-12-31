// Covers PLAN-05.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  crashes,
  readAgentAudit,
  readAgentTurns,
  reportsFindings,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { CANCELLATION_NOTICE, idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { approvePlan, openPlanReview, rejectPlan } from "./helpers/behavioral-review";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

test("PLAN-05 Autonomous planning loses its validator", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        scenario.tasks = scenario.tasks.map((task) => ({
          ...task,
          requirePlanApproval: false,
          validationEffort: "light",
        }));
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const lossGate = fixture.gate("plan-05-validator-loss");
      const effortGate = fixture.gate("plan-05-effort-off");
      const planBody =
        "# Recover the Plan\n\nKeep the thermostat change pending until validation or a user decision.\n";
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan(planBody))
            .on(/^Plan rejected[.:]/, submitsPlan(planBody))
            .onEach(
              /^Worker reviewer exited/,
              responds("Reviewer exit received. Waiting for the user."),
            )
            .onEach(
              CANCELLATION_NOTICE,
              responds("Validation cancellation received. Waiting for the user."),
            )
            .onEach(
              /unavailable|validator.*(?:lost|exited|error)/i,
              responds("Validator loss received. Waiting for a user decision."),
            )
            .on(PLAN_APPROVED, responds("The user approved the Plan. Ready to execute.")),
        ).build(),
      );
      await fixture.program(
        "reviewer",
        idleReplies(script().turn(crashes({ gate: lossGate, exitCode: 17 }))).build(),
      );
      // The replacement round runs on a fresh validator instance.
      await fixture.program(
        "reviewer_2",
        idleReplies(
          script().turn(
            reportsFindings([
              {
                severity: "MAJOR",
                title: "Automatic pass held for the effort change",
                detail: "Keep the replacement automatic round open until effort turns off.",
              },
            ]),
            awaitsRelease(effortGate, { busy: true, timeoutMs: 120_000 }),
          ),
        ).build(),
      );
      try {
        await fixture.boot();
        await fixture.go();
        let firstPlanId = "";
        await test.step("PLAN-05-Validator-Loss", async () => {
          await fixture.waitForGate(lossGate);
          const first = await state.waitForValidation({ kind: "plan", status: "running" });
          firstPlanId = first.planId ?? "";
          expect(first.automatic).toBe(true);
          await expect
            .poll(async () => (await state.task())?.taskState.planGate)
            .toBe("validating");
          const prompt = await observer.waitForPrompt("reviewer", /plan validation/i);
          await fixture.release(lossGate);
          await state.waitForValidation(
            { kind: "plan", planId: firstPlanId, status: "unavailable" },
            90_000,
          );
          await expect
            .poll(async () => (await state.task())?.taskState.planGate, { timeout: 40_000 })
            .toBe("awaiting_user");
          await expect
            .poll(async () =>
              (await readAgentAudit(fixture.fakeAgentDir, fixture.branch("reviewer"))).some(
                (row) =>
                  row.pid === prompt.pid &&
                  row.path === "/process/exit" &&
                  row.reason === "scripted-crash",
              ),
            )
            .toBe(true);
          await expect
            .poll(
              () =>
                observer.signals.some(
                  (signal) =>
                    signal?.type === "notificationsChanged" &&
                    signal.cards.some(
                      (card) =>
                        card.taskId === fixture.task.id && card.title === "Plan needs a decision",
                    ),
                ),
              { timeout: 40_000 },
            )
            .toBe(true);
          const actions = (
            await fixture.seeded.client.task.actions.query(state.owner)
          )?.availableActions.map((action) => action.kind);
          expect(actions).toEqual(expect.arrayContaining(["approve_plan", "reject_plan"]));
          await openPlanReview(page);
          const tray = page.getByTestId("comment-bar");
          const unavailable = tray.getByTestId("plan-validation-unavailable");
          await expect(unavailable).toHaveText("Validation unavailable", { timeout: 20_000 });
          await expect(unavailable).toBeVisible();
          await expect(page.getByText("Validation unavailable", { exact: true })).toHaveCount(1);
          await expect(tray.getByTestId("plan-validation-retry")).toBeVisible();
          const reason = await tray.getByTestId("plan-validation-unavailable-reason").innerText();
          expect(reason.trim()).not.toBe("");
          const hint = tray.getByRole("group", { name: "Validation unavailable", exact: true });
          await expect(hint).toHaveAccessibleDescription(reason);
          await hint.hover();
          await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(reason);
        });

        await rejectPlan(page, "Revise the Plan and let a fresh validator review it.");
        await expect
          .poll(async () => (await state.plans()).pendingPlan?.revision, { timeout: 40_000 })
          .toBe(2);

        await test.step("PLAN-05-Effort-Off-Cancels-Auto", async () => {
          await fixture.waitForGate(effortGate);
          const active = await state.waitForValidation({ kind: "plan", status: "running" });
          expect(active.planId).not.toBe(firstPlanId);
          expect(active.automatic).toBe(true);
          expect(active.validatorAgentId).toBe(
            (await state.agents()).agents.find((agent) => agent.wireName === "reviewer_2")?.id,
          );
          // The cancelled pass ends mid-turn, so the instance records only its prompt.
          await observer.waitForPrompt("reviewer_2", /plan validation/i);
          await fixture.seeded.client.task.setValidationEffort.mutate({
            ...state.owner,
            effort: "off",
          });
          await expect
            .poll(
              async () =>
                (await state.validations()).validations.find((row) => row.id === active.id),
              { timeout: 40_000 },
            )
            .toMatchObject({
              status: "cancelled",
              roundStatus: "cancelled",
              findings: [expect.objectContaining({ status: "closed", closedReason: "cancelled" })],
            });
          const notice = await observer.waitForPrompt(
            "coordinator",
            /Validation cancelled because automatic validation was turned off\./,
          );
          expect(notice.promptText).toContain("Cancellation grants no validation approval");
          await observer.waitForTurn("coordinator", /automatic validation was turned off/);
          expect(
            await observer.prompts("coordinator", /automatic validation was turned off/),
          ).toHaveLength(1);
          await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["runtime_stop", "db_repair"],
          });
          await fixture.release(effortGate);
          const meta = await fixture.seeded.client.task.taskMetaSlice.query(state.owner);
          expect(meta.task.validationEffort).toBe("off");
          expect((await state.task())?.taskState.planGate).toBe("awaiting_user");
        });

        await test.step("PLAN-05-Manual-Approve", async () => {
          await approvePlan(page);
          await state.waitForPhase("execute");
          await observer.waitForPrompt("coordinator", PLAN_APPROVED);
          await observer.waitForTurn("coordinator", PLAN_APPROVED);
          expect(await observer.prompts("coordinator", PLAN_APPROVED)).toHaveLength(1);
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
