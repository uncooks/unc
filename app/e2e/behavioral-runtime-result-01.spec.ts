import {
  withCaseMemory,
  caseMemory,
  memoryChanges,
  SHARED_MEMORY,
  STAGED_MEMORY,
} from "./helpers/behavioral-memory";
// Covers RES-01.
import { expect, test } from "@playwright/test";
import { expectTaskStateRow } from "./helpers/sidebar";
import {
  awaitsRelease,
  bagRef,
  callsTool,
  commits,
  decidesFindings,
  editsFiles,
  holdsDirty,
  readAgentTurns,
  reportsFindings,
  responds,
  script,
  submitsPlan,
  submitsResult,
  updatesFindings,
  updatesMemories,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  cleanValidationPass,
  idleReplies,
  PLAN_APPROVED,
  SETTLEMENT,
} from "./helpers/behavioral-programs";
import { acceptResult, mentionValidator, requestResultChanges } from "./helpers/behavioral-review";
import {
  assertResultCaseTurns,
  releaseObservedCommit,
  required,
  startResultCase,
} from "./helpers/behavioral-result-cases";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const PATH = "src/tray/budget-window.ts";
const DISPUTE = "The wider setting is within the agreed serving temperature range.";

test("RES-01 Code task repaired to acceptance", async ({ page }, info) => {
  test.setTimeout(600_000);
  let slug = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = withCaseMemory(behavioralScenario(unique, provider));
        slug = scenario.slug;
        return scenario;
      },
    },
    async (fixture) => {
      const memory = await caseMemory(fixture);
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const dirtyGate = fixture.gate("res-01-dirty");
      const commitGates = Array.from({ length: 6 }, (_, index) =>
        fixture.gate(`res-01-commit-${index + 1}`),
      );
      const validatorGates = [
        fixture.gate("res-01-first-pass"),
        fixture.gate("res-01-reverify"),
        fixture.gate("res-01-final-pass"),
        fixture.gate("res-01-revive-reverify"),
      ];
      const ref = (number: number, finding: number) =>
        `unc://${slug}/validation/${number}/${finding}`;
      const submit = (index: number) => [
        editsFiles({ [PATH]: `export const window = ${index};\n` }),
        commits(`fix: thermostat repair ${index}`, [PATH]),
        awaitsRelease(required(commitGates[index - 1], "Release gate"), { timeoutMs: 120_000 }),
        submitsResult({ command_id: `res-01-${index}`, summary: `Thermostat repair ${index}.` }),
      ];
      const coordinator = idleReplies(
        script()
          .turn(submitsPlan("# Plan\n\nRepair the serving thermostat and validate its Result.\n"))
          .on(
            PLAN_APPROVED,
            updatesMemories({
              ref: `memory://${String(memory.seq)}`,
              content: STAGED_MEMORY,
              rationale: "Keep verified retry guidance",
            }),
            editsFiles({ [PATH]: "export const window = 1;\n" }),
            holdsDirty(2_500),
            awaitsRelease(dirtyGate, { timeoutMs: 120_000 }),
            callsTool(
              "submit_result",
              { command_id: "res-01-dirty-refusal", summary: "Uncommitted thermostat." },
              { expectError: "commit all work before submitting the Result" },
            ),
            commits("fix: thermostat repair 1", [PATH]),
            awaitsRelease(required(commitGates[0], "Release gate"), { timeoutMs: 120_000 }),
            submitsResult({
              command_id: "res-01-1",
              summary: "Initial thermostat implementation.",
            }),
          )
          .on(
            SETTLEMENT,
            decidesFindings([ref(1, 1)], "fixed"),
            decidesFindings([ref(1, 2)], "wont_fix", DISPUTE),
            decidesFindings([ref(1, 3)], "wont_fix", "The advisory logging style is deliberate."),
            ...submit(2),
          )
          .onEach(SETTLEMENT, responds("Result validation settlement received."))
          .on(/User pushback 1/, ...submit(3))
          .on(/User pushback 2/, ...submit(4))
          .on(/User pushback 3/, ...submit(5))
          .on(/Revive Result delivery/, decidesFindings([ref(5, 1)], "fixed"), ...submit(6)),
      );
      await fixture.program("coordinator", coordinator.build());
      await fixture.program(
        "reviewer",
        idleReplies(
          script()
            .turn(
              awaitsRelease(required(validatorGates[0], "Release gate"), {
                busy: true,
                timeoutMs: 120_000,
              }),
              reportsFindings([
                {
                  severity: "MAJOR",
                  title: "Clamp the serving window",
                  detail: "The window needs a lower bound.",
                },
                {
                  severity: "MAJOR",
                  title: "Recheck the wider setting",
                  detail: "The wider setting needs another look.",
                },
                {
                  severity: "MINOR",
                  title: "Logging style",
                  detail: "Consider a shorter logging message.",
                },
              ]),
              ...cleanValidationPass("Two MAJOR findings and one MINOR finding remain."),
            )
            .turn(
              awaitsRelease(required(validatorGates[1], "Release gate"), {
                busy: true,
                timeoutMs: 120_000,
              }),
              updatesFindings(
                "assigned",
                "resolved",
                "The repaired and disputed MAJOR findings are resolved.",
              ),
              ...cleanValidationPass("Both MAJOR findings are resolved."),
            ),
        ).build(),
      );
      // Every fresh round runs on its own validator instance.
      await fixture.program(
        "reviewer_2",
        idleReplies(script().turn(...cleanValidationPass("Second fresh pass is clean."))).build(),
      );
      await fixture.program(
        "reviewer_3",
        idleReplies(script().turn(...cleanValidationPass("Third fresh pass is clean."))).build(),
      );
      await fixture.program(
        "reviewer_4",
        idleReplies(
          script()
            .turn(
              awaitsRelease(required(validatorGates[2], "Release gate"), {
                busy: true,
                timeoutMs: 120_000,
              }),
              reportsFindings([
                {
                  severity: "MAJOR",
                  title: "Final thermostat boundary",
                  detail: "The final boundary remains wrong.",
                },
              ]),
              ...cleanValidationPass("A MAJOR finding remains after the full fresh budget."),
            )
            .turn(
              awaitsRelease(required(validatorGates[3], "Release gate"), {
                busy: true,
                timeoutMs: 120_000,
              }),
              updatesFindings(
                "assigned",
                "resolved",
                "The revived repair fixes the final boundary.",
              ),
              ...cleanValidationPass("The retained MAJOR is resolved."),
            ),
        ).build(),
      );
      let initialResultId = "";
      let originalCycle = 0;
      try {
        await startResultCase(fixture, page, "full");
        await test.step("RES-01-Submit-Before-Commit", async () => {
          await fixture.waitForGate(dirtyGate);
          expect(
            (await state.artifacts()).artifacts.filter((artifact) => artifact.type === "commit"),
          ).toHaveLength(0);
          await fixture.release(dirtyGate);
          await releaseObservedCommit(fixture, required(commitGates[0], "Release gate"));
          const result = required(await state.waitForAttempts(1), "Result");
          initialResultId = result.id;
          originalCycle = required(await state.task(), "Task").taskState.cycle;
          await observer.waitForTurn("coordinator", PLAN_APPROVED);
          const refusal = (
            await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))
          )
            .flatMap((turn) => turn.toolCalls)
            .find((call) => call.expectedError === "commit all work before submitting the Result");
          expect(refusal?.error).toContain("commit all work before submitting the Result");
          expect(result.attempts[0]?.number).toBe(1);
          await fixture.waitForGate(required(validatorGates[0], "Release gate"));
        });
        await test.step("RES-01-Changes-Requested", async () => {
          const assignment = await observer.waitForPrompt(
            "reviewer",
            /Review memory changes since the last review:/,
          );
          expect(assignment.promptText).toContain("Keep verified retry guidance");
          await fixture.release(required(validatorGates[0], "Release gate"));
          const pass = await state.waitForValidation({ kind: "result", status: "completed" });
          expect(pass.purpose).toBe("fresh");
          expect(pass.findings.map((finding) => finding.severity)).toEqual([
            "MAJOR",
            "MAJOR",
            "MINOR",
          ]);
          await expect
            .poll(async () => (await state.results()).currentResult?.attempts[0]?.state, {
              timeout: 40_000,
            })
            .toBe("changes_requested");
          await state.waitForPhase("execute");
          const notice = await observer.waitForPrompt("coordinator", SETTLEMENT);
          for (const index of [1, 2, 3]) expect(notice.promptText).toContain(ref(1, index));
        });
        await test.step("RES-01-Reverify-Resolved", async () => {
          await releaseObservedCommit(fixture, required(commitGates[1], "Release gate"));
          const result = required(await state.waitForAttempts(2), "Result");
          await fixture.waitForGate(required(validatorGates[1], "Release gate"));
          const prompt = await observer.waitForPrompt("reviewer", /re-verification/i);
          expect(prompt.promptText).toContain(DISPUTE);
          expect(prompt.promptText).toContain(ref(1, 1));
          expect(prompt.promptText).toContain(ref(1, 2));
          const passes = (await state.validations()).validations.filter(
            (pass) => pass.attemptId === result.attempts[1]?.id,
          );
          expect(passes).toHaveLength(1);
          expect(passes[0]?.purpose).toBe("reverify");
          await fixture.release(required(validatorGates[1], "Release gate"));
          await state.waitForValidation({
            kind: "result",
            status: "completed",
            attemptId: required(result.attempts[1], "Result attempt").id,
          });
          await state.waitForPhase("assess");
          const originals =
            (await state.validations()).validations.find((pass) =>
              pass.findings.some((finding) => finding.ref === ref(1, 1)),
            )?.findings ?? [];
          expect(originals.slice(0, 2)).toEqual([
            expect.objectContaining({ status: "closed", closedReason: "resolved" }),
            expect.objectContaining({ status: "closed", closedReason: "resolved" }),
          ]);
          expect((await state.validations()).validationOutlook.result?.freshRemaining).toBe(3);
        });
        await test.step("RES-01-User-Pushback-Spends-Fresh-Budget", async () => {
          for (const [index, remaining] of [
            [3, 2],
            [4, 1],
            [5, 0],
          ] as const) {
            await page.reload();
            await requestResultChanges(
              page,
              `User pushback ${index - 2}: tighten this thermostat repair and resubmit.`,
            );
            await releaseObservedCommit(fixture, required(commitGates[index - 1], "Release gate"));
            const result = required(await state.waitForAttempts(index), "Result");
            const attempt = required(result.attempts[index - 1], "Result attempt");
            if (index === 5) {
              await fixture.waitForGate(required(validatorGates[2], "Release gate"));
              await fixture.release(required(validatorGates[2], "Release gate"));
            }
            const pass = await state.waitForValidation({
              kind: "result",
              status: "completed",
              attemptId: attempt.id,
            });
            expect(pass.purpose).toBe("fresh");
            expect(pass.findings).toHaveLength(index === 5 ? 1 : 0);
            if (index < 5)
              expect((await state.validations()).validationOutlook.result?.freshRemaining).toBe(
                remaining,
              );
            if (index < 5) await state.waitForPhase("assess");
          }
          const passes = (await state.validations()).validations;
          expect(
            passes.filter((pass) => pass.purpose === "fresh" && pass.status === "completed"),
          ).toHaveLength(4);
          expect(passes.filter((pass) => pass.purpose === "reverify")).toHaveLength(1);
        });
        await test.step("RES-01-Budget-Failure", async () => {
          await state.waitForPhase("closed");
          expect((await state.task())?.taskState).toMatchObject({
            outcome: "error",
            closure: { outcome: "error", cause: "code_validation" },
          });
          await expectTaskStateRow(page, "Outcome", "Code validation failed", 40_000);
          const finding = (await state.validations()).validations
            .flatMap((pass) => pass.findings)
            .find((row) => row.ref === ref(5, 1));
          expect(finding).toMatchObject({ severity: "MAJOR", status: "open" });
        });
        await test.step("RES-01-Failed-Keeps-Staged-Memory", async () => {
          expect((await memoryChanges(fixture)).changes).toContainEqual(
            expect.objectContaining({ seq: memory.seq, status: "pending", content: STAGED_MEMORY }),
          );
          expect(
            await fixture.seeded.client.memory.get.query({
              projectId: fixture.seeded.projectId,
              id: memory.id,
            }),
          ).toMatchObject({ content: SHARED_MEMORY });
        });
        await test.step("RES-01-Revive-Submit", async () => {
          await fixture.seeded.client.task.sendCoordinatorInput.mutate({
            ...state.owner,
            text: "Revive Result delivery. Fix the final thermostat boundary and resubmit.",
            commandId: crypto.randomUUID(),
          });
          await releaseObservedCommit(fixture, required(commitGates[5], "Release gate"));
          const result = required(await state.waitForAttempts(1), "Result");
          expect(result.id).not.toBe(initialResultId);
          expect(result.attempts[0]?.number).toBe(1);
          expect((await state.task())?.taskState.cycle).toBe(originalCycle + 1);
          await fixture.waitForGate(required(validatorGates[3], "Release gate"));
          const pass = await state.waitForValidation({
            kind: "result",
            status: "running",
            attemptId: required(result.attempts[0], "Result attempt").id,
          });
          expect(pass.purpose).toBe("reverify");
          expect((await state.validations()).validationOutlook.result?.freshRemaining).toBe(0);
          expect(
            (await state.validations()).validations.filter(
              (row) => row.attemptId === required(result.attempts[0], "Result attempt").id,
            ),
          ).toHaveLength(1);
          const prompt = await observer.waitForPrompt("reviewer_4", new RegExp(ref(5, 1)));
          expect(prompt.promptText).toContain(ref(5, 1));
        });
        await test.step("RES-01-Accept", async () => {
          const result = required((await state.results()).currentResult, "Result");
          await fixture.release(required(validatorGates[3], "Release gate"));
          await state.waitForValidation({
            kind: "result",
            status: "completed",
            attemptId: required(result.currentAttemptId, "Current attempt"),
          });
          await state.waitForPhase("assess");
          await page.reload();
          await acceptResult(page);
          await state.waitForPhase("closed");
          expect((await state.task())?.taskState.outcome).toBe("success");
          await expect
            .poll(
              async () =>
                (await memoryChanges(fixture)).changes.find((head) => head.seq === memory.seq)
                  ?.status,
            )
            .toBe("applied");
          expect(
            await fixture.seeded.client.memory.get.query({
              projectId: fixture.seeded.projectId,
              id: memory.id,
            }),
          ).toMatchObject({ content: STAGED_MEMORY });
          await assertResultCaseTurns(fixture, [
            "reviewer",
            "reviewer_2",
            "reviewer_3",
            "reviewer_4",
          ]);
        });
      } finally {
        observer.dispose();
      }
    },
  );
});

