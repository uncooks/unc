// Covers DORM-01.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  commits,
  countPromptOccurrences,
  editsFiles,
  readAgentAudit,
  readAgentPrompts,
  readAgentTurns,
  readsMemories,
  responds,
  script,
  submitsPlan,
  submitsResult,
  updatesMemories,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  cleanValidationPass,
  MEMORY_REVIEW,
  PLAN_APPROVED,
  SETTLEMENT,
  WORK_IN_PROGRESS_NUDGE,
} from "./helpers/behavioral-programs";
import { acceptAndMergeResult } from "./helpers/behavioral-review";
import { releaseObservedCommit, required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, waitForAcceptedResult } from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const OLD_MEMORY = "The tray thermostat begins with a narrow hysteresis window.";
const NEW_MEMORY = "The tray thermostat uses a verified wider hysteresis window.";
const RATIONALE = "Record the verified thermostat behavior after delivery.";
const REVIEW_PROMPT = "Session ending. Review memories relevant to this task:";
const PATH = "src/tray/thermostat.ts";

test("DORM-01 Delivered task goes quiet", async ({ page }, info) => {
  test.setTimeout(300_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        required(scenario.tasks[0], "Task").requirePlanApproval = false;
        scenario.memoryKinds = [{ name: "tray-note", description: "Serving tray facts" }];
        scenario.memories = [
          { kind: "tray-note", description: "Tray thermostat hysteresis", content: OLD_MEMORY },
        ];
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const begin = fixture.gate("dorm-01-validation-enabled");
      const commit = fixture.gate("dorm-01-commit-observed");
      const review = fixture.gate("dorm-01-reviewer-held");
      const memory = required(
        await fixture.seeded.client.memory.get.query({
          projectId: fixture.seeded.projectId,
          id: required(fixture.seeded.memoryIds[0], "Seeded memory id"),
        }),
        "Seeded memory",
      );
      await fixture.program(
        "coordinator",
        script()
          .turn(submitsPlan("# Plan\n\nWiden and verify the tray thermostat window."))
          .on(
            PLAN_APPROVED,
            awaitsRelease(begin, { busy: true, timeoutMs: 120_000 }),
            editsFiles({ [PATH]: "export const hysteresisWindow = 8;\n" }),
            commits("fix: widen thermostat window", [PATH]),
            awaitsRelease(commit, { timeoutMs: 120_000 }),
            submitsResult({ command_id: "dorm-01-result", summary: "Verified wider window." }),
          )
          .onEach(SETTLEMENT, responds("The clean Result validation is settled."))
          .onEach(WORK_IN_PROGRESS_NUDGE, responds("The Result is submitted for review."))
          .on(
            MEMORY_REVIEW,
            readsMemories({ queries: ["tray thermostat hysteresis"], ids: [memory.seq] }),
            updatesMemories({
              ref: `memory://${memory.seq}`,
              content: NEW_MEMORY,
              rationale: RATIONALE,
            }),
            readsMemories({ queries: [], ids: [memory.seq] }),
            responds("Coordinator memory review complete."),
          )
          .build(),
      );
      await fixture.program(
        "reviewer",
        script()
          .turn(
            awaitsRelease(review, { busy: true, timeoutMs: 120_000 }),
            ...cleanValidationPass("The wider thermostat window is verified."),
          )
          .build(),
      );
      try {
        await fixture.boot();
        await fixture.go();
        await fixture.waitForGate(begin);
        await state.waitForPhase("execute");
        await fixture.seeded.client.task.setValidationEffort.mutate({
          ...state.owner,
          effort: "light",
        });
        await fixture.release(begin);
        await releaseObservedCommit(fixture, commit);
        await state.waitForAttempts(1);
        await test.step("DORM-01-Review-Before-Round", async () => {
          // Solo workflow: the review dream runs before the Result round opens.
          await observer.waitForTurn("coordinator", MEMORY_REVIEW);
          await fixture.waitForGate(review);
          expect(
            countPromptOccurrences(
              await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator")),
              REVIEW_PROMPT,
            ),
          ).toBe(1);
          expect(
            (await state.agents()).agents.find((agent) => agent.wireName === "coordinator"),
          ).toMatchObject({ dreamingRequestedAt: null });
          expect((await state.validations()).validations).toEqual([
            expect.objectContaining({ kind: "result", status: "running", roundStatus: "running" }),
          ]);
          await observer.waitForPrompt(
            "reviewer",
            new RegExp(
              `Review memory changes since the last review:[\\s\\S]*\\[staged\\] updated \\([^)]*content\\): ${RATIONALE}`,
            ),
          );
        });
        await test.step("DORM-01-Attributed-Changelog", async () => {
          const gets = (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator")))
            .flatMap((turn) => turn.toolCalls)
            .filter((call) => call.name === "get_memory");
          expect(JSON.stringify(gets.at(-1)?.result)).toContain(NEW_MEMORY);
          await expect(
            fixture.seeded.client.memory.get.query({
              projectId: fixture.seeded.projectId,
              id: memory.id,
            }),
          ).resolves.toMatchObject({ content: OLD_MEMORY });
          const staged = await fixture.seeded.client.memory.taskChanges.query({ ...state.owner });
          expect(staged.changes).toContainEqual(
            expect.objectContaining({ seq: memory.seq, content: NEW_MEMORY, status: "pending" }),
          );
          await expect(
            page.locator('[data-testid^="sidebar-memory-"][data-memory-status="pending"]'),
          ).toBeVisible();
          const attempt = (await state.results()).currentResult?.attempts.at(-1);
          expect(attempt?.state).toBe("submitted");
          expect(attempt?.items.map((item) => item.type)).not.toContain("memory");
          const changes = await fixture.seeded.client.memory.changelog.query({
            projectId: fixture.seeded.projectId,
            memoryId: memory.id,
            limit: 20,
          });
          const updates = changes.filter((change) => change.action === "memory-updated");
          expect(updates).toEqual([
            expect.objectContaining({
              memoryId: memory.id,
              status: "pending",
              taskId: fixture.task.id,
              action: "memory-updated",
              rationale: RATIONALE,
              diff: expect.objectContaining({
                type: "memory",
                content: { old: OLD_MEMORY, new: NEW_MEMORY },
              }),
            }),
          ]);
        });
        await test.step("DORM-01-Edits-In-Round", async () => {
          // The round already reviewed the dream's edit: no re-verification follows.
          await fixture.release(review);
          await state.waitForValidation({
            kind: "result",
            status: "completed",
            roundStatus: "settled",
          });
          await observer.waitForTurn("reviewer", /./);
          await expect
            .poll(async () => (await observer.prompts("coordinator", SETTLEMENT)).length)
            .toBe(1);
          await expect
            .poll(
              async () =>
                (await state.agents()).agents.find((agent) => agent.wireName === "coordinator")
                  ?.state,
              { timeout: 40_000 },
            )
            .toBe("idle");
          await page.waitForTimeout(1_500);
          const passes = (await state.validations()).validations.filter(
            (pass) => pass.kind === "result",
          );
          expect(passes).toEqual([expect.objectContaining({ purpose: "fresh" })]);
          expect(
            countPromptOccurrences(
              await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator")),
              REVIEW_PROMPT,
            ),
          ).toBe(1);
        });
        await test.step("DORM-01-Quiet-Awaiting-Review", async () => {
          const effects = await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["result_publish"],
          });
          expect(effects).toHaveLength(1);
          expect(effects[0]).toMatchObject({ state: "succeeded" });
          await expect
            .poll(async () => (await state.results()).currentResult?.attempts[0]?.publication.state)
            .toBe("designated");
          await expect(page.getByTestId("sidebar-result-open")).toBeVisible();
          const prompts = await readAgentPrompts(fixture.fakeAgentDir);
          await page.waitForTimeout(1_500);
          expect(await readAgentPrompts(fixture.fakeAgentDir)).toEqual(prompts);
        });
        const beforeClosure = await readAgentPrompts(fixture.fakeAgentDir);
        await test.step("DORM-01-Memory-Applied-On-Accept", async () => {
          await acceptAndMergeResult(page);
          await waitForAcceptedResult(fixture);
          await expect(
            fixture.seeded.client.memory.get.query({
              projectId: fixture.seeded.projectId,
              id: memory.id,
            }),
          ).resolves.toMatchObject({ content: NEW_MEMORY });
          expect(
            (await fixture.seeded.client.memory.taskChanges.query(state.owner)).changes,
          ).toContainEqual(expect.objectContaining({ seq: memory.seq, status: "applied" }));
          expect(
            (
              await fixture.seeded.client.memory.changelog.query({
                projectId: fixture.seeded.projectId,
                memoryId: memory.id,
                limit: 20,
              })
            ).filter((change) => change.action === "memory-updated"),
          ).toEqual([
            expect.objectContaining({
              status: "applied",
              taskId: fixture.task.id,
              rationale: RATIONALE,
            }),
          ]);
        });
        await test.step("DORM-01-Quiet-After-Closure", async () => {
          await expect
            .poll(
              async () => {
                const effects = await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
                  ...state.owner,
                  kinds: ["runtime_stop", "worktree_cleanup"],
                });
                return (
                  effects.some((effect) => effect.kind === "worktree_cleanup") &&
                  effects.every((effect) => effect.state === "succeeded")
                );
              },
              { timeout: 40_000 },
            )
            .toBe(true);
          await expect
            .poll(async () => (await state.agents()).agents.every((agent) => agent.pid === null), {
              timeout: 40_000,
            })
            .toBe(true);
          for (const handle of ["coordinator", "reviewer"]) {
            const starts = (
              await readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle))
            ).filter((row) => row.path === "/process/start");
            for (const { pid } of starts) {
              await expect
                .poll(() => {
                  try {
                    process.kill(pid, 0);
                    return true;
                  } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
                    throw error;
                  }
                })
                .toBe(false);
            }
          }
          expect(await readAgentPrompts(fixture.fakeAgentDir)).toEqual(beforeClosure);
        });
        await test.step("DORM-01-Validator-No-Review", async () => {
          expect(
            countPromptOccurrences(
              await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("reviewer")),
              "Session ending.",
            ),
          ).toBe(0);
          await assertScriptedTurns(fixture, ["coordinator", "reviewer"]);
        });
      } finally {
        observer.dispose();
      }
    },
  );
});
