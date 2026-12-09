// Covers GOAL-03.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { formatResultAttemptRef } from "../src/lib/unc-ref";
import {
  accepts,
  awaitsRelease,
  callsTool,
  commits,
  countPromptOccurrences,
  editsFiles,
  fillsTaskDetails,
  finishesValidation,
  readAgentPrompts,
  readAgentSession,
  readAgentTurns,
  responds,
  runsCommands,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import {
  configureGoal,
  expectMergeParents,
  GOAL_IDLE_NUDGE,
  goalMergeCommand,
  goalScenario,
} from "./helpers/behavioral-goal";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { approvePlan, behavioralReview } from "./helpers/behavioral-review";
import { required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, observeAgentCommit } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState, worktreeHead } from "./helpers/behavioral-state";

const PLAN = "# Goal Plan\n\nRun X, Y and Z on the goalie runtime.\n";
const INSTRUCTIONS = "Keep all started children running while revising the goal Plan.";
const REPLAN = /^The current plan was rejected\. A new plan is needed\./;
const RESULT_REF = "unc://[^\\s]+/result/\\d+-\\d+";
const ROLES = ["Reviewer", "Security", "Performance", "Docs-review"];
const CAP = "exceeds the goalie budget of 4";
const notice = (name: string) =>
  new RegExp(
    `A goal child settled into review[\\s\\S]*child: unc://\\S+/task/\\d+ \\(Goal child ${name}\\)`,
  );

