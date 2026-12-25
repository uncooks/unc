import {
  withCaseMemory,
  caseMemory,
  memoryChanges,
  memoryClient,
  SHARED_MEMORY,
  STAGED_MEMORY,
} from "./helpers/behavioral-memory";
// Covers GOAL-06.
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import {
  accepts,
  awaitsRelease,
  callsTool,
  commits,
  editsFiles,
  fillsTaskDetails,
  readAgentSession,
  responds,
  runsCommands,
  script,
  submitsPlan,
  submitsResult,
  updatesMemories,
} from "./helpers/agent-script";
import {
  expectRemovedPaths,
  sendBehavioralChat,
  settleAgentDataRemovals,
  settleTaskEffects,
} from "./helpers/behavioral-dormancy";
import {
  configureGoal,
  expectMergeParents,
  GOAL_CHILD_ACCEPTANCE_CONFIRMED,
  GOAL_IDLE_NUDGE,
  goalMergeCommand,
  goalScenario,
} from "./helpers/behavioral-goal";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { required } from "./helpers/behavioral-result-cases";
import {
  assertScriptedTurns,
  observeAgentCommit,
  waitForAcceptedResult,
} from "./helpers/behavioral-result-evidence";
import {
  acceptAndMergeResult,
  approvePlan,
  behavioralReview,
  waitForSyncedResultTranscript,
} from "./helpers/behavioral-review";
import { withBehavioralRuntime, type BehavioralTask } from "./helpers/behavioral-runtime";
import { behavioralState, worktreeHead } from "./helpers/behavioral-state";
import { createGitLabWebhooks } from "./helpers/gitlab-webhooks";

const exec = promisify(execFile);
const FILE = "src/tray/thermostat.ts";
const INITIAL = "export const targetCelsius = 70;\n";
const DRIFT = "export const targetCelsius = 64;\n";
const REPAIRED = "export const targetCelsius = 70;\nexport const minimumCelsius = 64;\n";
const F_RESULT =
  /A goal child settled into review[\s\S]*child: unc:\/\/\S+\/task\/\d+ \(Raise target F\)/;
const M_RESULT =
  /A goal child settled into review[\s\S]*child: unc:\/\/\S+\/task\/\d+ \(Integrate main M\)/;
const RESULT_REF = "unc://[^\\s]+/result/\\d+-\\d+";
const CONFLICT = /MR !1 can't be merged into `main`/;
const FIRST = "GOAL-06-publish-first";
const SECOND = "GOAL-06-publish-repaired";
const REOPEN = "GOAL-06-reopen-with-child-N";
const NEXT_ASSIGNMENT = "Check the serving target after publication and report the next change.";