test("RES-01 A collaboration repairs its current Result after an idle review reminder", async ({
  page,
}, info) => {
  test.setTimeout(260_000);
  let findingRef = "";
  const findingsReminder = /^Validation findings are still open\./;
  await withBehavioralRuntime(
    page,
    info,
    {
      bindAgentPrograms: true,
      scenario: (unique) => {
        const scenario = behavioralScenario(unique);
        scenario.workflow.isCollabWorkflow = true;
        required(scenario.tasks[0], "Collaboration").requirePlanApproval = false;
        findingRef = `unc://${scenario.slug}/validation/1/1`;
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const repair = fixture.gate("res-01-collab-repair");
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              callsTool(
                "create_document",
                {
                  title: "Tea serving recommendation",
                  kind: "general",
                  body: "Serve tea warm.",
                  rationale: "Record the requested serving recommendation.",
                },
                { saveAs: "recommendation" },
              ),
              submitsResult({
                command_id: "res-01-collab-first",
                summary: "Serve tea warm.",
                include: [bagRef("recommendation.result_ref")],
              }),
            )
            .onEach(SETTLEMENT, responds("The review report is noted."))
            .on(
              findingsReminder,
              awaitsRelease(repair, { busy: true, timeoutMs: 120_000 }),
              decidesFindings(
                [findingRef],
                "fixed",
                "The recommendation now specifies a lower bound.",
              ),
              callsTool(
                "update_document",
                {
                  ref: bagRef("recommendation.result_ref"),
                  body: "Serve tea at 62°C or above.",
                  rationale: "Specify the minimum serving temperature.",
                },
                { saveAs: "revisedRecommendation" },
              ),
              submitsResult({
                command_id: "res-01-collab-repair",
                summary: "Serve tea at 62°C or above.",
                include: [bagRef("revisedRecommendation.result_ref")],
              }),
            ),
        ).build(),
      );
      await fixture.program(
        "reviewer",
        script()
          .turn(
            reportsFindings([
              {
                severity: "MAJOR",
                title: "Specify the serving temperature",
                detail: "Specify the minimum safe serving temperature.",
              },
            ]),
            ...cleanValidationPass("One actionable finding remains."),
          )
          .on(
            /re-verification/i,
            updatesFindings("assigned", "resolved", "The recommendation now has a lower bound."),
            ...cleanValidationPass("The replacement satisfies the lower bound."),
          )
          .build(),
      );

      try {
        await test.step("RES-01-Current-Collab-Review", async () => {
          await fixture.boot();
          await fixture.go();
          const first = required((await state.waitForAttempts(1))?.attempts[0], "First attempt");
          await state.waitForPhase("assess");
          expect(
            await fixture.seeded.client.task.get.query({
              projectId: fixture.seeded.projectId,
              id: fixture.task.id,
            }),
          ).toMatchObject({ kind: "collab", deliveryCode: "not_required" });
          await mentionValidator(
            page,
            required(fixture.seeded.roleIds.Reviewer, "Reviewer role"),
            "Check that the serving recommendation includes a lower bound.",
          );
          const pass = await state.waitForValidation({
            kind: "result",
            status: "completed",
            roundStatus: "settled",
            attemptId: first.id,
          });
          expect(pass.findings).toMatchObject([
            { ref: findingRef, status: "open", severity: "MAJOR" },
          ]);
          await state.waitForPhase("execute");
          const settlement = await observer.waitForPrompt("coordinator", SETTLEMENT);
          expect(settlement.promptText).toContain(findingRef);
          await observer.waitForTurn("coordinator", SETTLEMENT);

          const reminder = await observer.waitForPrompt(
            "coordinator",
            findingsReminder,
            settlement.sequence,
          );
          expect(reminder.promptText).toContain(first.ref);
          expect(reminder.promptText).toContain(findingRef);
          await fixture.waitForGate(repair);
          expect(await observer.prompts("coordinator", findingsReminder)).toHaveLength(1);
          await fixture.release(repair);

          const result = required(await state.waitForAttempts(2), "Repaired Result");
          const next = required(result.attempts[1], "Replacement attempt");
          expect(result.currentAttemptId).toBe(next.id);
          const reverify = await state.waitForValidation({
            kind: "result",
            status: "completed",
            roundStatus: "settled",
            attemptId: next.id,
          });
          expect(reverify.purpose).toBe("reverify");
          await state.waitForPhase("assess");
          await observer.waitForTurn("coordinator", /The replacement satisfies the lower bound\./);
          expect(
            (await state.validations()).validations
              .flatMap((row) => row.findings)
              .filter((finding) => finding.status === "open"),
          ).toEqual([]);
          expect(
            (await state.runIdleQuiescence()).filter(
              (row) => row.kind === "result_validation_findings_nudge",
            ),
          ).toHaveLength(1);
          expect(await observer.prompts("coordinator", findingsReminder)).toHaveLength(1);
          await assertResultCaseTurns(fixture);
        });
      } finally {
        observer.dispose();
        await page.goto("about:blank");
      }
    },
  );
});
