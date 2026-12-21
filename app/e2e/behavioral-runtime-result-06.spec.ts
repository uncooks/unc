import {
  withCaseMemory,
  caseMemory,
  memoryChanges,
  SHARED_MEMORY,
  STAGED_MEMORY,
} from "./helpers/behavioral-memory";
// Covers RES-06.
import { expect, test } from "@playwright/test";
import {
  assigns,
  awaitsRelease,
  bagRef,
  callsTool,
  commits,
  editsFiles,
  finishesAssignment,
  readAgentSession,
  readAgentTurns,
  readsMemories,
  responds,
  runsCommands,
  script,
  stopsAgent,
  submitsPlan,
  submitsResult,
  updatesMemories,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  cleanValidationPass,
  idleReplies,
  MEMORY_REVIEW,
  PLAN_APPROVED,
  SETTLEMENT,
} from "./helpers/behavioral-programs";
import { acceptResult } from "./helpers/behavioral-review";
import {
  assertScriptedTurns,
  observeAgentCommit,
  waitForAcceptedResult,
} from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { renderedTaskActionCredentials } from "./helpers/task-action";

const INCOMPLETE_TODOS = /^You have incomplete todos and appear idle\./;

test("RES-06 Worker work is not integrated", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = withCaseMemory(behavioralScenario(unique, provider));
        const task = scenario.tasks[0];
        if (!task) throw new Error("Default task missing");
        scenario.roles.push({
          name: "Worker",
          description: "Implements delegated work",
          systemPrompt: "Implement the scripted assignment.",
          adapter: "opencode",
          model: "fake/scripted",
        });
        scenario.workflow.roleNames.push("Worker");
        task.requirePlanApproval = false;
        return scenario;
      },
    },
    async (fixture) => {
      const memory = await caseMemory(fixture);
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const ownCommit = fixture.gate("res-06-coordinator-commit");
      const workerCommit = fixture.gate("res-06-worker-commit");
      const workerObserved = fixture.gate("res-06-worker-observed");
      const integrate = fixture.gate("res-06-integrate");
      const merged = fixture.gate("res-06-merged");
      const stopWorker = fixture.gate("res-06-stop-worker");
      const reviewGate = fixture.gate("res-06-validation");
      const holdLanding = async (hold: boolean) => {
        const result = await fixture.seeded.client.e2e.setResultPublishHold.mutate({
          ...state.owner,
          landing: true,
          hold,
        });
        return "pushId" in result ? (result.pushId ?? null) : null;
      };
      const publications = () =>
        fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
          ...state.owner,
          kinds: ["result_publish"],
          observe: true,
        });
      let landingId: string | null = null;
      const workerReview = fixture.gate("res-06-worker-review");
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              submitsPlan(
                "# Integrate worker work\n\nImplement both modules and merge the worker before delivery.",
              ),
            )
            .on(
              PLAN_APPROVED,
              editsFiles({ "src/coordinator-result.ts": "export const coordinator = true;\n" }),
              commits("test: commit coordinator work", ["src/coordinator-result.ts"]),
              awaitsRelease(ownCommit, { timeoutMs: 120_000 }),
              assigns({
                worker: "worker",
                content: "Commit the worker module and finish your assignment.",
              }),
              awaitsRelease(workerObserved, { busy: true, timeoutMs: 120_000 }),
              callsTool(
                "submit_result",
                { command_id: "res-06-unintegrated", summary: "Worker work is ready." },
                {
                  expectError: "integrate worker work before submitting the Result",
                  saveAs: "refusal",
                },
              ),
              awaitsRelease(integrate, { busy: true, timeoutMs: 120_000 }),
              runsCommands(
                `git merge --no-ff '${fixture.branch("worker")}' -m 'test: integrate worker work'`,
              ),
              awaitsRelease(merged, { busy: true, timeoutMs: 120_000 }),
              submitsResult({
                command_id: "res-06-merged",
                summary: "Coordinator and worker work are integrated.",
              }),
              awaitsRelease(stopWorker, { busy: true, timeoutMs: 120_000 }),
              callsTool(
                "create_todo",
                { content: "Confirm the Result once memory reviews finish." },
                { saveAs: "selfTodo" },
              ),
              stopsAgent({ worker: "worker" }),
              responds("Worker stop requested."),
            )
            .on(
              INCOMPLETE_TODOS,
              callsTool("complete_todo", { id: bagRef("selfTodo.id") }),
              responds("Memory reviews are done; todo complete."),
            )
            .onEach(
              /acceptance was refused: workers must be stopped first/,
              responds("The worker stop is already requested."),
            )
            .onEach(/\[assignment #\d+ finished\]/, responds("Worker assignment received."))
            .onEach(SETTLEMENT, responds("The Result validation is clean.")),
        ).build(),
      );
      await fixture.program(
        "worker",
        idleReplies(
          script()
            .onEach(
              /^Session ending\./,
              awaitsRelease(workerReview, { busy: true, timeoutMs: 120_000 }),
              readsMemories({ queries: [], ids: [memory.seq] }),
              updatesMemories({
                ref: `memory://${String(memory.seq)}`,
                content: STAGED_MEMORY,
                rationale: "Record verified worker guidance",
              }),
              responds("Worker memory review complete."),
            )
            .turn(
              editsFiles({ "src/worker-result.ts": "export const worker = true;\n" }),
              commits("test: commit worker work", ["src/worker-result.ts"]),
              awaitsRelease(workerCommit, { timeoutMs: 120_000 }),
              finishesAssignment({ outcome: "Worker module committed." }),
              responds("Worker assignment complete."),
            ),
        ).build(),
      );
      await fixture.program(
        "reviewer",
        idleReplies(
          script().turn(
            awaitsRelease(reviewGate, { busy: true, timeoutMs: 120_000 }),
            ...cleanValidationPass("The integrated repository is clean."),
          ),
        ).build(),
      );
      try {
        await fixture.boot();
        await fixture.go();
        await test.step("RES-06-Auto-Release-Notice", async () => {
          await observer.waitForPrompt("coordinator", PLAN_APPROVED);
          await fixture.waitForGate(ownCommit);
          await state.waitForPhase("execute");
          expect((await state.plans()).plans[0]?.approvalStatus).toBe("approved");
          expect((await state.validations()).validations).toHaveLength(0);
          expect(await observer.prompts("coordinator", PLAN_APPROVED)).toHaveLength(1);
        });
        const coordinator = await observeAgentCommit(fixture);
        await fixture.release(ownCommit);
        await fixture.waitForGate(workerCommit);
        const worker = await observeAgentCommit(fixture, "worker");
        expect(worker.sha).not.toBe(coordinator.sha);
        await fixture.release(workerCommit);
        await fixture.waitForGate(workerObserved);
        await test.step("RES-06-Worker-Integration", async () => {
          await fixture.release(workerObserved);
          await fixture.waitForGate(integrate);
          const session = await readAgentSession<{ refusal: { error: string } }>(
            fixture.fakeAgentDir,
            fixture.branch("coordinator"),
          );
          expect(session.bag.refusal.error).toContain("newer than the coordinator commit");
          expect(session.bag.refusal.error).toContain(
            "integrate worker work before submitting the Result",
          );
          expect((await state.results()).currentResult).toBeNull();
        });
        await test.step("RES-06-Merged-Submit", async () => {
          await fixture.release(integrate);
          await fixture.waitForGate(merged);
          const integration = await observeAgentCommit(fixture);
          expect(integration.sha).not.toBe(coordinator.sha);
          // The coordinator's branch now carries the worker's commit too. Once
          // the reconcile for the merge head has applied, the task still keeps
          // one commit artifact for it: the worker's.
          const mergeTarget = `${fixture.branch("coordinator")}@${integration.sha}`;
          await expect
            .poll(
              async () =>
                (
                  await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
                    ...state.owner,
                    kinds: ["commit_artifact_reconcile"],
                    observe: true,
                    limit: 32,
                  })
                ).some((effect) => effect.target === mergeTarget && effect.state === "succeeded"),
              { timeout: 40_000 },
            )
            .toBe(true);
          const workerShaRows = (await state.artifacts()).artifacts.filter(
            (row) => row.type === "commit" && row.refData.sha === worker.sha,
          );
          expect(workerShaRows.map((row) => row.agentId)).toEqual([worker.agent.id]);
          await holdLanding(true);
          await fixture.release(merged);
          const result = await state.waitForAttempts(1);
          if (!result?.currentAttemptId) throw new Error("Merged Result missing");
          await expect.poll(() => holdLanding(true), { timeout: 40_000 }).not.toBeNull();
          const [original] = await publications();
          expect(original).toMatchObject({ state: "leased", target: result.currentAttemptId });
          const retry = await fixture.seeded.client.task.retryResultValidation.mutate({
            ...state.owner,
            resultId: result.id,
            attemptId: result.currentAttemptId,
            commandId: crypto.randomUUID(),
          });
          expect(retry.status).toBe("started");
          landingId = await holdLanding(false);
          await expect.poll(publications, { timeout: 40_000 }).toMatchObject([
            {
              id: original?.id,
              state: "pending",
              lastError: "waiting for Result validation",
            },
          ]);
          await fixture.release(reviewGate);
          await state.waitForValidation({
            kind: "result",
            status: "completed",
            roundStatus: "settled",
            attemptId: result.currentAttemptId,
          });
        });
        await test.step("RES-06-Live-Worker-Blocks-Accept", async () => {
          const result = (await state.results()).currentResult;
          if (!result?.currentAttemptId) throw new Error("Result missing");
          // Accept is offered once the Result's pull request is designated.
          await expect
            .poll(
              async () => (await state.results()).currentResult?.attempts.at(-1)?.publication.state,
              { timeout: 40_000 },
            )
            .toBe("designated");
          const { pushes } = await fixture.seeded.client.e2e.inspectForge.query({
            projectId: state.owner.projectId,
          });
          const landings = pushes.filter(
            (push) =>
              push.taskId === fixture.task.id && push.branch === fixture.branch("coordinator"),
          );
          expect(landings).toMatchObject([{ id: landingId, state: "succeeded", sendAttempts: 1 }]);
          const { operations } = await fixture.seeded.client.e2e.inspectPinnedPublication.query(
            state.owner,
          );
          expect(operations).toMatchObject([
            {
              sha: landings[0]?.headSha,
              evidence: { firstPushId: landings[0]?.id },
            },
          ]);
          const credentials = await renderedTaskActionCredentials(
            fixture.seeded.client,
            fixture.seeded.projectId,
            fixture.task.id,
            "accept_deliverable",
          );
          await expect(
            fixture.seeded.client.task.reviewResult.mutate({
              ...state.owner,
              resultId: result.id,
              attemptId: result.currentAttemptId,
              decision: "accept",
              ...credentials,
            }),
          ).rejects.toThrow(
            "Not accepted yet: workers are still running, and their memory review must run before acceptance. The coordinator was asked to stop the finished workers. Retry once it does.",
          );
          await expect
            .poll(
              async () =>
                (await state.agents()).systemInputKinds.filter(
                  (kind) => kind === "result_accept_workers_unstopped_nudge",
                ).length,
            )
            .toBe(1);
          expect(
            (await state.agents()).agents.find((row) => row.id === worker.agent.id)?.pid,
          ).not.toBeNull();
          expect((await state.results()).currentResult?.attempts[0]?.state).toBe("submitted");
        });
        await test.step("RES-06-Reminder-After-Reviews", async () => {
          await fixture.release(stopWorker);
          await fixture.waitForGate(workerReview);
          const coordinatorId = coordinator.agent.id;
          await expect
            .poll(
              async () => {
                const rows = await state.agents();
                return {
                  state: rows.agents.find((row) => row.id === coordinatorId)?.state,
                  queued: rows.pendingInputs.some((row) => row.targetAgentId === coordinatorId),
                };
              },
              { timeout: 40_000 },
            )
            .toEqual({ state: "idle", queued: false });
          // The worker review holds Result acceptance: the coordinator's Idle,
          // past its grace, is neither offered by the scan nor reminded. The
          // scan settles only the runtime-observed Idle, which can land after
          // the row's own state, so poll until it is seen.
          await expect
            .poll(() =>
              fixture.seeded.client.e2e.scanStrandedIdleTodos.mutate({
                ...state.owner,
                agentId: coordinatorId,
              }),
            )
            .toEqual({ candidate: false, outcome: "deferred" });
          expect(await observer.prompts("coordinator", INCOMPLETE_TODOS)).toHaveLength(0);
          await fixture.release(workerReview);
          await observer.waitForPrompt("coordinator", MEMORY_REVIEW);
          await observer.waitForTurn("coordinator", MEMORY_REVIEW);
          // Both reviews are done: the scan settles the coordinator's Idle.
          await expect
            .poll(
              async () =>
                (
                  await fixture.seeded.client.e2e.scanStrandedIdleTodos.mutate({
                    ...state.owner,
                    agentId: coordinatorId,
                  })
                ).outcome,
              { timeout: 40_000 },
            )
            .toBe("queued");
          await observer.waitForTurn("coordinator", INCOMPLETE_TODOS);
          const [review] = await observer.prompts("coordinator", MEMORY_REVIEW);
          const reminders = await observer.prompts("coordinator", INCOMPLETE_TODOS);
          expect(reminders).toHaveLength(1);
          expect(reminders[0]?.sequence).toBeGreaterThan(review?.sequence ?? Infinity);
        });
        await test.step("RES-06-Worker-Review-Applied", async () => {
          await expect
            .poll(
              async () =>
                (await state.agents()).agents.find((row) => row.id === worker.agent.id)?.pid,
              { timeout: 40_000 },
            )
            .toBeNull();
          await observer.waitForTurn("worker", /Session ending\./);
          expect((await memoryChanges(fixture)).changes).toContainEqual(
            expect.objectContaining({ seq: memory.seq, status: "pending" }),
          );
          expect(
            await fixture.seeded.client.memory.get.query({
              projectId: fixture.seeded.projectId,
              id: memory.id,
            }),
          ).toMatchObject({ content: SHARED_MEMORY });
          await expect(
            page.locator('[data-testid^="sidebar-memory-"][data-memory-status="pending"]'),
          ).toBeVisible();
          await acceptResult(page);
          await waitForAcceptedResult(fixture);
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
        expect(await observer.prompts("coordinator", PLAN_APPROVED)).toHaveLength(1);
        await observer.waitForTurn("coordinator", PLAN_APPROVED);
        const calls = (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator")))
          .flatMap((turn) => turn.toolCalls)
          .filter((call) => call.name === "submit_result");
        expect(calls).toHaveLength(2);
        expect(calls[0]).toMatchObject({
          expectedError: "integrate worker work before submitting the Result",
        });
        expect(calls[1]?.error).toBeUndefined();
        const todoCalls = (
          await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))
        )
          .flatMap((turn) => turn.toolCalls)
          .filter((call) => call.name === "complete_todo");
        expect(todoCalls).toHaveLength(1);
        expect(todoCalls[0]?.error).toBeUndefined();
        expect(await observer.prompts("coordinator", INCOMPLETE_TODOS)).toHaveLength(1);
        await assertScriptedTurns(fixture, ["coordinator", "worker", "reviewer"]);
      } finally {
        await holdLanding(false);
        observer.dispose();
      }
    },
  );
});
