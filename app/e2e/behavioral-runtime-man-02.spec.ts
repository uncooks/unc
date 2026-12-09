// Covers the optional delivery checkpoints of MAN case 2.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  commits,
  editsFiles,
  reportsFindings,
  responds,
  script,
  submitsResult,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { cleanValidationPass, idleReplies, SETTLEMENT } from "./helpers/behavioral-programs";
import { assertScriptedTurns, observeAgentCommit } from "./helpers/behavioral-result-evidence";
import { required } from "./helpers/behavioral-result-cases";
import { mentionValidator } from "./helpers/behavioral-review";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { renderedTaskActionCredentials } from "./helpers/task-action";

const BRIEF = "Adjust the manager serving window";
const PATH = "src/manager-window.ts";
const SUBMIT = /MAN-02: Please submit a Result for the serving window/;
const RESULT_REMINDER = /gone idle without submitting a Result/;
const FINDINGS_REMINDER = /^Validation findings are still open\./;

test("MAN-02 A Code Manager submits on request and stays quiet after validation", async ({
  page,
}, info) => {
  test.setTimeout(240_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => ({
        ...behavioralScenario(unique, provider),
        tasks: [],
      }),
    },
    async (fixture) => {
      const { client, projectId } = fixture.seeded;
      const created = await client.task.createManager.mutate({
        projectId,
        brief: BRIEF,
        commandId: crypto.randomUUID(),
      });
      const manager = required(
        await client.task.get.query({ projectId, id: created.taskId }),
        "Manager task",
      );
      expect(manager).toMatchObject({
        kind: "manager",
        deliveryCode: "required",
        resultRequirement: "optional",
      });
      const task = { id: manager.id, slug: manager.slug, number: manager.number };
      const state = behavioralState({ seeded: fixture.seeded, task });
      const observer = observeBehavioralNotifications(page, fixture, task);
      const commit = fixture.gate("man-02-commit");
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              editsFiles({ [PATH]: "export const servingWindow = 62;\n" }),
              commits("test: adjust manager serving window", [PATH]),
              awaitsRelease(commit, { busy: true, timeoutMs: 120_000 }),
              responds("The window is committed."),
            )
            .on(
              SUBMIT,
              submitsResult({ command_id: "man-02-result", summary: "Manager serving window." }),
            )
            .on(SETTLEMENT, responds("The review report is noted.")),
        ).build(),
        task,
      );
      await fixture.program(
        "reviewer",
        script()
          .turn(
            reportsFindings([
              {
                severity: "MAJOR",
                title: "Manager window needs a lower bound",
                detail: "The change needs protection from values below the serving range.",
              },
            ]),
            ...cleanValidationPass("One actionable finding remains."),
          )
          .build(),
        task,
      );
      try {
        await fixture.boot();
        await fixture.navigate(task);
        await test.step("MAN-02-Optional-Result-No-Reminder", async () => {
          await client.task.startTask.mutate({
            ...state.owner,
            ...(await renderedTaskActionCredentials(client, projectId, task.id, "start_task")),
            runtimeId: fixture.runtimeId,
            adapterType: "opencode",
            model: "fake/scripted",
          });
          await fixture.waitForGate(commit);
          await observeAgentCommit(fixture, "coordinator", task);
          await fixture.release(commit);
          await observer.waitForTurn("coordinator", /^Run `read .* to get your assignment\./);
          await state.waitForPhase("execute");
          expect((await state.results()).currentResult).toBeNull();
          expect(await state.runIdleQuiescence()).toEqual([]);
          expect(await observer.prompts("coordinator", RESULT_REMINDER)).toHaveLength(0);

          await client.task.sendCoordinatorInput.mutate({
            ...state.owner,
            text: "MAN-02: Please submit a Result for the serving window",
            commandId: crypto.randomUUID(),
          });
          await observer.waitForTurn("coordinator", SUBMIT);
          const result = required(await state.waitForAttempts(1), "Manager Result");
          expect(result.attempts[0]).toMatchObject({
            summary: "Manager serving window.",
            state: "submitted",
          });
          await state.waitForPhase("assess");
          await expect(page.getByTestId("sidebar-result-row")).toBeVisible();
          expect(await observer.prompts("coordinator", RESULT_REMINDER)).toHaveLength(0);
        });

        await test.step("MAN-02-Quiet-Review", async () => {
          const result = required((await state.results()).currentResult, "Manager Result");
          const attemptId = required(result.currentAttemptId, "Manager attempt");
          await mentionValidator(
            page,
            required(fixture.seeded.roleIds.Reviewer, "Reviewer role"),
            "Check the serving window boundary.",
          );
          const pass = await state.waitForValidation({
            kind: "result",
            status: "completed",
            roundStatus: "settled",
            attemptId,
          });
          const finding = required(pass.findings[0], "Manager validation finding");
          expect(pass.findings).toHaveLength(1);
          expect(finding).toMatchObject({
            severity: "MAJOR",
            status: "open",
            decisionStatus: "none",
          });
          const settlement = await observer.waitForPrompt("coordinator", SETTLEMENT);
          expect(settlement.promptText).toContain(finding.ref);
          await observer.waitForTurn("coordinator", SETTLEMENT);
          await state.waitForPhase("execute");
          expect(await state.runIdleQuiescence()).toEqual([]);
          expect(await observer.prompts("coordinator", FINDINGS_REMINDER)).toHaveLength(0);
          expect(await observer.prompts("coordinator", RESULT_REMINDER)).toHaveLength(0);
          await assertScriptedTurns(fixture, ["coordinator", "reviewer"], task);
        });
      } finally {
        observer.dispose();
        await page.goto("about:blank");
      }
    },
  );
});
