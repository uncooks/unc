import superjson from "superjson";
import { expect, test, type Request } from "@playwright/test";
import {
  awaitsRelease,
  readAgentAudit,
  readAgentTurns,
  reportsFindings,
  responds,
  script,
  submitsPlan,
  waitForAgentAudit,
  type AgentAuditRecord,
  fillsTaskDetails,
  finishesValidation,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  AUTOMATIC_VALIDATION_OFF,
  CANCELLATION_NOTICE,
  idleReplies,
  PLAN_APPROVED,
  SETTLEMENT,
} from "./helpers/behavioral-programs";
import {
  approvePlan,
  cancelValidation,
  mentionValidator,
  rejectPlan,
  validatePlan,
} from "./helpers/behavioral-review";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { type GoalPlanValidationRequest } from "../src/lib/task-state/validation-request";
import { GOAL_IDLE_NUDGE, goalScenario } from "./helpers/behavioral-goal";
import { required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";

// Covers PLAN-04.

test("PLAN-04 User-driven validation", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    { fakeGitLab: true, scenario: behavioralScenario },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const planBody =
        "# User-driven validation\n\nKeep this Plan pending for the user's review.\n";
      const rejectionGate = fixture.gate("plan-04-reject-round");
      const cancellationGate = fixture.gate("plan-04-cancel-round");
      const approvalGate = fixture.gate("plan-04-approve-round");
      const heldPass = (name: string, title: string) => [
        reportsFindings([
          { severity: "MAJOR", title, detail: "Keep this finding open until the user's decision." },
        ]),
        awaitsRelease(name, { busy: true, timeoutMs: 120_000 }),
      ];
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan(planBody))
            .on(/^Plan rejected[.:]/, submitsPlan(planBody))
            .onEach(CANCELLATION_NOTICE, responds("Cancellation settlement received."))
            .onEach(
              /addressed colleagues in task chat/,
              responds("The reviewer has the user's instructions."),
            )
            .on(PLAN_APPROVED, responds("Approved Plan received. Ready to execute.")),
        ).build(),
      );
      await fixture.program(
        "reviewer",
        idleReplies(
          script().turn(...heldPass(rejectionGate, "Reject the first active pass")),
        ).build(),
      );
      // The mention and the later manual pass each run on a fresh instance.
      await fixture.program(
        "reviewer_2",
        idleReplies(
          script().turn(...heldPass(cancellationGate, "The mentioned pass remains active")),
        ).build(),
      );
      await fixture.program(
        "reviewer_3",
        idleReplies(
          script().turn(...heldPass(approvalGate, "The final pass holds a MAJOR finding")),
        ).build(),
      );
      let firstPrompt: AgentAuditRecord;
      let mentionPrompt: AgentAuditRecord;
      let standaloneCancellation: AgentAuditRecord;
      let cancelledValidationId: string;
      try {
        await fixture.boot();
        await fixture.go();
        const firstPlan = await state.waitForPlan();

        await test.step("PLAN-04-Manual-Validate", async () => {
          await validatePlan(page);
          firstPrompt = await observer.waitForPrompt("reviewer", /plan validation/i);
          await fixture.waitForGate(rejectionGate);
          const validation = await state.waitForValidation({
            kind: "plan",
            status: "running",
            planId: firstPlan.id,
          });
          expect(validation.roundStatus).toBe("running");
          await expect
            .poll(async () => (await state.task())?.taskState.planGate)
            .toBe("validating");
        });

        await test.step("PLAN-04-Reject-Cancels-Round", async () => {
          await rejectPlan(page, "Resubmit this Plan after cancelling the active pass.");
          const cancelled = await state.waitForValidation({
            kind: "plan",
            status: "cancelled",
            planId: firstPlan.id,
          });
          expect(cancelled.roundStatus).toBe("cancelled");
          expect(cancelled.findings).toEqual([expect.objectContaining({ status: "closed" })]);
          const notice = await observer.waitForPrompt("coordinator", /rejected explicitly/);
          expect(notice.promptText).toContain("Cancellation grants no validation approval");
          const rejection = await observer.waitForPrompt("coordinator", /^Plan rejected[.:]/);
          expect(rejection.promptText).toContain("Resubmit this Plan");
          await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["runtime_stop", "db_repair"],
          });
          await waitForAgentAudit(
            fixture.fakeAgentDir,
            fixture.branch("reviewer"),
            {
              afterSequence: firstPrompt.sequence,
              pid: firstPrompt.pid,
              method: "PROCESS",
              path: "/process/exit",
            },
            { timeoutMs: 40_000 },
          );
          await fixture.release(rejectionGate);
          await expect
            .poll(async () => (await state.plans()).pendingPlan?.revision, { timeout: 40_000 })
            .toBe(firstPlan.revision + 1);
          expect(
            (await state.plans()).plans.find((plan) => plan.id === firstPlan.id)?.approvalStatus,
          ).toBe("rejected");
        });

        await test.step("PLAN-04-Validator-Mention", async () => {
          const roleId = fixture.seeded.roleIds.Reviewer;
          if (!roleId) throw new Error("Reviewer role missing");
          await mentionValidator(page, roleId, "check the migration order");
          mentionPrompt = await observer.waitForPrompt("reviewer_2", /check the migration order/);
          expect(mentionPrompt.promptText).toMatch(/plan validation/i);
          await fixture.waitForGate(cancellationGate);
          await state.waitForValidation({
            kind: "plan",
            status: "running",
            afterId: (await state.validations()).validations.find(
              (row) => row.planId === firstPlan.id,
            )?.id,
          });
        });

        await test.step("PLAN-04-Cancel-Validation", async () => {
          // The effort mutation leaves the manual pass running. Cancellation forces it off.
          await fixture.seeded.client.task.setValidationEffort.mutate({
            ...state.owner,
            effort: "light",
          });
          const active = (await state.validations()).validations.find(
            (row) => row.status === "running",
          );
          if (!active) throw new Error("Mention validation missing");
          cancelledValidationId = active.id;
          await cancelValidation(page);
          await expect
            .poll(
              async () => {
                const [validations, meta] = await Promise.all([
                  state.validations(),
                  fixture.seeded.client.task.taskMetaSlice.query(state.owner),
                ]);
                const validation = validations.validations.find((row) => row.id === active.id);
                return {
                  effort: meta.task.validationEffort,
                  status: validation?.status,
                  round: validation?.roundStatus,
                  finding: validation?.findings[0]?.status,
                };
              },
              { timeout: 40_000 },
            )
            .toEqual({ effort: "off", status: "cancelled", round: "cancelled", finding: "closed" });
          await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["runtime_stop", "db_repair"],
          });
          const abort = await waitForAgentAudit(
            fixture.fakeAgentDir,
            fixture.branch("reviewer_2"),
            {
              afterSequence: mentionPrompt.sequence,
              pid: mentionPrompt.pid,
              method: "POST",
              path: /^\/session\/[^/]+\/abort$/,
            },
            { timeoutMs: 40_000 },
          );
          await waitForAgentAudit(
            fixture.fakeAgentDir,
            fixture.branch("reviewer_2"),
            {
              afterSequence: abort.sequence,
              pid: mentionPrompt.pid,
              method: "PROCESS",
              path: "/process/exit",
            },
            { timeoutMs: 40_000 },
          );
          standaloneCancellation = await observer.waitForPrompt(
            "coordinator",
            new RegExp(AUTOMATIC_VALIDATION_OFF.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
          );
          expect(standaloneCancellation.promptText).toContain(
            "Cancellation grants no validation approval",
          );
          await observer.waitForTurn("coordinator", AUTOMATIC_VALIDATION_OFF);
          expect(
            await observer.prompts(
              "coordinator",
              new RegExp(AUTOMATIC_VALIDATION_OFF.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
            ),
          ).toHaveLength(1);
          await observer.assertNoAbortAfter("coordinator", standaloneCancellation);
          await fixture.release(cancellationGate);
        });

        await test.step("PLAN-04-Fresh-Manual-Pass", async () => {
          await page.reload();
          await validatePlan(page);
          const replacementStart = await waitForAgentAudit(
            fixture.fakeAgentDir,
            fixture.branch("reviewer_3"),
            { method: "PROCESS", path: "/process/start" },
            { timeoutMs: 40_000 },
          );
          const replacementPrompt = await observer.waitForPrompt(
            "reviewer_3",
            /plan validation/i,
            replacementStart.sequence,
          );
          const firstReplacementPrompt = (
            await readAgentAudit(fixture.fakeAgentDir, fixture.branch("reviewer_3"))
          ).find(
            (row) =>
              row.pid === replacementStart.pid &&
              row.sequence > replacementStart.sequence &&
              /^\/session\/[^/]+\/prompt_async$/.test(row.path),
          );
          expect(firstReplacementPrompt?.sequence).toBe(replacementPrompt.sequence);
          expect(replacementPrompt.promptText).not.toContain(AUTOMATIC_VALIDATION_OFF);
          expect(replacementPrompt.promptText).not.toContain("The mentioned pass remains active");
          await fixture.waitForGate(approvalGate);
          const replacement = await state.waitForValidation({
            kind: "plan",
            status: "running",
            afterId: cancelledValidationId,
          });
          expect(replacement.findings).toEqual([
            expect.objectContaining({ severity: "MAJOR", status: "open" }),
          ]);
          await observer.assertNoAbortAfter("coordinator", standaloneCancellation);
        });

        await test.step("PLAN-04-Approve-Cancels-Round", async () => {
          const active = (await state.validations()).validations.find(
            (row) => row.status === "running",
          );
          if (!active) throw new Error("Final validation missing");
          await approvePlan(page);
          await state.waitForPhase("execute");
          await expect
            .poll(
              async () =>
                (await state.validations()).validations.find((row) => row.id === active.id),
              { timeout: 40_000 },
            )
            .toMatchObject({
              status: "cancelled",
              roundStatus: "cancelled",
              findings: [expect.objectContaining({ status: "closed" })],
            });
          const notice = await observer.waitForPrompt("coordinator", /approved explicitly/);
          expect(notice.promptText).toContain("Cancellation grants no validation approval");
          await observer.waitForPrompt("coordinator", PLAN_APPROVED);
          await observer.waitForTurn("coordinator", PLAN_APPROVED);
          expect(await observer.prompts("coordinator", PLAN_APPROVED)).toHaveLength(1);
          expect(await observer.prompts("coordinator", CANCELLATION_NOTICE)).toHaveLength(3);
          await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["runtime_stop", "db_repair"],
          });
          await fixture.release(approvalGate);
          for (const handle of ["coordinator", "reviewer", "reviewer_2", "reviewer_3"]) {
            const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle));
            expect(turns.every((turn) => turn.matcher !== "fallback" && turn.error === null)).toBe(
              true,
            );
          }
        });
      } finally {
        observer.dispose();
      }
    },
  );
});

