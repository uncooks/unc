// Covers PLAN-02.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  bagRef,
  callsTool,
  decidesFindings,
  finishesValidation,
  readAgentAudit,
  readAgentTurns,
  reportsFindings,
  responds,
  script,
  submitsPlan,
  updatesFindings,
  writesScratchFile,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  cleanValidationPass,
  idleReplies,
  PLAN_APPROVED,
  SETTLEMENT,
} from "./helpers/behavioral-programs";
import { approvePlan, rejectPlan } from "./helpers/behavioral-review";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const BODY =
  "# Tray budget plan\n\nDefine the tray boundary, inspect refill behavior and test the proposed changes.\n";
const REPAIRED_BODY = `${BODY}
Refill below forty-eight degrees. Keep the thermostat boundary at sixty-two degrees.
`;
const SECOND_FRESH_BODY = `${REPAIRED_BODY}
Check the refill boundary at forty-seven and forty-eight degrees.
`;
const THIRD_FRESH_BODY = `${SECOND_FRESH_BODY}
Check the thermostat boundary at sixty-one and sixty-two degrees.
`;
const FOURTH_FRESH_BODY = `${THIRD_FRESH_BODY}
Check the ladle handoff at sixty-one degrees.
`;
const REVIVED_BODY = `${THIRD_FRESH_BODY}
Check the ladle handoff at sixty-two degrees to match the thermostat.
`;
const REMINDER =
  /^Validation findings are still open\. Plan unc:\/\/\S+ was rejected\. Record a finding_decision on /;
const RATIONALE =
  "The Plan keeps the thermostat boundary at sixty-two degrees to match the tray handoff.";
const REVIVE = "Repair the failed Plan after its fourth fresh pass and resubmit.";