test("GOAL-06: Goal publication, main drift and a follow-up", async ({ page }, info) => {
  test.setTimeout(600_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => withCaseMemory(goalScenario(unique, provider)),
    },
    async (fixture) => {
      const memory = await caseMemory(fixture);
      const provider = required(fixture.provider, "GitLab");
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const hooks = createGitLabWebhooks({
        provider,
        baseURL: required(info.project.use.baseURL, "Playwright URL"),
      });
      const createF = fixture.gate("goal-06-create-f");
      const createdF = fixture.gate("goal-06-created-f");
      const mergeF = fixture.gate("goal-06-merge-f");
      const mergedF = fixture.gate("goal-06-merged-f");
      const createM = fixture.gate("goal-06-create-m");
      const createdM = fixture.gate("goal-06-created-m");
      const mergeM = fixture.gate("goal-06-merge-m");
      const mergedM = fixture.gate("goal-06-merged-m");
      const reopen = fixture.gate("goal-06-reopen");
      const createdN = fixture.gate("goal-06-created-n");
      const startedN = fixture.gate("goal-06-started-n");
      const bag = async () =>
        (
          await readAgentSession<Record<string, { id: string }>>(
            fixture.fakeAgentDir,
            fixture.branch("coordinator"),
          )
        ).bag;
      const createChild = (title: string, assignment: string, saveAs: string) =>
        callsTool(
          "create_child",
          {
            user_managed: false,
            title,
            assignment,
            workflow: "Standard",
            require_plan_approval: false,
          },
          { saveAs },
        );
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              fillsTaskDetails({
                title: "Publish the serving target",
                content: "Raise the target through children, integrate main, and publish the goal.",
              }),
              submitsPlan(
                "# Goal Plan\n\nRaise the target, publish, and integrate any main drift.",
              ),
              responds("Goal Plan ready."),
            )
            .on(
              PLAN_APPROVED,
              awaitsRelease(createF, { timeoutMs: 120_000 }),
              createChild("Raise target F", "Raise the serving target to 70.", "childF"),
              awaitsRelease(createdF, { timeoutMs: 120_000 }),
              responds("Child F is started."),
            )
            .on(
              F_RESULT,
              awaitsRelease(mergeF, { timeoutMs: 120_000 }),
              runsCommands('bash "$UNC_AGENT_DIR/scratch/goal-06-merge-f.sh"'),
              accepts({ refPattern: RESULT_REF }),
              awaitsRelease(mergedF, { timeoutMs: 120_000 }),
              responds("F is merged. Waiting for acceptance confirmation."),
            )
            .on(
              new RegExp(FIRST),
              callsTool("set_task_progress", { pct: 100, note: "Serving target is ready." }),
              submitsResult({ command_id: "goal-06-first", summary: "Serving target raised." }),
              responds("Goal Result published."),
            )
            .on(
              CONFLICT,
              awaitsRelease(createM, { timeoutMs: 120_000 }),
              createChild(
                "Integrate main M",
                "Merge origin/main, resolve the target conflict, and preserve the minimum of 64.",
                "childM",
              ),
              awaitsRelease(createdM, { timeoutMs: 120_000 }),
              responds("Integration child M is started."),
            )
            .on(
              M_RESULT,
              awaitsRelease(mergeM, { timeoutMs: 120_000 }),
              runsCommands('bash "$UNC_AGENT_DIR/scratch/goal-06-merge-m.sh"'),
              accepts({ refPattern: RESULT_REF }),
              awaitsRelease(mergedM, { timeoutMs: 120_000 }),
              responds("M is merged and accepted, with F preserved."),
            )
            .on(
              new RegExp(SECOND),
              callsTool("set_task_progress", { pct: 100, note: "Main is integrated." }),
              submitsResult({ command_id: "goal-06-repaired", summary: "Main conflict resolved." }),
              responds("Updated goal Result published."),
            )
            .on(
              new RegExp(REOPEN),
              awaitsRelease(reopen, { timeoutMs: 120_000 }),
              createChild("Follow-up N", NEXT_ASSIGNMENT, "childN"),
              awaitsRelease(createdN, { timeoutMs: 120_000 }),
              responds("Follow-up child N is started."),
            )
            .on(
              /^Return this follow-up to planning/,
              submitsPlan(
                "# Follow-up Goal Plan\n\nKeep N running from the reopened goal branch.",
                undefined,
                { currentPlan: null },
              ),
            )
            .on(PLAN_APPROVED, responds("Follow-up goal Plan released."))
            .on(GOAL_CHILD_ACCEPTANCE_CONFIRMED, responds("Child acceptance confirmed."))
            .onEach(GOAL_IDLE_NUDGE, responds("Waiting for the next goal instruction.")),
        ).build(),
      );
      const findChild = async (title: string) =>
        required(
          (
            await fixture.seeded.client.task.list.query({
              projectId: fixture.seeded.projectId,
              relatedTaskId: fixture.task.id,
            })
          ).find((row) => row.title === title),
          title,
        );
      const goalie = async () =>
        required(
          (await state.agents()).agents.find((row) => row.wireName === "coordinator"),
          "Goalie",
        );
      const stageMerge = async (child: BehavioralTask, label: "f" | "m") => {
        const attempt = required(
          (await behavioralState({ ...fixture, task: child }).results()).currentResult?.attempts[0],
          "Child Result attempt",
        );
        const frozen = required(
          attempt.items.find((item) => item.type === "goal_child_snapshot")?.snapshot?.headSha,
          "Frozen child head",
        );
        const agent = await goalie();
        const scratch = join(fixture.reposDir, "agents", String(agent.id), "scratch");
        await mkdir(scratch, { recursive: true });
        await writeFile(join(scratch, `goal-06-merge-${label}.sh`), goalMergeCommand(frozen));
        return { frozen, before: await worktreeHead(agent.worktreePath) };
      };
      const publish = async (head: string, attempt: number) => {
        await state.waitForAttempts(attempt);
        await settleTaskEffects(fixture, ["goal_reached_publish", "result_publish"]);
        await expect
          .poll(async () => (await state.results()).currentResult?.attempts.at(-1)?.publication, {
            timeout: 120_000,
          })
          .toMatchObject({
            state: "designated",
            designation: { submittedHeadSha: head, pullRequestNumber: 1 },
          });
        expect(provider.branchHead(fixture.branch("coordinator"))).toBe(head);
        expect(
          provider.requests.filter(
            (row) => row.method === "POST" && row.path.endsWith("/merge_requests"),
          ),
        ).toHaveLength(1);
        expect(provider.mergeRequestState(2)).toBeNull();
      };
      let childF: BehavioralTask | undefined;
      let childM: BehavioralTask | undefined;
      let fMerge = "";
      let repaired = "";
      try {
        await fixture.boot({
          afterConnect: async () => {
            await hooks.ensureRegistered(fixture.seeded.client, fixture.seeded.projectId);
          },
        });
        await fixture.go();
        await state.waitForPlan();
        await approvePlan(page);
        await fixture.waitForGate(createF);
        await configureGoal(fixture, { holdChildStarts: true, childEffort: "off" });
        await fixture.release(createF);
        await fixture.waitForGate(createdF);
        childF = await findChild("Raise target F");
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(submitsPlan("# Raise target\n\nSet the target to 70."))
              .on(
                PLAN_APPROVED,
                updatesMemories({
                  ref: `memory://${String(memory.seq)}`,
                  content: STAGED_MEMORY,
                  rationale: "Keep verified goal child guidance",
                }),
                editsFiles({ [FILE]: INITIAL }),
                commits("Raise target", [FILE]),
                submitsResult({ command_id: "goal-06-f", summary: "Target is 70." }),
              ),
          ).build(),
          childF,
        );
        await fixture.release(createdF);
        await configureGoal(fixture, { holdChildStarts: false });
        await fixture.waitForGate(mergeF);
        const f = await stageMerge(childF, "f");
        await fixture.release(mergeF);
        await fixture.waitForGate(mergedF);
        const beforeApplication = await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
          projectId: fixture.seeded.projectId,
          taskId: childF.id,
          kinds: ["result_document_apply"],
          observe: true,
        });
        await test.info().attach("memory-application-before-dispatch", {
          body: JSON.stringify(beforeApplication, null, 2),
          contentType: "application/json",
        });
        const application = await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
          projectId: fixture.seeded.projectId,
          taskId: childF.id,
          kinds: ["result_document_apply"],
        });
        expect(application).toEqual([expect.objectContaining({ state: "succeeded" })]);
        await waitForAcceptedResult(fixture, childF);
        fMerge = (await observeAgentCommit(fixture)).sha;
        await expectMergeParents((await goalie()).worktreePath, fMerge, [f.before, f.frozen]);
        await fixture.release(mergedF);

        await test.step("GOAL-06-Push-Before-Reached", async () => {
          await observer.waitForTurn("coordinator", F_RESULT);
          await expect.poll(async () => (await goalie()).state).toBe("idle");
          await expect
            .poll(() => provider.branchHead(fixture.branch("coordinator")), {
              timeout: 120_000,
            })
            .toBe(fMerge);
          expect(
            provider.requests.filter(
              (row) => row.method === "POST" && row.path.endsWith("/merge_requests"),
            ),
          ).toHaveLength(0);
        });
        await test.step("GOAL-06-Reached-Publishes", async () => {
          await sendBehavioralChat(fixture, FIRST);
          await publish(fMerge, 1);
          expect(provider.mergeRequest(1)).toMatchObject({
            source_branch: fixture.branch("coordinator"),
            target_branch: "main",
            sha: fMerge,
          });
        });
        await test.step("GOAL-06-Goal-Conflict-Notice", async () => {
          const before = required(provider.branchHead("main"), "Main head");
          const drifted = await provider.advanceMain({
            path: FILE,
            content: DRIFT,
            message: "Lower target on main",
          });
          provider.setMergeability(1, {
            mergeable: false,
            mergeStatus: "cannot_be_merged",
            detailedMergeStatus: "conflict",
          });
          const delivery = await hooks.deliver(hooks.pushHook({ before, after: drifted }));
          const notice = await observer.waitForPrompt("coordinator", CONFLICT);
          await fixture.waitForGate(createM);
          await state.waitForPhase("execute");
          expect((await state.results()).currentResult?.attempts[0]?.state).toBe(
            "changes_requested",
          );
          expect(notice.promptText).toContain(
            [
              "MR !1 can't be merged into `main`: there are conflicts.",
              "The latest `origin/main` has already been fetched into your worktree.",
              "If the goal is at 100%, call `set_task_progress` with a value below 100 to reopen it.",
              "Create a new goal child with `create_child` to merge `origin/main` into its branch, resolve conflicts and verify.",
              "Review the child's Result, merge the child into the goal branch, and accept it. Preserve the merge commits.",
              "Then call `set_task_progress(100)` and `submit_result` to publish the updated goal Result.",
            ].join("\n"),
          );
          expect(notice.promptText).not.toContain("git rebase");
          await hooks.replay(delivery);
          expect(await observer.prompts("coordinator", CONFLICT)).toHaveLength(1);
        });
        await test.step("GOAL-06-Integration-Child", async () => {
          await configureGoal(fixture, { holdChildStarts: true });
          await fixture.release(createM);
          await fixture.waitForGate(createdM);
          childM = await findChild("Integrate main M");
          await fixture.program(
            "coordinator",
            idleReplies(
              script()
                .turn(
                  submitsPlan("# Integrate main\n\nMerge main and retain both target settings."),
                )
                .on(
                  PLAN_APPROVED,
                  runsCommands(
                    "git fetch origin main",
                    'if git merge --no-commit origin/main; then echo "Expected overlapping conflict" >&2; exit 1; else test -f "$(git rev-parse --git-path MERGE_HEAD)"; fi',
                  ),
                  editsFiles({ [FILE]: REPAIRED }),
                  commits("Resolve main target conflict", [FILE]),
                  runsCommands("git diff --check HEAD^ HEAD"),
                  submitsResult({
                    command_id: "goal-06-m",
                    summary: "Main merged with minimum retained.",
                  }),
                ),
            ).build(),
            childM,
          );
          await fixture.release(createdM);
          await configureGoal(fixture, { holdChildStarts: false });
          await fixture.waitForGate(mergeM);
          const m = await stageMerge(childM, "m");
          await fixture.release(mergeM);
          await fixture.waitForGate(mergedM);
          await waitForAcceptedResult(fixture, childM);
          expect(await observer.prompts("coordinator", F_RESULT)).toHaveLength(1);
          repaired = (await observeAgentCommit(fixture)).sha;
          const worktree = (await goalie()).worktreePath;
          await expectMergeParents(worktree, repaired, [m.before, m.frozen]);
          await exec("git", ["-C", worktree, "merge-base", "--is-ancestor", fMerge, repaired]);
          expect(await readFile(join(worktree, FILE), "utf8")).toBe(REPAIRED);
          await fixture.release(mergedM);
        });
        await test.step("GOAL-06-Resubmit", async () => {
          await sendBehavioralChat(fixture, SECOND);
          await publish(repaired, 2);
          provider.setMergeability(1, {
            mergeable: true,
            mergeStatus: "can_be_merged",
            detailedMergeStatus: "mergeable",
          });
          await hooks.deliver(hooks.mergeRequestHook(1, "resolved"));
          await expect
            .poll(
              async () =>
                (await state.artifacts()).artifacts.find((row) => row.type === "pr")?.refData
                  .merge_conflict,
              { timeout: 120_000 },
            )
            .toBe("false");
          expect(provider.mergeRequest(1)).toMatchObject({
            sha: repaired,
            source_branch: fixture.branch("coordinator"),
            target_branch: "main",
          });
        });
        expect(
          await (await memoryClient(fixture)).callToolText("get_memory", { id: memory.seq }),
        ).toContain(STAGED_MEMORY);
        const beforeMemoryAccept = await fixture.seeded.client.memory.get.query({
          projectId: fixture.seeded.projectId,
          id: memory.id,
        });
        const closingGoalie = await goalie();
        await test.step("GOAL-06-Accept-Merge", async () => {
          await page.reload();
          await waitForSyncedResultTranscript(page);
          await page
            .getByTestId("result-card")
            .filter({ hasText: "Main conflict resolved." })
            .getByRole("button", { name: "Open Result review", exact: true })
            .click();
          await expect(page.getByTestId("result-panel")).toBeVisible();
          await expect(page.getByTestId("result-attempt-switcher")).toHaveText(/Attempt 2 of 2/);
          await acceptAndMergeResult(page);
          await waitForAcceptedResult(fixture);
          expect(provider.branchContainsCommit("main", repaired)).toBe(true);
          expect((await state.task())?.taskState).toMatchObject({
            phase: "closed",
            outcome: "success",
          });
          await settleTaskEffects(fixture, ["goal_cascade"]);
          await settleAgentDataRemovals(fixture);
          await expectRemovedPaths([closingGoalie.worktreePath]);
        });
        await test.step("GOAL-06-Goal-Memory-Global", async () => {
          expect(beforeMemoryAccept).toMatchObject({ content: SHARED_MEMORY });
          expect((await memoryChanges(fixture)).changes).toContainEqual(
            expect.objectContaining({ seq: memory.seq, status: "applied" }),
          );
          expect(
            await fixture.seeded.client.memory.get.query({
              projectId: fixture.seeded.projectId,
              id: memory.id,
            }),
          ).toMatchObject({ content: STAGED_MEMORY });
        });
        await test.step("GOAL-06-Reopen", async () => {
          const remoteMain = required(provider.branchHead("main"), "Merged main head");
          const closedBranch = (await goalie()).branchName;
          await sendBehavioralChat(fixture, REOPEN);
          await fixture.waitForGate(reopen);
          const reopenedGoalie = await goalie();
          expect(reopenedGoalie.branchName).not.toBe(closedBranch);
          expect(reopenedGoalie.sessionId).toBe(closingGoalie.sessionId);
          expect(await worktreeHead(reopenedGoalie.worktreePath)).toBe(remoteMain);
          await state.waitForPhase("execute");
          await configureGoal(fixture, { holdChildStarts: true });
          await fixture.release(reopen);
          await fixture.waitForGate(createdN);
          const childN = await findChild("Follow-up N");
          const childRef = required((await bag()).childN, "Child N ref").id;
          const childObserver = observeBehavioralNotifications(page, fixture, childN);
          try {
            await fixture.program(
              "coordinator",
              idleReplies(
                script().turn(
                  callsTool("read", { ref: childRef }, { saveAs: "assignment" }),
                  awaitsRelease(startedN, { timeoutMs: 120_000 }),
                  responds("Follow-up assignment received."),
                ),
              ).build(),
              childN,
            );
            await fixture.release(createdN);
            await observer.waitForTurn("coordinator", new RegExp(REOPEN));
            await configureGoal(fixture, { holdChildStarts: false });
            await fixture.waitForGate(startedN);
            const childAgent = required(
              (await behavioralState({ ...fixture, task: childN }).agents()).agents.find(
                (row) => row.wireName === "coordinator",
              ),
              "Follow-up child coordinator",
            );
            await behavioralReview(fixture).requestReplanning(
              "Return this follow-up to planning while N continues.",
            );
            await state.waitForPlan();
            expect((await state.task())?.taskState).toMatchObject({ phase: "plan", cycle: 2 });
            expect((await goalie()).branchName).toBe(reopenedGoalie.branchName);
            expect((await goalie()).sessionId).toBe(reopenedGoalie.sessionId);
            expect(
              (await behavioralState({ ...fixture, task: childN }).agents()).agents.find(
                (row) => row.id === childAgent.id,
              )?.pid,
            ).toBe(childAgent.pid);
            await approvePlan(page);
            await state.waitForPhase("execute");
            const childTask = await fixture.seeded.client.task.get.query({
              projectId: fixture.seeded.projectId,
              id: childN.id,
            });
            expect(childTask?.baseBranch).toBe(reopenedGoalie.branchName);
            expect(await worktreeHead(childAgent.worktreePath)).toBe(remoteMain);
            expect(
              (await childObserver.waitForPrompt("coordinator", /to get your assignment/))
                .promptText,
            ).toContain(`read ${childRef}`);
            const assignment = (
              await readAgentSession<{ assignment: string }>(
                fixture.fakeAgentDir,
                fixture.branch("coordinator", childN),
              )
            ).bag.assignment;
            const contentPath = required(
              /^content_path: (.+)$/m.exec(assignment)?.[1],
              "Assignment path",
            );
            expect(await readFile(contentPath, "utf8")).toBe(NEXT_ASSIGNMENT);
            expect(
              (await behavioralState({ ...fixture, task: childN }).agents()).agents,
            ).toContainEqual(
              expect.objectContaining({ wireName: "coordinator", pid: expect.any(Number) }),
            );
            await fixture.release(startedN);
            await childObserver.waitForTurn("coordinator", /to get your assignment/);
            await observer.waitForTurn("coordinator", new RegExp(REOPEN));
            await assertScriptedTurns(fixture, ["coordinator"], childN);
          } finally {
            childObserver.dispose();
          }
        });
        expect(await observer.prompts("coordinator", CONFLICT)).toHaveLength(1);
        await assertScriptedTurns(fixture, ["coordinator"]);
        await assertScriptedTurns(fixture, ["coordinator"], required(childF, "F"));
        await assertScriptedTurns(fixture, ["coordinator"], required(childM, "M"));
      } finally {
        await fixture.seeded.client.e2e.setRuntimeMaxAgents.mutate({
          projectId: fixture.seeded.projectId,
          runtimeId: fixture.runtimeId,
          maxAgents: null,
        });
        observer.dispose();
      }
    },
  );
});