test.describe("PLAN-06", () => {
  // Covers PLAN-06.

  interface ValidationInput {
    projectId: string;
    taskId: string;
    kind: "plan";
    request: GoalPlanValidationRequest;
    commandId: string;
  }

  function capturedInput(request: Request): ValidationInput {
    const body = request.postDataJSON() as Record<
      string,
      Parameters<typeof superjson.deserialize>[0]
    >;
    const encoded = required(body["0"], "browser validation input");
    return superjson.deserialize<ValidationInput>(encoded);
  }

  test("PLAN-06: The user reviews the goal's own pending Plan", async ({ page }, info) => {
    test.setTimeout(420_000);
    await withBehavioralRuntime(
      page,
      info,
      {
        fakeGitLab: true,
        scenario: (unique, provider) =>
          goalScenario(unique, provider, {
            goalValidators: ["Reviewer"],
            extraValidatorRoles: ["Reviewer"],
          }),
      },
      async (fixture) => {
        const { client, projectId, workflowIds, roleIds } = fixture.seeded;
        const state = behavioralState(fixture);
        const drawer = page.getByRole("dialog");
        await client.workflow.update.mutate({
          projectId,
          id: required(workflowIds.Goal, "Goal workflow"),
          roleIds: [required(roleIds.Dev, "Dev"), required(roleIds.Reviewer, "Reviewer")],
          defaultValidatorRoleId: required(roleIds.Reviewer, "Reviewer"),
        });
        const revise = fixture.gate("plan-06-revise");
        const first = fixture.gate("plan-06-first");
        const second = fixture.gate("plan-06-second");
        const third = fixture.gate("plan-06-third");
        await fixture.program(
          "coordinator",
          script()
            .turn(
              fillsTaskDetails({
                title: "Review the goal Plan",
                content: "User reviews the own goal Plan.",
              }),
              submitsPlan("# Goal Plan\nWait for the user before dispatching work."),
              responds("Plan pending."),
            )
            .on(
              /Plan rejected/,
              awaitsRelease(revise, { busy: true, timeoutMs: 120_000 }),
              submitsPlan("# Revised goal Plan\nApply user feedback before dispatching work."),
              responds("Revised Plan pending."),
            )
            .onEach(
              /Validation round settled for Plan revision/,
              responds("Review settled; awaiting user."),
            )
            .on("Plan approved by user.", responds("Goal approved."))
            .onEach(GOAL_IDLE_NUDGE, responds("Waiting for the next goal action."))
            .onEach(SETTLEMENT, responds("Review reported; awaiting user."))
            .build(),
        );
        for (const [handle, gate] of [
          ["reviewer", first],
          ["reviewer_2", second],
          ["reviewer_3", third],
        ] as const)
          await fixture.program(
            handle,
            script()
              .turn(
                awaitsRelease(gate, { busy: true, timeoutMs: 120_000 }),
                finishesValidation("No findings."),
                responds("Clean review."),
              )
              .build(),
          );
        let stale: ValidationInput;
        let current: ValidationInput;
        const controlsAbsent = async () => {
          await expect(drawer.getByTestId("plan-validate")).toHaveCount(0);
          await expect(drawer.getByTestId("plan-validate-again")).toHaveCount(0);
        };
        try {
          await test.step("PLAN-06-Pending-Plan-Row", async () => {
            await fixture.boot();
            await fixture.go();
            await state.waitForPlan();
            await expect(page.getByTestId("sidebar-plan-row")).toBeVisible();
            await page.getByTestId("sidebar-plan-open-latest").click();
            await expect(drawer.getByTestId("plan-validate")).toBeVisible();
            const reviewers = (await state.agents()).agents.filter(
              (agent) => agent.roleId === roleIds.Reviewer,
            );
            for (const reviewer of reviewers) {
              expect(reviewer).toMatchObject({ pid: null, runtimeId: null, sessionId: null });
              expect(
                (await client.task.todoSlice.query(state.owner)).todos.filter(
                  (todo) => todo.targetAgentId === reviewer.id,
                ),
              ).toHaveLength(0);
            }
            const projection = await state.validations();
            expect(projection.hasValidator).toBe(false);
            expect(projection.goalPlanValidatorRoleId).toBe(roleIds.Reviewer);
            expect((await state.validations()).validations).toHaveLength(0);
            expect(await state.phase()).toBe("plan");
          });
          await test.step("PLAN-06-User-Validate", async () => {
            const request = page.waitForRequest(
              (row) => row.url().includes("task.requestValidation") && row.method() === "POST",
            );
            await drawer.getByTestId("plan-validate").click();
            stale = capturedInput(await request);
            expect(stale.request).toMatchObject({
              kind: "goal_plan",
              validatorRoleId: roleIds.Reviewer,
            });
            await expect(page.getByText("Validation requested", { exact: true })).toBeVisible();
            await fixture.waitForGate(first);
            const pass = await state.waitForValidation({ kind: "plan", status: "running" });
            expect(pass.planId).toBe(stale.request.target.planId);
            await expect(drawer.getByTestId("plan-cancel-validation")).toBeVisible();
            expect(await state.phase()).toBe("plan");
          });
          await test.step("PLAN-06-User-Revalidate", async () => {
            await fixture.release(first);
            await state.waitForValidation({
              kind: "plan",
              status: "completed",
              roundStatus: "settled",
            });
            await expect(drawer).toBeVisible();
            await expect(drawer.getByRole("button", { name: "View findings" })).toBeVisible();
            await drawer.getByTestId("plan-validate-again").click();
            await fixture.waitForGate(second);
            expect((await state.validations()).validations).toHaveLength(2);
            await fixture.release(second);
            await expect
              .poll(
                async () =>
                  (await state.validations()).validations.filter(
                    (row) => row.status === "completed",
                  ).length,
              )
              .toBe(2);
            await state.waitForPlan();
          });
          await test.step("PLAN-06-Reject-Hides-Validation", async () => {
            await page.keyboard.press("Escape");
            await rejectPlan(page, "Clarify the rollout sequence.");
            await fixture.waitForGate(revise);
            await page.getByTestId("sidebar-plan-open-latest").click();
            await controlsAbsent();
            await expect(
              client.task.requestValidation.mutate({ ...stale, commandId: crypto.randomUUID() }),
            ).rejects.toThrow();
            expect((await state.validations()).validations).toHaveLength(2);
            await page.keyboard.press("Escape");
            await fixture.release(revise);
            await expect.poll(async () => (await state.plans()).plans[0]?.revision).toBe(2);
            // Open latest opens the sidebar's newest plan, so wait for the sidebar to hold revision 2.
            await expect(page.getByTestId("sidebar-plan-findings")).not.toHaveAccessibleName(
              /^Rejected/,
            );
            await page.getByTestId("sidebar-plan-open-latest").click();
            await expect(drawer.getByTestId("plan-validate")).toBeVisible();
            expect((await state.validations()).validations).toHaveLength(2);
          });
          await test.step("PLAN-06-Approve-Hides-Validation", async () => {
            const browserRequest = page.waitForRequest(
              (row) => row.url().includes("task.requestValidation") && row.method() === "POST",
            );
            await drawer.getByTestId("plan-validate").click();
            current = capturedInput(await browserRequest);
            await fixture.waitForGate(third);
            await fixture.release(third);
            await expect
              .poll(
                async () =>
                  (await state.validations()).validations.filter(
                    (row) => row.status === "completed",
                  ).length,
              )
              .toBe(3);
            await page.keyboard.press("Escape");
            await approvePlan(page);
            await state.waitForPhase("execute");
            // A plan surface opened while the approval is still pending in this tab adopts it
            // and closes on its acceptance, so open the drawer once the deciding panel closed.
            await expect(page.getByTestId("plan-approve-full-primary")).toHaveCount(0);
            await page.getByTestId("sidebar-plan-open-latest").click();
            await controlsAbsent();
            const reviewed = required(
              (await state.validations()).validations.find(
                (pass) => pass.planId === current.request.target.planId,
              ),
              "Current Plan pass",
            );
            await drawer
              .getByRole("button", { name: "Validation 3 · Completed, no findings", exact: true })
              .click();
            await expect(
              drawer.getByRole("heading", { name: "Plan validation", exact: true }),
            ).toBeVisible();
            await expect(drawer.getByTestId("findings-pass-select")).toContainText(
              `Pass ${reviewed.attempt}`,
            );
            await expect(drawer.getByText("No findings.", { exact: true }).first()).toBeVisible();
            await controlsAbsent();
            await expect(page.getByRole("button", { name: /^Validate code/ })).toHaveCount(0);
            await expect(
              client.task.requestValidation.mutate({ ...current, commandId: crypto.randomUUID() }),
            ).rejects.toThrow();
            expect((await state.validations()).validations).toHaveLength(3);
            await expect
              .poll(async () =>
                (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).some(
                  (turn) => turn.input.includes("Plan approved by user."),
                ),
              )
              .toBe(true);
            await assertScriptedTurns(fixture, [
              "coordinator",
              "reviewer",
              "reviewer_2",
              "reviewer_3",
            ]);
          });
        } finally {
          await page.goto("about:blank");
        }
      },
    );
  });
});