test("PLAN-02 Automatic validation runs out of budget", async ({ page }, testInfo) => {
  test.setTimeout(600_000);
  let projectSlug = "";
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const spec = behavioralScenario(unique, provider);
        projectSlug = spec.slug;
        const task = spec.tasks[0];
        if (!task) throw new Error("Scenario task missing");
        task.validationEffort = "full";
        return spec;
      },
    },
    async (fixture) => {
      await fixture.seeded.client.project.update.mutate({
        id: fixture.seeded.projectId,
        validatorMaxTodos: 50,
      });
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const firstValidationRef = `unc://${projectSlug}/validation/1`;
      const majorFixed = `${firstValidationRef}/1`;
      const majorDisputed = `${firstValidationRef}/2`;
      const minor = `${firstValidationRef}/3`;
      const lastMajor = `unc://${projectSlug}/validation/5/1`;
      const initialPass = fixture.gate("plan-02-first-fresh");
      const readFence = fixture.gate("plan-02-findings-read");
      const refused = fixture.gate("plan-02-undecided-refusal");
      const firstReverify = fixture.gate("plan-02-first-reverify");
      const secondFresh = fixture.gate("plan-02-second-fresh");
      const thirdFresh = fixture.gate("plan-02-third-fresh");
      const fourthFresh = fixture.gate("plan-02-fourth-fresh");
      const revivedReverify = fixture.gate("plan-02-revived-reverify");
      const coordinator = script()
        .turn(submitsPlan(BODY))
        .on(
          new RegExp(
            `reported on ${firstValidationRef.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[:\\s]|$)`,
          ),
          responds("I received all three findings and will review them before deciding."),
        )
        .on(
          REMINDER,
          responds("I am reading the first validation's findings."),
          callsTool("read", { ref: firstValidationRef }, { saveAs: "firstFindings" }),
          awaitsRelease(readFence, { busy: true, timeoutMs: 120_000 }),
          writesScratchFile("undecided-plan.md", BODY),
          callsTool(
            "submit_plan",
            { current_plan: bagRef("plan"), path: bagRef("scratchPath") },
            { expectError: "submit_plan_undecided_findings" },
          ),
          awaitsRelease(refused, { timeoutMs: 120_000 }),
          decidesFindings([majorFixed], "fixed", "The plan now states the refill boundary."),
          decidesFindings([majorDisputed], "wont_fix", RATIONALE),
          decidesFindings(
            [minor],
            "wont_fix",
            "The small naming improvement can wait until implementation.",
          ),
          submitsPlan(REPAIRED_BODY),
        )
        .on(
          /^Plan rejected\. Comments on the plan[\s\S]*Pushback one/,
          submitsPlan(SECOND_FRESH_BODY),
        )
        .on(
          /^Plan rejected\. Comments on the plan[\s\S]*Pushback two/,
          submitsPlan(THIRD_FRESH_BODY),
        )
        .on(
          /^Plan rejected\. Comments on the plan[\s\S]*Pushback three/,
          submitsPlan(FOURTH_FRESH_BODY),
        )
        .on(
          REVIVE,
          decidesFindings([lastMajor], "fixed", "The revived Plan fixes the final tray boundary."),
          submitsPlan(REVIVED_BODY, undefined, { currentPlan: null }),
        )
        .onEach(
          SETTLEMENT,
          responds("Validation settlement received. Waiting for the user's Plan review."),
        )
        .on(PLAN_APPROVED, responds("The revived Plan is approved. Ready to execute."));
      await fixture.program("coordinator", idleReplies(coordinator).build());
      await fixture.program(
        "reviewer",
        idleReplies(
          script()
            .turn(
              awaitsRelease(initialPass, { timeoutMs: 120_000 }),
              reportsFindings([
                {
                  severity: "MAJOR",
                  title: "The refill boundary is unspecified",
                  detail: "State the refill boundary before implementation.",
                },
                {
                  severity: "MAJOR",
                  title: "The thermostat boundary needs justification",
                  detail: "Explain why the existing boundary should stay.",
                },
                {
                  severity: "MINOR",
                  title: "Name the tray helper consistently",
                  detail: "Keep the helper naming consistent with the tray module.",
                },
              ]),
              finishesValidation("Two MAJOR findings and one MINOR require decisions."),
              responds("Initial Plan review complete."),
            )
            .turn(
              awaitsRelease(firstReverify, { timeoutMs: 120_000 }),
              updatesFindings(
                "assigned",
                "resolved",
                "The repair and thermostat rationale address the assigned findings.",
              ),
              ...cleanValidationPass("Both MAJOR findings are resolved."),
            ),
        ).build(),
      );
      // Every fresh round runs on its own validator instance.
      await fixture.program(
        "reviewer_2",
        idleReplies(
          script().turn(
            awaitsRelease(secondFresh, { timeoutMs: 120_000 }),
            ...cleanValidationPass("The second fresh pass is clean."),
          ),
        ).build(),
      );
      await fixture.program(
        "reviewer_3",
        idleReplies(
          script().turn(
            awaitsRelease(thirdFresh, { timeoutMs: 120_000 }),
            ...cleanValidationPass("The third fresh pass is clean."),
          ),
        ).build(),
      );
      await fixture.program(
        "reviewer_4",
        idleReplies(
          script()
            .turn(
              awaitsRelease(fourthFresh, { timeoutMs: 120_000 }),
              reportsFindings([
                {
                  severity: "MAJOR",
                  title: "The last boundary is inconsistent",
                  detail: "Fix the final tray boundary before execution.",
                },
              ]),
              finishesValidation("The fourth fresh pass has a MAJOR finding."),
              responds("Final fresh review complete."),
            )
            .turn(
              awaitsRelease(revivedReverify, { timeoutMs: 120_000 }),
              updatesFindings(
                "assigned",
                "resolved",
                "The revived Plan repairs the final boundary.",
              ),
              ...cleanValidationPass("The last MAJOR is resolved."),
            ),
        ).build(),
      );
      const coordinatorTurns = () =>
        readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"));
      let firstPlanNumber = 0;
      let firstPlanId = "";
      let firstCycle = 0;
      let lastPlanId = "";
      try {
        await fixture.boot();
        await fixture.go();
        await test.step("PLAN-02-Auto-Round", async () => {
          await fixture.waitForGate(initialPass);
          const plan = (await state.plans()).pendingPlan;
          if (!plan) throw new Error("Initial Plan missing");
          firstPlanNumber = plan.number;
          firstPlanId = plan.id;
          const snapshot = await state.task();
          if (!snapshot) throw new Error("Task missing");
          firstCycle = snapshot.taskState.cycle;
          const pass = await state.waitForValidation({
            kind: "plan",
            status: "running",
            planId: plan.id,
          });
          expect(pass).toMatchObject({ automatic: true, purpose: "fresh", roundStatus: "running" });
          expect((await state.task())?.taskState.planGate).toBe("validating");
          const prompt = await observer.waitForPrompt("reviewer", /Run a plan validation pass/);
          expect(prompt.promptText).toContain(`/plan/${firstPlanNumber}-1`);
          await fixture.release(initialPass);
        });
        await test.step("PLAN-02-Failing-Settlement-Rejects", async () => {
          const pass = await state.waitForValidation({
            kind: "plan",
            status: "completed",
            roundStatus: "settled",
            planId: firstPlanId,
          });
          expect(
            pass.findings.map((finding) => ({ ref: finding.ref, severity: finding.severity })),
          ).toEqual([
            { ref: majorFixed, severity: "MAJOR" },
            { ref: majorDisputed, severity: "MAJOR" },
            { ref: minor, severity: "MINOR" },
          ]);
          await expect
            .poll(async () => (await state.task())?.taskState.planGate, { timeout: 40_000 })
            .toBe("authoring");
          expect(
            (await state.plans()).plans.find((plan) => plan.id === firstPlanId)?.approvalStatus,
          ).toBe("rejected");
          const notice = await observer.waitForPrompt("coordinator", SETTLEMENT);
          for (const ref of [majorFixed, majorDisputed, minor])
            expect(notice.promptText).toContain(ref);
        });
        await test.step("PLAN-02-Findings-Reminder", async () => {
          const reminder = await observer.waitForPrompt("coordinator", REMINDER);
          await fixture.waitForGate(readFence);
          expect(await observer.prompts("coordinator", REMINDER)).toHaveLength(1);
          const audit = await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"));
          expect(
            audit.filter(
              (row) =>
                row.pid === reminder.pid &&
                row.sequence > reminder.sequence &&
                /^\/session\/[^/]+\/abort$/.test(row.path),
            ),
          ).toEqual([]);
          await fixture.release(readFence);
        });
        await test.step("PLAN-02-Undecided-Blocks-Resubmit", async () => {
          await fixture.waitForGate(refused);
          expect((await state.plans()).plans).toHaveLength(1);
          expect((await state.task())?.taskState.planGate).toBe("authoring");
          // The completed reminder turn below also proves this refusal names the MINOR.
          await fixture.release(refused);
        });
        await test.step("PLAN-02-Dispute-Reverify", async () => {
          await fixture.waitForGate(firstReverify);
          const plan = (await state.plans()).pendingPlan;
          if (!plan) throw new Error("Repair Plan missing");
          expect(plan.revision).toBe(2);
          const passes = (await state.validations()).validations;
          expect(
            passes.filter((pass) => pass.planId === plan.id).map((pass) => pass.purpose),
          ).toEqual(["reverify"]);
          expect(passes.filter((pass) => pass.purpose === "fresh")).toHaveLength(1);
          const prompt = await observer.waitForPrompt("reviewer", /re-verification/i);
          expect(prompt.promptText).toContain(majorFixed);
          expect(prompt.promptText).toContain(majorDisputed);
          expect(prompt.promptText).toContain(RATIONALE);
          expect(prompt.promptText).not.toContain(minor);
          await observer.waitForTurn("coordinator", REMINDER);
          await observer.assertNoAbortAfter(
            "coordinator",
            await observer.waitForPrompt("coordinator", REMINDER),
          );
          const turn = (await coordinatorTurns()).find((row) =>
            row.input.startsWith("Validation findings are still open."),
          );
          expect(
            turn?.toolCalls.find((call) => call.expectedError === "submit_plan_undecided_findings")
              ?.error,
          ).toContain(minor);
          await fixture.release(firstReverify);
          await expect
            .poll(async () => (await state.task())?.taskState.planGate, { timeout: 40_000 })
            .toBe("awaiting_user");
          const original = (await state.validations()).validations.find(
            (pass) => pass.planId === firstPlanId,
          );
          if (!original) throw new Error("Original validation missing");
          expect(original.findings.filter((finding) => finding.severity === "MAJOR")).toEqual([
            expect.objectContaining({ status: "closed", decision: "fixed" }),
            expect.objectContaining({ status: "closed", decision: "wont_fix" }),
          ]);
          expect(await observer.prompts("coordinator", REMINDER)).toHaveLength(1);
        });
        await test.step("PLAN-02-Budget-Failure", async () => {
          for (const [index, label] of ["one", "two", "three"].entries()) {
            await fixture.navigate();
            await rejectPlan(
              page,
              `Pushback ${label}: make the boundary explanation more precise.`,
            );
            const revision = index + 3;
            await expect
              .poll(async () => (await state.plans()).plans[0]?.revision, { timeout: 40_000 })
              .toBe(revision);
            if (label === "three") {
              await fixture.waitForGate(fourthFresh);
              const plan = (await state.plans()).plans[0];
              if (!plan) throw new Error("Fifth Plan missing");
              lastPlanId = plan.id;
              expect(
                (await state.validations()).validations.filter((pass) => pass.purpose === "fresh"),
              ).toHaveLength(4);
              await fixture.release(fourthFresh);
            } else {
              const gate = label === "one" ? secondFresh : thirdFresh;
              await fixture.waitForGate(gate);
              const pending = (await state.plans()).pendingPlan;
              if (!pending) throw new Error("Fresh Plan missing");
              expect(
                await state.waitForValidation({
                  kind: "plan",
                  status: "running",
                  planId: pending.id,
                }),
              ).toMatchObject({ purpose: "fresh" });
              await fixture.release(gate);
              await expect
                .poll(async () => (await state.task())?.taskState.planGate, { timeout: 40_000 })
                .toBe("awaiting_user");
              const plan = (await state.plans()).pendingPlan;
              if (!plan) throw new Error("Fresh Plan missing");
              const planId = plan.id;
              const pass = await state.waitForValidation({
                kind: "plan",
                status: "completed",
                roundStatus: "settled",
                planId,
              });
              expect(pass).toMatchObject({ purpose: "fresh", findings: [] });
            }
          }
          await state.waitForPhase("closed", 90_000);
          const snapshot = await state.task();
          expect(snapshot?.taskState).toMatchObject({
            outcome: "error",
            closure: { cause: "plan_validation" },
          });
          const passes = (await state.validations()).validations;
          expect(
            passes.filter((pass) => pass.purpose === "fresh" && pass.status === "completed"),
          ).toHaveLength(4);
          expect(passes.filter((pass) => pass.purpose === "reverify")).toHaveLength(1);
          expect(passes.find((pass) => pass.planId === lastPlanId)?.findings).toEqual([
            expect.objectContaining({ ref: lastMajor, status: "open", severity: "MAJOR" }),
          ]);
          expect((await state.plans()).plans).toHaveLength(5);
          await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["runtime_stop", "db_repair"],
          });
        });
        await test.step("PLAN-02-Revive-Resubmit", async () => {
          await fixture.seeded.client.task.sendCoordinatorInput.mutate({
            ...state.owner,
            text: REVIVE,
            commandId: crypto.randomUUID(),
          });
          await fixture.waitForGate(revivedReverify);
          const snapshot = await state.task();
          expect(snapshot?.taskState).toMatchObject({ phase: "plan", cycle: firstCycle + 1 });
          const plan = (await state.plans()).pendingPlan;
          if (!plan) throw new Error("Revived Plan missing");
          expect(plan).toMatchObject({ number: firstPlanNumber + 1, revision: 1 });
          const passes = (await state.validations()).validations;
          expect(passes.filter((pass) => pass.purpose === "fresh")).toHaveLength(4);
          expect(
            passes.filter((pass) => pass.planId === plan.id).map((pass) => pass.purpose),
          ).toEqual(["reverify"]);
          const prompt = await observer.waitForPrompt(
            "reviewer_4",
            new RegExp(lastMajor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
          );
          expect(prompt.promptText).toMatch(/re-verification/i);
          await observer.waitForTurn("coordinator", REVIVE);
          const turn = (await coordinatorTurns()).find((row) => row.input.includes(REVIVE));
          expect(
            turn?.toolCalls.find((call) => call.name === "submit_plan")?.arguments,
          ).toMatchObject({ current_plan: null });
        });
        await test.step("PLAN-02-Clean-Settlement", async () => {
          await fixture.release(revivedReverify);
          await expect
            .poll(async () => (await state.task())?.taskState.planGate, { timeout: 40_000 })
            .toBe("awaiting_user");
          const passes = (await state.validations()).validations;
          expect(passes.find((pass) => pass.planId === lastPlanId)?.findings).toEqual([
            expect.objectContaining({ ref: lastMajor, status: "closed", decision: "fixed" }),
          ]);
          expect(passes.filter((pass) => pass.purpose === "fresh")).toHaveLength(4);
          expect(
            passes
              .find((pass) => pass.planId === firstPlanId)
              ?.findings.find((finding) => finding.ref === minor)?.status,
          ).toBe("open");
          await fixture.navigate();
          await approvePlan(page);
          await state.waitForPhase("execute");
          await observer.waitForTurn("coordinator", PLAN_APPROVED);
          expect(
            (await state.validations()).validations
              .find((pass) => pass.planId === firstPlanId)
              ?.findings.find((finding) => finding.ref === minor),
          ).toMatchObject({ status: "closed", closedReason: "accepted" });
          for (const handle of [
            "coordinator",
            "reviewer",
            "reviewer_2",
            "reviewer_3",
            "reviewer_4",
          ]) {
            const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle));
            expect(turns.every((turn) => turn.matcher !== "fallback" && turn.error === null)).toBe(
              true,
            );
            expect(
              turns
                .flatMap((turn) => turn.toolCalls)
                .every((call) => call.error === undefined || call.expectedError !== undefined),
            ).toBe(true);
          }
        });
      } finally {
        observer.dispose();
      }
    },
  );
});
