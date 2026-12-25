import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  commits,
  countPromptOccurrences,
  editsFiles,
  readAgentPrompts,
  readAgentSession,
  readAgentSessionHistory,
  readAgentTurns,
  responds,
  script,
  submitsPlan,
  submitsResult,
  accepts,
  callsTool,
  fillsTaskDetails,
  finishesAssignment,
  runsCommands,
} from "./helpers/agent-script";
import {
  expectRemovedPaths,
  sendBehavioralChat,
  settleAgentDataRemovals,
  settleTaskEffects,
  waitForDormancyPark,
  waitForMemoryReviewCompletion,
  runDormancyPass,
} from "./helpers/behavioral-dormancy";
import {
  MEMORY_REVIEW,
  PLAN_APPROVED,
  memoryReviewReply,
  CHILD_CLOSED,
  childClosedReply,
} from "./helpers/behavioral-programs";
import { acceptAndMergeResult, behavioralReview, approvePlan } from "./helpers/behavioral-review";
import {
  assertScriptedTurns,
  observeAgentCommit,
  waitForAcceptedResult,
} from "./helpers/behavioral-result-evidence";
import {
  behavioralScenario,
  withBehavioralRuntime,
  type BehavioralTask,
} from "./helpers/behavioral-runtime";
import { behavioralState, worktreeHead } from "./helpers/behavioral-state";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  configureGoal,
  goalMergeCommand,
  goalScenario,
  expectMergeParents,
} from "./helpers/behavioral-goal";
import { caseMemory, SHARED_MEMORY, withCaseMemory } from "./helpers/behavioral-memory";
import { releaseObservedCommit, required } from "./helpers/behavioral-result-cases";

// Covers DORM-03.

const REMINDER = "You have gone idle without submitting a Result.";
const REVIEW = "Session ending. Review memories relevant to this task";