test("GOAL-03: Child scheduling and the goalie agent cap", async ({ page }, info) => {
  test.setTimeout(600_000);
  let projectSlug = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = goalScenario(unique, provider, {
          goalValidators: ["Reviewer"],
          extraValidatorRoles: ROLES.slice(1),
        });
        projectSlug = scenario.slug;
        return scenario;
      },
    },
    async (fixture) => {
      const { client, projectId, roleIds, workflowIds } = fixture.seeded;
      await client.workflow.update.mutate({
        projectId,
        id: required(workflowIds.Goal, "Goal workflow"),
        roleIds: [
          required(roleIds.Dev, "Dev"),
          ...ROLES.map((name) => required(roleIds[name], name)),
        ],
        defaultValidatorRoleId: required(roleIds.Reviewer, "Reviewer"),
      });
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const create = fixture.gate("goal-03-create");
      const created = fixture.gate("goal-03-created");
      const mergeX = fixture.gate("goal-03-merge-x");
      const replan = fixture.gate("goal-03-resubmit-plan");
      const childRefused = fixture.gate("goal-03-replan-child-refused");
      const capRejected = fixture.gate("goal-03-four-passes-refused");
      const zRejected = fixture.gate("goal-03-z-pass-refused");
      const retry = fixture.gate("goal-03-retry-z");
      const runs = ["X", "Y", "Z"].map((name) => fixture.gate(`goal-03-run-${name}`));
      const observed = ["X", "Y", "Z"].map((name) => fixture.gate(`goal-03-commit-${name}`));
      // Y's passes take the goal's never-reviewed instances; Z mints the next Reviewer.
      const reviewerGates = ["reviewer", "security", "performance", "reviewer_2"].map((name) =>
        fixture.gate(`goal-03-pass-${name}`),
      );
      const mergePath = join(fixture.fakeAgentDir, "merge-x.sh");
      const passes = (names: string[]) =>
        names.map((role) => ({ role, assignment: `Review Y as ${role}.` }));
      const yRef = formatResultAttemptRef(projectSlug, 2, 1);
      const zRef = formatResultAttemptRef(projectSlug, 3, 1);
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              fillsTaskDetails({
                title: "Schedule three goal children",
                content: "Implement X, Y and Z on the goalie runtime and review their Results.",
              }),
              submitsPlan(PLAN),
              responds("Goal Plan ready."),
            )
            .on(
              PLAN_APPROVED,
              awaitsRelease(create, { timeoutMs: 120_000 }),
              ...["X", "Y", "Z"].map((name) =>
                callsTool(
                  "create_child",
                  {
                    user_managed: false,
                    title: `Goal child ${name}`,
                    assignment: `Implement goal child ${name}.`,
                    workflow: "Standard",
                    require_plan_approval: false,
                  },
                  { saveAs: `child${name}` },
                ),
              ),
              awaitsRelease(created, { timeoutMs: 120_000 }),
              responds("Three children started."),
            )
            .on(
              notice("X"),
              awaitsRelease(mergeX, { timeoutMs: 120_000 }),
              runsCommands(`bash ${JSON.stringify(mergePath)}`),
              accepts({ refPattern: RESULT_REF }),
              responds("X merged and accepted."),
            )
            .on(
              REPLAN,
              callsTool(
                "create_child",
                {
                  user_managed: false,
                  title: "Forbidden replanning child",
                  assignment: "This must not be inserted while replanning.",
                  workflow: "Standard",
                  require_plan_approval: false,
                },
                { expectError: "goal plan must be approved" },
              ),
              awaitsRelease(childRefused, { timeoutMs: 120_000 }),
              awaitsRelease(replan, { timeoutMs: 120_000 }),
              submitsPlan(
                `${PLAN}\nReview all three children after the revised Plan is approved.\n`,
              ),
              responds("Revised goal Plan ready."),
            )
            .on(PLAN_APPROVED, responds("Revised goal execution approved."))
            .on(
              notice("Y"),
              callsTool(
                "request_validation",
                { ref: yRef, validations: passes(ROLES) },
                { expectError: CAP },
              ),
              awaitsRelease(capRejected, { timeoutMs: 120_000 }),
              callsTool(
                "request_validation",
                { ref: yRef, validations: passes(ROLES.slice(0, 3)) },
                { saveAs: "yRound" },
              ),
              responds("Three Y reviews requested."),
            )
            .on(
              notice("Z"),
              callsTool(
                "request_validation",
                { ref: zRef, validations: [{ role: "Reviewer", assignment: "Review Z." }] },
                { expectError: CAP },
              ),
              awaitsRelease(zRejected, { timeoutMs: 120_000 }),
              awaitsRelease(retry, { timeoutMs: 120_000 }),
              callsTool(
                "request_validation",
                {
                  ref: zRef,
                  validations: [
                    { role: "Reviewer", assignment: "Review Z after Y's verdict frees its slot." },
                  ],
                },
                { saveAs: "zRound" },
              ),
              responds("Z review requested."),
            )
            .onEach(GOAL_IDLE_NUDGE, responds("Waiting for the started children."))
            .onEach(
              /Validation round settled for Result attempt/,
              responds("Review verdict recorded."),
            ),
        ).build(),
      );
      for (const [index, handle] of [
        "reviewer",
        "security",
        "performance",
        "reviewer_2",
      ].entries()) {
        await fixture.program(
          handle,
          idleReplies(
            script().turn(
              awaitsRelease(required(reviewerGates[index], "Review gate"), {
                busy: true,
                timeoutMs: 120_000,
              }),
              finishesValidation(`${handle} review complete.`),
              responds("Review complete."),
            ),
          ).build(),
        );
      }
      try {
        await fixture.boot();
        await fixture.go();
        expect((await state.waitForPlan()).content).toBe(PLAN);
        const initialGoalAgents = (await state.agents()).agents;
        expect(
          initialGoalAgents.filter((row) => row.pid !== null).map((row) => row.wireName),
        ).toEqual(["coordinator"]);
        await approvePlan(page);
        await fixture.waitForGate(create);
        await configureGoal(fixture, {
          holdChildStarts: true,
          childEffort: "off",
        });
        await fixture.release(create);
        await fixture.waitForGate(created);
        const rows = await client.task.list.query({
          projectId,
          relatedTaskId: fixture.task.id,
        });
        const children = ["X", "Y", "Z"].map((name) =>
          required(
            rows.find((row) => row.title === `Goal child ${name}`),
            `Child ${name}`,
          ),
        );
        for (const child of children) {
          await expect(
            page.getByTestId("sidebar-tasks-pane").getByTestId(`sidebar-task-link-${child.id}`),
          ).toHaveCount(1);
        }
        const [x, y, z] = children.map((task) => behavioralState({ ...fixture, task }));
        const xState = required(x, "X state");
        const yState = required(y, "Y state");
        const zState = required(z, "Z state");
        const goalieBag = async () =>
          (
            await readAgentSession<Record<string, { id: string }>>(
              fixture.fakeAgentDir,
              fixture.branch("coordinator"),
            )
          ).bag;
        for (const [index, child] of children.entries()) {
          const name = required(["X", "Y", "Z"][index], "Child name");
          const childRef = required((await goalieBag())[`child${name}`], "Created child ref").id;
          await fixture.program(
            "coordinator",
            idleReplies(
              script()
                .turn(
                  callsTool("read", { ref: childRef }, { saveAs: "assignment" }),
                  submitsPlan(`# Child ${name} Plan\n\nImplement goal child ${name}.\n`),
                  responds("Child Plan ready."),
                )
                .on(
                  PLAN_APPROVED,
                  awaitsRelease(required(runs[index], "Run gate"), { timeoutMs: 120_000 }),
                  editsFiles({
                    [`src/tray/goal03-${name.toLowerCase()}.ts`]: `export const goal03${name} = ${JSON.stringify(name)};\n`,
                  }),
                  commits(`Implement goal child ${name}`, [
                    `src/tray/goal03-${name.toLowerCase()}.ts`,
                  ]),
                  awaitsRelease(required(observed[index], "Commit gate"), { timeoutMs: 120_000 }),
                  submitsResult({
                    command_id: `goal-03-${name.toLowerCase()}-result`,
                    summary: `Goal child ${name} implemented.`,
                  }),
                  responds("Child Result submitted."),
                ),
            ).build(),
            child,
          );
        }
        let yPid: number | null = null;
        const zStartEffects = () =>
          client.e2e.dispatchTaskEffects.mutate({
            ...zState.owner,
            kinds: ["runtime_spawn", "runtime_wake"],
            limit: 128,
            observe: true,
          });
        let zWaitingStart: Awaited<ReturnType<typeof zStartEffects>>[number] | undefined;
        await fixture.release(created);
        await test.step("GOAL-03-Runtime-Slots", async () => {
          await client.e2e.setRuntimeMaxAgents.mutate({
            projectId,
            runtimeId: fixture.runtimeId,
            maxAgents: 3,
          });
          await Promise.all(runs.slice(0, 2).map((gate) => fixture.waitForGate(gate)));
          for (const childState of [xState, yState]) {
            expect(await childState.phase()).toBe("execute");
            expect(
              (await childState.agents()).agents.find((row) => row.wireName === "coordinator")?.pid,
            ).toBeGreaterThan(0);
            const pid = required(
              (await childState.agents()).agents.find((row) => row.wireName === "coordinator")?.pid,
              "Live child process",
            );
            expect(() => process.kill(pid, 0)).not.toThrow();
          }
          await expect
            .poll(
              async () =>
                (await zState.agentSlice()).agents.find((row) => row.wireName === "coordinator")
                  ?.slotWait,
              { timeout: 40_000 },
            )
            .toMatchObject({ runtimeId: fixture.runtimeId });
          const waitingZ = required(
            (await zState.agents()).agents.find((row) => row.wireName === "coordinator"),
            "Waiting Z coordinator",
          );
          expect(waitingZ.pid).toBeNull();
          expect(waitingZ.retryNotBefore).toBeNull();
          expect(waitingZ.lastErrorKind).toBeNull();
          expect((await zState.task())?.task).not.toHaveProperty("queueId");
          expect(
            await readAgentPrompts(
              fixture.fakeAgentDir,
              fixture.branch("coordinator", required(children[2], "Z")),
            ),
          ).toEqual([]);
          zWaitingStart = required(
            (await zStartEffects()).find(
              (effect) => effect.kind === "runtime_spawn" && effect.state === "pending",
            ),
            "Z waiting start",
          );
          expect(zWaitingStart).toMatchObject({
            retryAttempts: 0,
            retryNotBefore: null,
            lastError: null,
          });
          yPid = required(
            (await yState.agents()).agents.find((row) => row.wireName === "coordinator"),
            "Running Y coordinator",
          ).pid;
          const goalie = required(
            (await state.agents()).agents.find((row) => row.wireName === "coordinator"),
            "Goalie",
          );
          for (const childState of [xState, yState, zState]) {
            const task = required(await childState.task(), "Started child");
            expect((await client.task.get.query({ projectId, id: task.task.id }))?.baseBranch).toBe(
              goalie.branchName,
            );
            const agent = required(
              (await childState.agents()).agents.find((row) => row.wireName === "coordinator"),
              "Child coordinator",
            );
            expect(agent.runtimeId).toBe(fixture.runtimeId);
          }
        });
        await test.step("GOAL-03-Slot-Release", async () => {
          await fixture.release(required(runs[0], "X run"));
          await fixture.waitForGate(required(observed[0], "X commit"));
          await observeAgentCommit(fixture, "coordinator", required(children[0], "X"));
          await fixture.release(required(observed[0], "X commit"));
          await fixture.waitForGate(mergeX);
          const result = required(await xState.waitForAttempts(1), "X Result");
          const attempt = required(result.attempts[0], "X attempt");
          const snapshot = required(
            attempt.items.find((item) => item.type === "goal_child_snapshot"),
            "X frozen head",
          );
          const frozen = required(snapshot.snapshot, "X repository snapshot").headSha;
          const goalie = required(
            (await state.agents()).agents.find((row) => row.wireName === "coordinator"),
            "Goalie",
          );
          const parent = await worktreeHead(goalie.worktreePath);
          await writeFile(mergePath, goalMergeCommand(frozen, "Merge goal child X"));
          await fixture.release(mergeX);
          await xState.waitForPhase("closed");
          expect((await xState.task())?.taskState.outcome).toBe("success");
          await expect
            .poll(
              async () => (await xState.results()).winningAcceptedResult?.attempts.at(-1)?.state,
              { timeout: 40_000 },
            )
            .toBe("accepted");
          await expectMergeParents(goalie.worktreePath, await worktreeHead(goalie.worktreePath), [
            parent,
            frozen,
          ]);
          await observer.waitForTurn("coordinator", notice("X"));
          // Only observe: the production exit signal feeds FIFO admission for Z.
          await expect
            .poll(
              async () =>
                (await xState.agents()).agents.find((row) => row.wireName === "coordinator")?.pid,
              { timeout: 40_000 },
            )
            .toBeNull();
          await fixture.waitForGate(required(runs[2], "Z run"), 40_000);
          expect(
            required(
              (await zState.agents()).agents.find((row) => row.wireName === "coordinator"),
              "Started Z",
            ).pid,
          ).toBeGreaterThan(0);
          const pending = required(zWaitingStart, "Original Z start");
          await expect
            .poll(async () => (await zStartEffects()).find((effect) => effect.id === pending.id), {
              timeout: 40_000,
            })
            .toMatchObject({
              state: "succeeded",
              retryAttempts: pending.retryAttempts,
              retryNotBefore: pending.retryNotBefore,
              lastError: pending.lastError,
            });
          const child = required(children[2], "Z");
          const childRef = required((await goalieBag()).childZ, "Z ref").id;
          const turns = await readAgentTurns(
            fixture.fakeAgentDir,
            fixture.branch("coordinator", child),
          );
          const assignmentReads = turns
            .flatMap((turn) => turn.toolCalls)
            .filter((call) => call.name === "read");
          expect(assignmentReads).toHaveLength(1);
          expect(assignmentReads[0]?.arguments).toEqual({ ref: childRef });
          expect(
            countPromptOccurrences(
              await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator", child)),
              `read ${childRef}`,
            ),
          ).toBe(1);
        });
        await test.step("GOAL-03-Replan-Holds", async () => {
          await behavioralReview(fixture).requestReplanning(INSTRUCTIONS);
          await fixture.waitForGate(childRefused);
          expect(
            (
              await client.task.list.query({
                projectId,
                relatedTaskId: fixture.task.id,
                includeArchived: true,
              })
            )
              .map((row) => row.id)
              .sort(),
          ).toEqual(children.map((child) => child.id).sort());
          await fixture.release(childRefused);
          await fixture.waitForGate(replan);
          expect((await observer.waitForPrompt("coordinator", REPLAN)).promptText).toContain(
            INSTRUCTIONS,
          );
          expect(await state.phase()).toBe("plan");
          expect(await yState.phase()).toBe("execute");
          expect(await zState.phase()).toBe("execute");
          await fixture.release(required(runs[1], "Y run"));
          await fixture.waitForGate(required(observed[1], "Y commit"));
          const runningY = await observeAgentCommit(
            fixture,
            "coordinator",
            required(children[1], "Y"),
          );
          expect(runningY.agent.pid).toBe(yPid);
          expect(await yState.phase()).toBe("execute");
          expect(await zState.phase()).toBe("execute");
        });
        await test.step("GOAL-03-Release", async () => {
          await fixture.release(replan);
          expect((await state.waitForPlan()).content).toContain("Review all three children");
          await approvePlan(page);
          await state.waitForPhase("execute");
          await client.e2e.setRuntimeMaxAgents.mutate({
            projectId,
            runtimeId: fixture.runtimeId,
            maxAgents: 8,
          });
          await fixture.waitForGate(required(runs[2], "Z run"));
          expect(await zState.phase()).toBe("execute");
          const child = required(children[2], "Z");
          const childObserver = observeBehavioralNotifications(page, fixture, child);
          try {
            expect(
              (await childObserver.waitForPrompt("coordinator", /to get your assignment/))
                .promptText,
            ).toContain(`read ${required((await goalieBag()).childZ, "Z ref").id}`);
            const assignment = (
              await readAgentSession<{ assignment: string }>(
                fixture.fakeAgentDir,
                fixture.branch("coordinator", child),
              )
            ).bag.assignment;
            const path = required(
              /^content_path: (.+)$/m.exec(assignment)?.[1],
              "Z assignment path",
            );
            expect(await readFile(path, "utf8")).toBe("Implement goal child Z.");
          } finally {
            childObserver.dispose();
          }
        });
        await test.step("GOAL-03-Agent-Cap", async () => {
          await fixture.release(required(observed[1], "Y commit"));
          await fixture.waitForGate(capRejected);
          expect((await yState.results()).currentResult?.currentAttemptRef).toBe(yRef);
          expect((await yState.validations()).validations).toHaveLength(0);
          expect((await state.agents()).agents.map((row) => row.id)).toEqual(
            initialGoalAgents.map((row) => row.id),
          );
          await fixture.release(capRejected);
          await Promise.all(reviewerGates.slice(0, 3).map((gate) => fixture.waitForGate(gate)));
          const validations = (await yState.validations()).validations;
          expect(validations).toHaveLength(3);
          expect(validations.every((row) => row.status === "running")).toBe(true);
          const goalAgents = (await state.agents()).agents;
          expect(goalAgents.map((row) => row.id)).toEqual(initialGoalAgents.map((row) => row.id));
          expect(
            validations
              .map((row) => goalAgents.find((agent) => agent.id === row.validatorAgentId)?.wireName)
              .sort(),
          ).toEqual(["performance", "reviewer", "security"]);
          for (const handle of ["reviewer", "security", "performance"])
            await observer.waitForPrompt(handle, /Review Y as/);
        });
        await test.step("GOAL-03-Verdict-Frees-Slot", async () => {
          await fixture.release(required(runs[2], "Z run"));
          await fixture.waitForGate(required(observed[2], "Z commit"));
          await observeAgentCommit(fixture, "coordinator", required(children[2], "Z"));
          await fixture.release(required(observed[2], "Z commit"));
          await fixture.waitForGate(zRejected);
          expect((await zState.results()).currentResult?.currentAttemptRef).toBe(zRef);
          expect((await zState.validations()).validations).toHaveLength(0);
          await fixture.release(zRejected);
          await fixture.waitForGate(retry);
          await fixture.release(required(reviewerGates[0], "Y Reviewer"));
          await yState.waitForValidation({ kind: "result", status: "completed" });
          try {
            await expect
              .poll(
                async () =>
                  (await state.agents()).agents.find((row) => row.wireName === "reviewer"),
                { timeout: 40_000 },
              )
              .toMatchObject({ state: "unknown", pid: null });
          } finally {
            const reviewer = required(
              (await state.agents()).agents.find((row) => row.wireName === "reviewer"),
              "Finished Reviewer",
            );
            await test.info().attach("completed-reviewer-state", {
              body: JSON.stringify(reviewer, null, 2),
              contentType: "application/json",
            });
          }
          expect(
            (await yState.validations()).validations.filter((row) => row.status === "running"),
          ).toHaveLength(2);
          await fixture.release(retry);
          await observer.waitForTurn("coordinator", notice("Z"));
          const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"));
          const requests = turns
            .flatMap((turn) => turn.toolCalls)
            .filter((call) => call.name === "request_validation");
          expect(requests.filter((call) => call.expectedError).map((call) => call.error)).toEqual([
            expect.stringMatching(/goal concurrency cap:.*exceeds the goalie budget of 4/),
            expect.stringMatching(/goal concurrency cap:.*exceeds the goalie budget of 4/),
          ]);
          expect(requests.at(-1)?.error).toBeUndefined();
          expect(
            turns.flatMap((turn) => turn.toolCalls).filter((call) => call.name === "stop_agent"),
          ).toHaveLength(0);
          await fixture.waitForGate(required(reviewerGates[3], "Z Reviewer"));
          await observer.waitForPrompt("reviewer_2", /Review Z after Y's verdict/);
          expect((await zState.validations()).validations).toHaveLength(1);
          await zState.waitForValidation({ kind: "result", status: "running" });
          await assertScriptedTurns(fixture, ["coordinator"]);
          for (const child of children) await assertScriptedTurns(fixture, ["coordinator"], child);
        });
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
