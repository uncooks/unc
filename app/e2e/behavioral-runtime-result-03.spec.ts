// Covers RES-03.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  commits,
  crashes,
  editsFiles,
  readAgentAudit,
  responds,
  script,
  submitsPlan,
  submitsResult,
  waitForAgentAudit,
  type AgentAuditRecord,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  CANCELLATION_NOTICE,
  cleanValidationPass,
  idleReplies,
  PLAN_APPROVED,
  SETTLEMENT,
} from "./helpers/behavioral-programs";
import {
  acceptResult,
  approvePlan,
  behavioralReview,
  openResultReview,
} from "./helpers/behavioral-review";
import {
  assertResultCaseTurns,
  releaseObservedCommit,
  required,
  startResultCase,
} from "./helpers/behavioral-result-cases";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const PATH = "src/tray/parked-window.ts";
const COMMENT = "Use a three-degree hysteresis window on this line.";
const FEEDBACK = "Tighten the serving thermostat window and resubmit.";
const NUDGE =
  "Your last Result attempt came back with changes requested, and you have gone idle without resubmitting.";

test("RES-03 The user asks for changes on a parked review", async ({ page }, info) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    info,
    { fakeGitLab: true, scenario: behavioralScenario },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const review = behavioralReview(fixture);
      const initialCommit = fixture.gate("res-03-initial-commit");
      const nudgeGate = fixture.gate("res-03-nudge-observed");
      const repairCommit = fixture.gate("res-03-repair-commit");
      const crashGate = fixture.gate("res-03-validator-loss");
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              submitsPlan("# Plan\n\nImplement the serving thermostat and wait for its review.\n"),
            )
            .on(
              PLAN_APPROVED,
              editsFiles({ [PATH]: "export const hysteresis = 1;\n" }),
              commits("fix: implement the serving thermostat", [PATH]),
              awaitsRelease(initialCommit, { timeoutMs: 120_000 }),
              submitsResult({
                command_id: "res-03-1",
                summary: "Serving thermostat ready for review.",
              }),
            )
            .onEach(
              /^The current plan was rejected/,
              submitsPlan(
                "# Replacement Plan\n\nKeep the existing thermostat commit and clarify review.",
              ),
            )
            .on(
              PLAN_APPROVED,
              submitsResult({
                command_id: "res-03-replan-live",
                summary: "Thermostat review after live replanning.",
              }),
            )
            .on(
              PLAN_APPROVED,
              submitsResult({
                command_id: "res-03-replan-parked",
                summary: "Thermostat review after dormant replanning.",
              }),
            )
            .on(
              /^The user reviewed/,
              responds(
                "The parked review's line comments are received. I have not resubmitted yet.",
              ),
            )
            .on(
              NUDGE,
              responds("The unsubmitted Result reminder is received."),
              awaitsRelease(nudgeGate, { busy: true, timeoutMs: 120_000 }),
              editsFiles({ [PATH]: "export const hysteresis = 3;\n" }),
              commits("fix: apply the parked line comments", [PATH]),
              awaitsRelease(repairCommit, { timeoutMs: 120_000 }),
              submitsResult({
                command_id: "res-03-2",
                summary: "Applied the review's three-degree window.",
              }),
            )
            .onEach(SETTLEMENT, responds("Result validation settlement received."))
            .onEach(
              CANCELLATION_NOTICE,
              responds(
                "The unavailable round grants no validation approval. Waiting for user review.",
              ),
            )
            .onEach(
              /^Worker reviewer_2 exited \(code=73, signal=none\)\.$/,
              responds(
                "The validator process was lost. The user can review the unavailable Result.",
              ),
            ),
        ).build(),
      );
      await fixture.program(
        "reviewer",
        idleReplies(
          script().turn(...cleanValidationPass("The first serving thermostat Result is clean.")),
        ).build(),
      );
      // The repaired attempt's fresh round runs on its own validator instance.
      await fixture.program(
        "reviewer_2",
        idleReplies(
          script().turn(
            awaitsRelease(crashGate, { busy: true, timeoutMs: 120_000 }),
            crashes({ exitCode: 73 }),
          ),
        ).build(),
      );
      let initialPid: number;
      let commentPrompt: AgentAuditRecord;
      let nudgePrompt: AgentAuditRecord;
      let firstAttemptId = "";
      let changeReviewId = "";
      try {
        await startResultCase(fixture, page, "full");
        await test.step("RES-03-Ready-For-Review", async () => {
          const commit = await releaseObservedCommit(fixture, initialCommit);
          const result = required(await state.waitForAttempts(1), "Result");
          firstAttemptId = required(result.attempts[0], "Result attempt").id;
          await state.waitForValidation({
            kind: "result",
            status: "completed",
            attemptId: firstAttemptId,
          });
          await state.waitForPhase("assess");
          expect((await state.results()).currentResult?.attempts[0]).toMatchObject({
            state: "submitted",
            validation: { status: "passed" },
          });
          const coordinator = (await state.agents()).agents.find(
            (agent) => agent.id === commit.agentId,
          );
          if (!coordinator?.pid) throw new Error("First coordinator process missing");
          initialPid = (await observer.waitForPrompt("coordinator", PLAN_APPROVED)).pid;
          await observer.waitForPrompt("reviewer", /Run a review pass for Result/);
        });
        await test.step("RES-03-Replan-Review-And-Dormancy", async () => {
          await fixture.seeded.client.task.setValidationEffort.mutate({
            ...state.owner,
            effort: "off",
          });
          for (const [index, dormant] of [false, true].entries()) {
            if (dormant) {
              await expect
                .poll(
                  async () => {
                    await fixture.seeded.client.e2e.runDormancySweep.mutate({
                      ...state.owner,
                      ttlMs: 1,
                    });
                    return (await state.task())?.taskState.assessMode;
                  },
                  { timeout: 60_000 },
                )
                .toBe("dormant");
              await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
                ...state.owner,
                kinds: ["runtime_stop"],
              });
            }
            const previous = required(
              (await state.results()).currentResult?.attempts.at(-1),
              "Reviewed attempt",
            );
            await review.requestReplanning(
              `Preserve the thermostat commit and revise review ${String(index + 1)}.`,
            );
            await state.waitForPlan();
            expect((await state.task())?.taskState.phase).toBe("plan");
            expect(
              (await state.results()).currentResult?.attempts.find((a) => a.id === previous.id)
                ?.state,
            ).toBe("changes_requested");
            await approvePlan(page);
            await state.waitForAttempts(index + 2);
            await state.waitForPhase("assess");
          }
          firstAttemptId = required(
            (await state.results()).currentResult?.attempts[2],
            "Current review",
          ).id;
          await fixture.seeded.client.task.setValidationEffort.mutate({
            ...state.owner,
            effort: "full",
          });
        });
        await test.step("RES-03-Parked", async () => {
          await expect
            .poll(
              async () => {
                await fixture.seeded.client.e2e.runDormancySweep.mutate({
                  ...state.owner,
                  ttlMs: 1,
                });
                return (await state.task())?.taskState;
              },
              { timeout: 60_000, intervals: [250, 500, 1_000] },
            )
            .toMatchObject({ phase: "assess", assessMode: "dormant" });
          await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["runtime_stop", "db_repair"],
          });
          await expect
            .poll(
              async () =>
                (await state.agents()).agents.find(
                  (agent) => agent.roleId === fixture.seeded.roleIds.Coordinator,
                )?.pid,
              { timeout: 40_000 },
            )
            .toBeNull();
          expect((await state.results()).currentResult?.currentAttemptId).toBe(firstAttemptId);
        });
        await test.step("RES-03-Parked-Comments", async () => {
          await review.requestResultChanges(FEEDBACK, [
            { file: PATH, line: 1, side: "new", body: COMMENT },
          ]);
          await expect
            .poll(
              async () =>
                (await state.results()).currentResult?.attempts[2]?.reviews.find(
                  (row) => row.decision === "changes_requested",
                ),
              { timeout: 40_000 },
            )
            .toMatchObject({ feedback: expect.stringContaining(FEEDBACK), ingress: "browser" });
          const priorReview = (await state.results()).currentResult?.attempts[2]?.reviews.find(
            (row) => row.decision === "changes_requested",
          );
          changeReviewId = required(priorReview, "Change-request review").id;
          await state.waitForPhase("execute");
          commentPrompt = await observer.waitForPrompt("coordinator", /^The user reviewed/);
          expect(commentPrompt.promptText).toContain(`] ${PATH}:1\n`);
          expect(commentPrompt.promptText).toContain(COMMENT);
          expect(commentPrompt.promptText).toContain(FEEDBACK);
          expect(commentPrompt.pid).not.toBe(initialPid);
          expect((await state.task())?.taskState.assessMode).not.toBe("dormant");
        });
        await test.step("RES-03-Unsubmitted-Nudge", async () => {
          nudgePrompt = await observer.waitForPrompt("coordinator", new RegExp(NUDGE));
          expect(nudgePrompt.sequence).toBeGreaterThan(commentPrompt.sequence);
          await fixture.waitForGate(nudgeGate);
          expect((await state.results()).currentResult?.attempts).toHaveLength(3);
          expect(await observer.prompts("coordinator", new RegExp(NUDGE))).toHaveLength(1);
        });
        await test.step("RES-03-Answers-Review", async () => {
          await fixture.release(nudgeGate);
          await releaseObservedCommit(fixture, repairCommit);
          const result = required(await state.waitForAttempts(4), "Result");
          expect(result.attempts[3]).toMatchObject({
            number: 4,
            summary: "Applied the review's three-degree window.",
          });
          expect(result.attempts[2]?.reviews).toContainEqual(
            expect.objectContaining({
              id: changeReviewId,
              decision: "changes_requested",
              feedback: expect.stringContaining(FEEDBACK),
            }),
          );
          await observer.waitForTurn("coordinator", NUDGE);
          const prompts = await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"));
          expect(
            prompts.find((row) => row.sequence === nudgePrompt.sequence)?.sequence,
          ).toBeGreaterThan(commentPrompt.sequence);
          await fixture.waitForGate(crashGate);
        });
        await test.step("RES-03-Accept-Over-Unavailable", async () => {
          const result = required((await state.results()).currentResult, "Result");
          const attempt = required(result.attempts[3], "Result attempt");
          const validation = await state.waitForValidation({
            kind: "result",
            status: "running",
            attemptId: attempt.id,
          });
          const validatorPrompt = await observer.waitForPrompt(
            "reviewer_2",
            /Run a review pass for Result/,
          );
          await fixture.release(crashGate);
          await waitForAgentAudit(
            fixture.fakeAgentDir,
            fixture.branch("reviewer_2"),
            {
              afterSequence: validatorPrompt.sequence,
              pid: validatorPrompt.pid,
              method: "PROCESS",
              path: "/process/exit",
            },
            { timeoutMs: 40_000 },
          );
          await expect
            .poll(
              async () => (await state.results()).currentResult?.attempts[3]?.validation.status,
              { timeout: 60_000 },
            )
            .toBe("unavailable");
          expect(
            (await state.validations()).validations.find((pass) => pass.id === validation.id)
              ?.status,
          ).toBe("errored");
          const cancelled = await observer.waitForPrompt("coordinator", CANCELLATION_NOTICE);
          expect(cancelled.promptText).toContain("Cancellation grants no validation approval.");
          expect(cancelled.promptText).toContain(
            "Validation could not complete because the validator agent exited with code 73.",
          );
          await observer.waitForTurn("coordinator", CANCELLATION_NOTICE);
          const loss = await observer.waitForPrompt("coordinator", /Worker reviewer_2 exited/);
          expect(loss.promptText).toBe("Worker reviewer_2 exited (code=73, signal=none).");
          await observer.waitForTurn("coordinator", loss.promptText ?? "");
          await page.reload();
          await openResultReview(page);
          await expect(page.getByTestId("result-panel")).toContainText(
            "Validation could not complete because the validator agent exited with code 73.",
          );
          await acceptResult(page);
          await state.waitForPhase("closed");
          expect((await state.task())?.taskState.outcome).toBe("success");
          expect(await observer.prompts("coordinator", new RegExp(NUDGE))).toHaveLength(1);
          await assertResultCaseTurns(fixture, ["reviewer", "reviewer_2"]);
        });
      } finally {
        observer.dispose();
      }
    },
  );
});