test("DORM-03 Follow-up survives a rest", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        const task = scenario.tasks[0];
        if (!task) throw new Error("Default task missing");
        task.requirePlanApproval = false;
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const firstCommit = fixture.gate("dorm-03-first-commit");
      const followupCommit = fixture.gate("dorm-03-followup-commit");
      const replan = fixture.gate("dorm-03-replan");
      const wake = fixture.gate("dorm-03-wake");
      const reopenMarker = "DORM-03-reopen-user-message";
      const wakeMarker = "DORM-03-wake-user-message";
      const prompts = () => readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator"));
      const count = async (marker: string) => countPromptOccurrences(await prompts(), marker);
      const coordinator = async () =>
        required(
          (await state.agents()).agents.find((agent) => agent.wireName === "coordinator"),
          "Coordinator",
        );
      const settleCheckout = async (worktreePath: string) => {
        await settleAgentDataRemovals(fixture);
        await expectRemovedPaths([worktreePath]);
        await expect
          .poll(async () => (await state.agents()).agents.every((agent) => agent.pid === null))
          .toBe(true);
      };
      const completed = async (marker: string) => {
        await expect
          .poll(
            async () =>
              (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).some(
                (turn) => turn.input.includes(marker) && turn.error === null,
              ),
            { timeout: 40_000 },
          )
          .toBe(true);
        await expect
          .poll(
            async () =>
              (await state.agents()).agents.find((agent) => agent.wireName === "coordinator"),
            { timeout: 40_000 },
          )
          .toMatchObject({ state: "idle", dreamingRequestedAt: null });
      };
      await fixture.program(
        "coordinator",
        script()
          .turn(submitsPlan("# Follow-up\n\nCommit the change and submit a Result."))
          .on(
            PLAN_APPROVED,
            editsFiles({ "src/followup.ts": "export const revision = 1;\n" }),
            commits("test: initial follow-up result", ["src/followup.ts"]),
            awaitsRelease(firstCommit, { timeoutMs: 120_000 }),
            submitsResult({ command_id: "dorm-03-first-result", summary: "Initial change ready." }),
          )
          .on(
            /^Return this follow-up to planning/,
            awaitsRelease(replan, { timeoutMs: 120_000 }),
            submitsPlan(
              "# Follow-up Plan\n\nPreserve the second commit and await review.",
              undefined,
              { currentPlan: null },
            ),
          )
          .on(PLAN_APPROVED, responds("Follow-up Plan released."))
          .onEach(MEMORY_REVIEW, memoryReviewReply())
          .on(
            new RegExp(reopenMarker),
            editsFiles({ "src/followup.ts": "export const revision = 2;\n" }),
            commits("test: follow-up change", ["src/followup.ts"]),
            awaitsRelease(followupCommit, { busy: true, timeoutMs: 120_000 }),
            responds("The follow-up commit is ready; I am waiting."),
          )
          .on(
            new RegExp(REMINDER.replaceAll(".", "\\.")),
            responds("Waiting for the next message."),
          )
          .on(
            new RegExp(wakeMarker),
            awaitsRelease(wake, { busy: true, timeoutMs: 120_000 }),
            submitsResult({
              command_id: "dorm-03-second-result",
              summary: "Follow-up change ready.",
            }),
          )
          .build(),
      );
      await fixture.boot();
      await fixture.go();
      await fixture.waitForGate(firstCommit);
      await observeAgentCommit(fixture);
      const initialBranch = fixture.branch("coordinator");
      const initialSession = (await readAgentSession(fixture.fakeAgentDir, initialBranch)).id;
      await fixture.release(firstCommit);
      await state.waitForAttempts(1);
      await waitForMemoryReviewCompletion(fixture);
      expect(await count(REVIEW)).toBe(1);
      await settleTaskEffects(fixture, ["result_publish"]);
      const initialWorktree = (await coordinator()).worktreePath;
      await acceptAndMergeResult(page);
      await waitForAcceptedResult(fixture);
      await settleCheckout(initialWorktree);

      let promptsAtPark = 0;
      await test.step("DORM-03-Reopen", async () => {
        await sendBehavioralChat(fixture, reopenMarker);
        await fixture.waitForGate(followupCommit);
        await state.waitForPhase("execute");
        expect((await state.task())?.task).toMatchObject({ cycle: 2, followup: true });
        await expect(page.getByRole("img", { name: /Follow-up/ }).first()).toBeVisible();
        expect(fixture.branch("coordinator")).toBe(`${initialBranch}-followup-1`);
        const reopened = await coordinator();
        expect(reopened.branchName).toBe(`${initialBranch}-followup-1`);
        expect(await worktreeHead(reopened.worktreePath)).toMatch(/^[a-f0-9]{40}$/);
        expect((await readAgentSession(fixture.fakeAgentDir, initialBranch)).id).toBe(
          initialSession,
        );
        const history = await readAgentSessionHistory(fixture.fakeAgentDir, initialBranch);
        expect(history.createdIds).toEqual([initialSession]);
        expect(history.processes).toHaveLength(2);
        expect(history.processes[1]).toMatchObject({ postCount: 0, resumedIds: [initialSession] });
        expect(await count(reopenMarker)).toBe(1);
        expect(await count("## Follow-up")).toBe(1);
      });
      await test.step("DORM-03-Result-Reminder", async () => {
        await observeAgentCommit(fixture);
        await fixture.release(followupCommit);
        await completed(REMINDER);
        expect(await count(REMINDER)).toBe(1);
        expect((await state.task())?.task).toMatchObject({ cycle: 2, phase: "execute" });
      });
      await test.step("DORM-03-Ignored-Reminder-Rests", async () => {
        await waitForDormancyPark(fixture);
        expect((await state.task())?.task).toMatchObject({ cycle: 2, assessMode: "dormant" });
        await settleTaskEffects(fixture, ["runtime_stop"]);
        await expect(page.getByRole("img", { name: /Dormant/ }).first()).toBeVisible();
        promptsAtPark = (await prompts()).length;
        expect(await count(REMINDER)).toBe(1);
        expect(await count(REVIEW)).toBe(1);
      });
      await test.step("DORM-03-Dormant-Archive-Choices", async () => {
        const archive = page.getByRole("button", { name: "Archive", exact: true });
        await expect(archive).toBeEnabled({ timeout: 20_000 });
        await archive.click();
        const dialog = page.getByRole("alertdialog");
        await expect(dialog.getByTestId("sidebar-archive-close")).toBeEnabled();
        await expect(dialog.getByTestId("sidebar-archive-cancel")).toBeEnabled();
        await dialog.getByRole("button", { name: "Nevermind", exact: true }).click();
        await expect(dialog).toHaveCount(0);
        expect((await state.task())?.taskState).toMatchObject({
          cycle: 2,
          phase: "assess",
          assessMode: "dormant",
        });
        expect(await prompts()).toHaveLength(promptsAtPark);
      });
      await test.step("DORM-03-Follow-Up-Replan", async () => {
        const before = (await state.agents()).agents.find((a) => a.wireName === "coordinator");
        await behavioralReview(fixture).requestReplanning(
          "Preserve the follow-up commit and plan the remaining review.",
        );
        await fixture.waitForGate(replan);
        expect((await state.task())?.taskState).toMatchObject({ cycle: 2, phase: "plan" });
        await fixture.release(replan);
        await state.waitForPhase("execute");
        // The server phase can advance before the provider writes its completed turn.
        await completed("Return this follow-up to planning");
        const after = (await state.agents()).agents.find((a) => a.wireName === "coordinator");
        expect(after?.branchName).toBe(before?.branchName);
        expect(after?.sessionId).toBe(before?.sessionId);
        const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"));
        expect(
          turns
            .find((t) => t.input.startsWith("Return this follow-up to planning"))
            ?.toolCalls.find((c) => c.name === "submit_plan")?.arguments,
        ).toMatchObject({ current_plan: null });
        await waitForDormancyPark(fixture);
        await settleTaskEffects(fixture, ["runtime_stop"]);
      });
      await test.step("DORM-03-Wake-Keeps-Follow-Up", async () => {
        await sendBehavioralChat(fixture, wakeMarker);
        await fixture.waitForGate(wake);
        expect((await state.task())?.task).toMatchObject({
          cycle: 2,
          phase: "execute",
          followup: true,
        });
        await expect(page.getByRole("img", { name: /Follow-up/ }).first()).toBeVisible();
        expect(await count(wakeMarker)).toBe(1);
      });
      await test.step("DORM-03-Second-Accept", async () => {
        await fixture.release(wake);
        await state.waitForAttempts(1);
        await completed(wakeMarker);
        await settleTaskEffects(fixture, ["result_publish"]);
        const followupWorktree = (await coordinator()).worktreePath;
        await acceptAndMergeResult(page);
        await waitForAcceptedResult(fixture);
        expect((await state.task())?.task.cycle).toBe(2);
        await settleCheckout(followupWorktree);
        expect(await count(REVIEW)).toBe(1);
        expect(await count(REMINDER)).toBe(1);
        await assertScriptedTurns(fixture, ["coordinator"]);
      });
    },
  );
});

test.describe("DORM-08", () => {
  // Covers DORM-08.

  test("DORM-08: The goalie never enters a memory-review dream", async ({ page }, info) => {
    test.setTimeout(480_000);
    await withBehavioralRuntime(
      page,
      info,
      {
        fakeGitLab: true,
        bindAgentPrograms: true,
        scenario: (unique, provider) => withCaseMemory(goalScenario(unique, provider)),
      },
      async (fixture) => {
        const state = behavioralState(fixture);
        const { client, projectId } = fixture.seeded;
        const memory = await caseMemory(fixture);
        const create = fixture.gate("dorm-08-create");
        const created = fixture.gate("dorm-08-created");
        const working = fixture.gate("dorm-08-working");
        const commit = fixture.gate("dorm-08-commit");
        const merge = fixture.gate("dorm-08-merge");
        const goalCommit = fixture.gate("dorm-08-goal-commit");
        const stopWorker = fixture.gate("dorm-08-stop-worker");
        const mergeFile = join(fixture.fakeAgentDir, "merge-k.sh");
        const agent = async (wire = "coordinator") =>
          required(
            (await state.agents()).agents.find((row) => row.wireName === wire),
            wire,
          );
        const reviewTurns = async (wire = "coordinator") =>
          (await readAgentTurns(fixture.fakeAgentDir, fixture.branch(wire))).filter(
            (turn) => turn.input.startsWith("Session ending.") || MEMORY_REVIEW.test(turn.input),
          );
        const noGoalReview = async () => {
          expect(await reviewTurns()).toHaveLength(0);
        };
        await fixture.program(
          "coordinator",
          script()
            .turn(
              fillsTaskDetails({
                title: "Finish K without goalie dreaming",
                content: "Coordinate K and a short Dev assignment.",
              }),
              submitsPlan("# Goal Plan\nFinish K and check its supporting work."),
              responds("Goal Plan ready."),
            )
            .on(
              PLAN_APPROVED,
              awaitsRelease(create, { busy: true, timeoutMs: 120_000 }),
              callsTool(
                "create_child",
                {
                  user_managed: false,
                  title: "K",
                  assignment: "Implement K.",
                  workflow: "Standard",
                  require_plan_approval: false,
                },
                { saveAs: "child" },
              ),
              awaitsRelease(created, { busy: true, timeoutMs: 120_000 }),
              responds("K created."),
            )
            .on(
              "dorm-08-add-worker",
              callsTool("add_worker", {
                agent_id: "dev",
                n: 1,
                assignments: ["dorm-08-worker-check"],
              }),
              responds("Worker assigned."),
            )
            .on(
              /\[assignment #\d+ finished\] by dev_2\b/,
              awaitsRelease(stopWorker, { busy: true, timeoutMs: 120_000 }),
              callsTool("stop_agent", { agent_id: "dev_2" }, { saveAs: "gracefulStop" }),
              responds("Worker stopping."),
            )
            .on(
              /A goal child settled into review/,
              awaitsRelease(merge, { busy: true, timeoutMs: 120_000 }),
              runsCommands(`sh '${mergeFile}'`),
              awaitsRelease(goalCommit, { busy: true, timeoutMs: 120_000 }),
              accepts({ refPattern: "unc://[^\\s]+/result/\\d+-\\d+" }),
              callsTool("set_task_progress", { pct: 100, note: "K is merged and accepted." }),
              submitsResult({ command_id: "dorm-08-goal-result", summary: "Completed K." }),
              responds("Goal reached."),
            )
            .onEach(CHILD_CLOSED, childClosedReply())
            .build(),
        );
        await fixture.program(
          "dev_2",
          script()
            .on(
              "dorm-08-worker-check",
              finishesAssignment({ outcome: "K's supporting check is done." }),
              responds("Done."),
            )
            .on(/^Session ending\./, memoryReviewReply())
            .build(),
        );
        let child: BehavioralTask;
        let childHead = "";
        let goalBefore = "";
        let goalWorktree = "";
        try {
          await test.step("DORM-08-Idle-Goalie-No-Review", async () => {
            await fixture.boot();
            await fixture.go();
            await state.waitForPlan();
            await approvePlan(page);
            await fixture.waitForGate(create);
            await configureGoal(fixture, { childEffort: "off" });
            fixture.holdRoutedSpawns();
            await fixture.release(create);
            await fixture.waitForGate(created);
            child = required(
              (
                await client.task.list.query({
                  projectId,
                  relatedTaskId: fixture.task.id,
                })
              ).find((row) => row.title === "K"),
              "K",
            );
            await fixture.program(
              "coordinator",
              script()
                .turn(submitsPlan("# K Plan\nImplement K."), responds("K Plan submitted."))
                .on(
                  PLAN_APPROVED,
                  awaitsRelease(working, { busy: true, timeoutMs: 120_000 }),
                  editsFiles({ "src/k.ts": "export const k = true;\n" }),
                  commits("test: implement K", ["src/k.ts"]),
                  awaitsRelease(commit, { busy: true, timeoutMs: 120_000 }),
                  submitsResult({ command_id: "dorm-08-k-result", summary: "Implemented K." }),
                  responds("K submitted."),
                )
                .on(/^Session ending\./, memoryReviewReply())
                .build(),
              child,
            );
            await fixture.release(created);
            fixture.releaseRoutedSpawns();
            await fixture.waitForGate(working);
            await expect.poll(async () => (await agent()).state).toBe("idle");
            const dormancy = await runDormancyPass(fixture);
            expect(dormancy.phase).not.toBe("parked");
            await client.e2e.runIdleRestPass.mutate({
              projectId,
              agentId: (await agent()).id,
              idleNow: new Date(Date.now() + 3_600_000).toISOString(),
            });
            expect(await state.phase()).toBe("execute");
            expect((await client.memory.get.query({ projectId, id: memory.id }))?.content).toBe(
              SHARED_MEMORY,
            );
            await noGoalReview();
          });
          await test.step("DORM-08-Worker-Review-Unchanged", async () => {
            await sendBehavioralChat(fixture, "dorm-08-add-worker");
            await fixture.waitForGate(stopWorker);
            await expect.poll(async () => (await agent("dev_2")).state).toBe("idle");
            await expect
              .poll(
                async () =>
                  (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("dev_2"))).length,
              )
              .toBeGreaterThan(0);
            await fixture.release(stopWorker);
            await expect
              .poll(
                async () =>
                  (
                    await readAgentSession<{ gracefulStop?: { ok: boolean; retired: boolean } }>(
                      fixture.fakeAgentDir,
                      fixture.branch("coordinator"),
                    )
                  ).bag.gracefulStop,
                { timeout: 40_000 },
              )
              .toEqual({ ok: true, retired: false });
            await expect
              .poll(
                async () =>
                  (await state.agents()).agents.find((row) => row.wireName === "dev_2")?.pid,
                { timeout: 40_000 },
              )
              .toBeNull();
            const bag = (
              await readAgentSession<{ gracefulStop: { ok: boolean; retired: boolean } }>(
                fixture.fakeAgentDir,
                fixture.branch("coordinator"),
              )
            ).bag;
            expect(bag.gracefulStop).toEqual({ ok: true, retired: false });
            expect(await reviewTurns("dev_2")).toHaveLength(1);
            await noGoalReview();
            expect(await behavioralState({ ...fixture, task: child }).phase()).toBe("execute");
            await assertScriptedTurns(fixture, ["dev_2"]);
          });
          await test.step("DORM-08-Reached-Goalie-No-Review", async () => {
            const childFixture = { ...fixture, task: child };
            await fixture.release(working);
            const committed = await releaseObservedCommit(childFixture, commit);
            childHead = committed.sha;
            await fixture.waitForGate(merge);
            goalWorktree = (await agent()).worktreePath;
            goalBefore = await worktreeHead(goalWorktree);
            await writeFile(mergeFile, goalMergeCommand(childHead));
            await fixture.release(merge);
            const goalMerged = await releaseObservedCommit(fixture, goalCommit);
            await expectMergeParents(goalWorktree, goalMerged.sha, [goalBefore, childHead]);
            // set_task_progress(100) moves the goal to assess before the goalie's
            // submit_result lands, so the phase alone does not prove the Result.
            await state.waitForPhase("assess");
            const branch = fixture.branch("coordinator");
            await expect
              .poll(async () => (await state.results()).currentResult?.attempts.at(-1), {
                timeout: 40_000,
              })
              .toMatchObject({
                state: "submitted",
                publication: {
                  state: "designated",
                  designation: {
                    headBranch: branch,
                    submittedHeadSha: goalMerged.sha,
                    pullRequestNumber: expect.any(Number),
                  },
                },
              });
            // With a goal owner, designation requires its pinned push at this exact head.
            const owners = await client.e2e.dispatchTaskEffects.mutate({
              ...state.owner,
              kinds: ["goal_reached_publish"],
              observe: true,
            });
            expect(owners).toMatchObject([{ state: "succeeded" }]);
            expect(required(fixture.provider, "Fake GitLab").branchHead(branch)).toBe(
              goalMerged.sha,
            );
            await runDormancyPass(fixture);
            await noGoalReview();
          });
          await test.step("DORM-08-Closure-No-Review", async () => {
            await acceptAndMergeResult(page);
            await state.waitForPhase("closed");
            await settleAgentDataRemovals(fixture);
            await expectRemovedPaths([goalWorktree]);
            await expect.poll(async () => (await agent()).pid).toBeNull();
            await noGoalReview();
            expect(await reviewTurns("dev_2")).toHaveLength(1);
            await assertScriptedTurns(fixture, ["coordinator", "dev_2"]);
            await assertScriptedTurns(fixture, ["coordinator"], child);
          });
        } finally {
          await page.goto("about:blank");
        }
      },
    );
  });
});
