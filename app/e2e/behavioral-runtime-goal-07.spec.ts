import {
  withCaseMemory,
  caseMemory,
  memoryChanges,
  SHARED_MEMORY,
  STAGED_MEMORY,
} from "./helpers/behavioral-memory";
import { readFile, stat, writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  accepts,
  awaitsRelease,
  callsTool,
  commits,
  editsFiles,
  fillsTaskDetails,
  readAgentAudit,
  readAgentSession,
  readAgentSessionHistory,
  readAgentPrompts,
  waitForAgentAudit,
  requestsValidation,
  responds,
  script,
  submitsPlan,
  submitsResult,
  updatesMemories,
  bagRef,
  countPromptOccurrences,
  type AgentAuditRecord,
} from "./helpers/agent-script";
import {
  GOALIE_RESUME_CONTINUE_NUDGE,
  RESUME_CONTINUE_NUDGE,
} from "@/server/engine/messages/nudges";
import {
  expectRemovedPaths,
  sendBehavioralChat,
  settleAgentDataRemovals,
  settleTaskEffects,
} from "./helpers/behavioral-dormancy";
import { configureGoal, GOAL_IDLE_NUDGE, goalScenario } from "./helpers/behavioral-goal";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { approvePlan } from "./helpers/behavioral-review";
import { required, releaseObservedCommit } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import {
  withBehavioralRuntime,
  reconnectPausedRuntime,
  type BehavioralTask,
} from "./helpers/behavioral-runtime";
import { behavioralState, worktreeHead } from "./helpers/behavioral-state";
import { renderedAbandonActionCredentials } from "./helpers/task-action";
import { readTaskEventRows } from "./helpers/client-db";

// Covers GOAL-07.

const CHILD_NOTICE =
  /A goal child unc:\/\/\S+\/task\/\d+ submitted Plan revision .*requires your approval/;
const RESULT_NOTICE = /A goal child settled into review/;
const BACKLOG_NOTICE = /A goal descendant created a backlog task/;
const ASSIGNMENT = "Implement the core dependency with a reviewed migration order.";

test("GOAL-07: Pausing, resuming and cancelling a goal cascades", async ({ page }, info) => {
  test.setTimeout(420_000);
  let projectSlug = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      runtimeWsProxy: true,
      expectedBackgroundDiagnostics: [
        /^tRPC 409: http:\/\/127\.0\.0\.1:\d+\/api\/trpc\/task\.resumeTask\?batch=1$/,
        /^tRPC 412: http:\/\/127\.0\.0\.1:\d+\/api\/trpc\/task\.resumeTask\?batch=1$/,
        /^console: Failed to load resource: the server responded with a status of 409 \(Conflict\)$/,
        /^console: Failed to load resource: the server responded with a status of 412 \(Precondition Failed\)$/,
        /^tRPC error CONFLICT: Cannot resume a child while its goal is paused\.: http:\/\/127\.0\.0\.1:\d+\/api\/trpc\/task\.resumeTask\?batch=1$/,
        /^tRPC error PRECONDITION_FAILED: Cannot resume: runtime \S+ needs 4 agent slots, but only 3 are free \(the resume set exceeds maxAgents\)\.: http:\/\/127\.0\.0\.1:\d+\/api\/trpc\/task\.resumeTask\?batch=1$/,
      ],
      scenario: (unique, provider) => {
        const scenario = withCaseMemory(
          goalScenario(unique, provider, { goalValidators: ["Reviewer"] }),
        );
        projectSlug = scenario.slug;
        return scenario;
      },
    },
    async (fixture) => {
      const memory = await caseMemory(fixture);
      const { client, projectId } = fixture.seeded;
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const create = fixture.gate("goal-07-create");
      const created = fixture.gate("goal-07-created");
      const childStarted = fixture.gate("goal-07-child-started");
      const childResult = fixture.gate("goal-07-child-result");
      const review = fixture.gate("goal-07-review");
      const resumedReview = fixture.gate("goal-07-resumed-review");
      const backlogRef = `unc://${projectSlug}/task/${String(fixture.task.number + 3)}`;
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              fillsTaskDetails({
                title: "Review the core dependency",
                content: "Coordinate the core dependency and its follow-up work.",
              }),
              submitsPlan("# Goal plan\n\nReview the core dependency and its follow-up.\n"),
              responds("Goal Plan submitted."),
            )
            .on(
              PLAN_APPROVED,
              awaitsRelease(create, { busy: true, timeoutMs: 120_000 }),
              updatesMemories({
                ref: `memory://${String(memory.seq)}`,
                content: STAGED_MEMORY,
                rationale: "Record reusable goal guidance",
              }),
              callsTool(
                "create_child",
                {
                  user_managed: false,
                  title: "Child S",
                  assignment: ASSIGNMENT,
                  workflow: "Standard",
                  require_plan_approval: true,
                },
                { saveAs: "childS" },
              ),
              callsTool(
                "create_child",
                {
                  user_managed: false,
                  title: "Child T",
                  assignment: "Write the follow-up after the core dependency.",
                  workflow: "Standard",
                  require_plan_approval: true,
                },
                { saveAs: "childT" },
              ),
              awaitsRelease(created, { busy: true, timeoutMs: 120_000 }),
              responds("Both children started."),
            )
            .on(
              BACKLOG_NOTICE,
              callsTool("promote_task_to_backlog", {
                task_id: backlogRef,
                reason: "Leave the optional documentation in the user backlog.",
              }),
              responds("Backlog U belongs to the user."),
            )
            .on(
              CHILD_NOTICE,
              accepts({ refPattern: "unc://[^\\s]+/plan/\\d+-\\d+" }),
              responds("Child S Plan accepted without validation."),
            )
            .on(
              RESULT_NOTICE,
              requestsValidation({
                refPattern: "unc://[^\\s]+/result/\\d+-\\d+",
                assignment: "Review the core child's migration order.",
              }),
              responds("Child S Result review requested."),
            )
            .onEach(
              GOALIE_RESUME_CONTINUE_NUDGE,
              responds("Goalie continued with the same review."),
            )
            .onEach("GOAL07 working after child-local pause", responds("Goal remains working."))
            .onEach(GOAL_IDLE_NUDGE, responds("Waiting for the core child review.")),
        ).build(),
      );
      await fixture.program(
        "reviewer",
        script()
          .turn(
            awaitsRelease(review, { busy: true, timeoutMs: 120_000 }),
            responds("Review gate released."),
          )
          .onEach(
            /^continue$/m,
            awaitsRelease(resumedReview, { busy: true, timeoutMs: 120_000 }),
            responds("Resumed review released."),
          )
          .build(),
      );
      try {
        await fixture.boot();
        const proxy = required(fixture.runtimeWsProxy, "Runtime wire audit");
        proxy.beginAudit();
        await fixture.go();
        await state.waitForPlan();
        await approvePlan(page);
        await fixture.waitForGate(create);
        await configureGoal(fixture, {
          holdChildStarts: true,
          childEffort: "off",
        });
        await fixture.release(create);
        await fixture.waitForGate(created);
        const listRelated = () =>
          client.task.list.query({
            projectId,
            relatedTaskId: fixture.task.id,
          });
        const children = await listRelated();
        const childS = required(
          children.find((row) => row.title === "Child S"),
          "Child S",
        );
        const childT = required(
          children.find((row) => row.title === "Child T"),
          "Child T",
        );
        expect(childS.number).toBe(fixture.task.number + 1);
        expect(childT.number).toBe(fixture.task.number + 2);
        const sFixture = { ...fixture, task: childS };
        const sState = behavioralState(sFixture);
        const tState = behavioralState({ ...fixture, task: childT });
        for (const childState of [sState, tState]) {
          expect((await childState.agents()).agents.every((agent) => agent.pid === null)).toBe(
            true,
          );
        }
        const goalieBag = (
          await readAgentSession<{ childS: { id: string }; childT: { id: string } }>(
            fixture.fakeAgentDir,
            fixture.branch("coordinator"),
          )
        ).bag;
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool("read", { ref: goalieBag.childS.id }, { saveAs: "assignment" }),
                awaitsRelease(childStarted, { busy: true, timeoutMs: 120_000 }),
                submitsPlan("# Child S plan\n\nImplement the dependency in migration order.\n"),
                responds("Child S Plan submitted."),
              )
              .on(
                PLAN_APPROVED,
                callsTool(
                  "create_task",
                  {
                    slug: "optional-documentation",
                    title: "Backlog U",
                    content: "Document the optional deployment checklist.",
                    workflow: "Standard",
                  },
                  { saveAs: "backlog" },
                ),
                updatesMemories({
                  ref: `memory://${String(memory.seq)}`,
                  content: `${STAGED_MEMORY} Keep the timeout bounded.`,
                  rationale: "Record reusable child guidance",
                }),
                awaitsRelease(childResult, { busy: true, timeoutMs: 120_000 }),
                editsFiles({
                  "src/core-dependency.ts": "export const migrationOrder = [1, 2, 3];\n",
                }),
                commits("test: implement core dependency", ["src/core-dependency.ts"]),
                submitsResult({
                  command_id: "goal-07-child-result",
                  summary: "Implement the dependency in migration order.",
                }),
                responds("Child S Result submitted."),
              )
              .onEach(/^continue$/m, responds("Child S continued with its Result.")),
          ).build(),
          childS,
        );
        await fixture.program(
          "coordinator",
          script()
            .turn(responds("Child T started."))
            .onEach(/^continue$/m, responds("Child T continued."))
            .build(),
          childT,
        );
        await fixture.release(created);
        await configureGoal(fixture, { holdChildStarts: false, childEffort: "off" });
        await fixture.waitForGate(childStarted);
        const childBag = (
          await readAgentSession<{ assignment: string }>(
            fixture.fakeAgentDir,
            fixture.branch("coordinator", childS),
          )
        ).bag;
        const contentPath = required(
          /^content_path: (.+)$/m.exec(childBag.assignment)?.[1],
          "Child S assignment path",
        );
        expect(await readFile(contentPath, "utf8")).toBe(ASSIGNMENT);
        await tState.waitForPhase("plan");
        await expect
          .poll(
            async () =>
              (await tState.agents()).agents.find((agent) => agent.wireName === "coordinator")?.pid,
          )
          .toBeGreaterThan(0);
        await fixture.release(childStarted);
        await fixture.waitForGate(childResult);
        expect((await sState.task())?.taskState.phase).toBe("execute");
        expect((await sState.validations()).validations).toHaveLength(0);
        await observer.waitForTurn("coordinator", BACKLOG_NOTICE);
        const backlog = required(
          (await listRelated()).find((row) => row.title === "Backlog U"),
          "Backlog U",
        );
        expect(`unc://${projectSlug}/task/${String(backlog.number)}`).toBe(backlogRef);
        const uState = behavioralState({ ...fixture, task: backlog });
        const promotion = required(
          (await uState.task())?.task.promotedToBacklogAt,
          "Backlog promotion time",
        );
        expect(promotion).not.toBeNull();
        expect((await uState.task())?.task).toMatchObject({
          goalTaskId: null,
          relatedTaskId: fixture.task.id,
        });
        expect((await uState.task())?.taskState.phase).toBe("setup");
        await fixture.release(childResult);
        await observer.waitForTurn("coordinator", RESULT_NOTICE);
        await fixture.waitForGate(review);
        const validation = await sState.waitForValidation({
          kind: "result",
          status: "running",
          roundStatus: "running",
        });
        expect((await tState.agents()).agents.some((agent) => agent.pid !== null)).toBe(true);
        await assertScriptedTurns(fixture, ["coordinator"]);
        await assertScriptedTurns(fixture, ["coordinator"], childS);
        const rootAgents = (await state.agents()).agents;
        const sAgents = (await sState.agents()).agents;
        const running = [
          {
            task: childT,
            handle: "coordinator",
            agent: required(
              (await tState.agents()).agents.find((agent) => agent.wireName === "coordinator"),
              "Child T coordinator",
            ),
          },
          {
            task: fixture.task,
            handle: "coordinator",
            agent: required(
              rootAgents.find((row) => row.wireName === "coordinator"),
              "Goalie",
            ),
          },
          {
            task: childS,
            handle: "coordinator",
            agent: required(
              sAgents.find((row) => row.wireName === "coordinator"),
              "Child S coordinator",
            ),
          },
          {
            task: fixture.task,
            handle: "reviewer",
            agent: required(
              rootAgents.find((row) => row.wireName === "reviewer"),
              "Reviewer",
            ),
          },
        ];
        for (const { agent } of running) expect(agent.pid).toBeGreaterThan(0);
        // Resume continues the goal's coordinator with its goal-specific input, every other agent with the bare one.
        const resumeInput = (task: { id: string }, handle: string) =>
          task.id === fixture.task.id && handle === "coordinator"
            ? GOALIE_RESUME_CONTINUE_NUDGE
            : RESUME_CONTINUE_NUDGE;
        const resumeInputCount = (prompts: readonly AgentAuditRecord[], input: string) =>
          input === RESUME_CONTINUE_NUDGE
            ? prompts.flatMap((row) => row.promptText?.match(/^continue$/gm) ?? []).length
            : countPromptOccurrences(prompts, input);

        expect(validation.validatorAgentId).toBe(running[3]?.agent.id);
        expect(validation.validator?.taskId).toBe(fixture.task.id);
        const owners = [state, sState, tState];
        const phases = await Promise.all(owners.map((owner) => owner.phase()));
        const heads = await Promise.all(
          running.map(({ agent }) =>
            worktreeHead(required(agent.worktreePath, "Retained worktree")),
          ),
        );
        const todos = await Promise.all(
          owners.map((owner) => client.task.todoSlice.query(owner.owner)),
        );
        const sessions = await Promise.all(
          running.map(({ task, handle }) =>
            readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch(handle, task)),
          ),
        );
        const pause = async () => {
          const beforePause = (await Promise.all(owners.map((owner) => owner.agents())))
            .flatMap((row) => row.agents)
            .filter((row) => row.pid !== null);
          const sequence = proxy.audit.length;
          await fixture.navigate();
          await page.getByRole("button", { name: "Pause", exact: true }).click();
          for (const owner of owners) {
            await expect.poll(async () => (await owner.task())?.taskState.pausedAt).not.toBeNull();
            await expect
              .poll(async () => (await owner.agents()).agents.every((row) => row.pid === null))
              .toBe(true);
          }
          expect((await uState.task())?.taskState.pausedAt).toBeNull();
          for (const before of beforePause) {
            const incarnation = proxy.audit
              .slice(0, sequence)
              .findLast(
                (row) =>
                  row.direction === "runtime" &&
                  row.message.signal?.type === "AgentSpawned" &&
                  row.message.signal.agentId === String(before.id) &&
                  row.message.signal.executionGeneration === before.executionGeneration,
              )?.message.signal?.spawnIncarnationId;
            expect(incarnation).toBeTruthy();
            expect(
              proxy.audit
                .slice(sequence)
                .find(
                  (row) =>
                    row.direction === "command" &&
                    row.message.command?.type === "StopAgent" &&
                    row.message.command.agentId === String(before.id),
                )?.message.command,
            ).toMatchObject({
              keepWorktree: true,
              expectedExecutionGeneration: before.executionGeneration,
              expectedSpawnIncarnationId: incarnation,
            });
            await expect
              .poll(() =>
                proxy.audit
                  .slice(sequence)
                  .some(
                    (row) =>
                      row.direction === "runtime" &&
                      row.message.signal?.type === "AgentExited" &&
                      row.message.signal.agentId === String(before.id) &&
                      row.message.signal.executionGeneration === before.executionGeneration &&
                      row.message.signal.spawnIncarnationId === incarnation,
                  ),
              )
              .toBe(true);
          }
          await expect(
            page
              .getByTestId(`sidebar-task-link-${fixture.task.id}`)
              .getByRole("img", { name: "Paused", exact: true }),
          ).toBeVisible();
          await expect(
            page
              .getByTestId(`sidebar-task-link-${fixture.task.id}`)
              .getByRole("img", { name: "Paused", exact: true }),
          ).toHaveClass(/\bdone\b/);
        };
        await test.step("GOAL-07-Pause-Whole-Scope", pause);

        await test.step("GOAL-07-Paused-Reconnect", async () => {
          const pausedStates = await Promise.all(owners.map((owner) => owner.task()));
          const auditBefore = await Promise.all(
            running.map(({ task, handle }) =>
              readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle, task)),
            ),
          );
          const promptsBefore = await Promise.all(
            running.map(({ task, handle }) =>
              readAgentPrompts(fixture.fakeAgentDir, fixture.branch(handle, task)),
            ),
          );
          await reconnectPausedRuntime(
            fixture,
            running.map(({ task, agent }) => ({ taskId: task.id, agentId: agent.id })),
          );
          for (const [index, owner] of owners.entries()) {
            expect((await owner.task())?.taskState).toMatchObject({
              pausedAt: pausedStates[index]?.taskState.pausedAt,
              phase: pausedStates[index]?.taskState.phase,
            });
            expect((await owner.agents()).agents.every((row) => row.pid === null)).toBe(true);
          }
          for (const [index, { task, handle, agent }] of running.entries()) {
            const owner = behavioralState({ seeded: fixture.seeded, task });
            expect((await owner.agents()).agents.find((row) => row.id === agent.id)).toMatchObject({
              state: "unknown",
              pid: null,
              stopReason: "task_paused",
              sessionId: agent.sessionId,
              worktreePath: agent.worktreePath,
              executionGeneration: agent.executionGeneration,
            });
            expect(
              await readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle, task)),
            ).toEqual(auditBefore[index]);
            expect(
              await readAgentPrompts(fixture.fakeAgentDir, fixture.branch(handle, task)),
            ).toEqual(promptsBefore[index]);
          }
          expect((await uState.task())?.taskState.pausedAt).toBeNull();
        });
        await test.step("GOAL-07-Child-Resume-Refused", async () => {
          await fixture.navigate(childT);
          await page.getByRole("button", { name: "Resume", exact: true }).click();
          await expect(
            page.getByText("Cannot resume a child while its goal is paused.", { exact: true }),
          ).toBeVisible();
          for (const owner of owners)
            expect((await owner.task())?.taskState.pausedAt).not.toBeNull();
        });
        await test.step("GOAL-07-Resume-Atomic-Capacity", async () => {
          await client.e2e.setRuntimeMaxAgents.mutate({
            projectId,
            runtimeId: fixture.runtimeId,
            maxAgents: 3,
          });
          await fixture.navigate();
          await page.getByRole("button", { name: "Resume", exact: true }).click();
          await expect(
            page.getByText(/Cannot resume: runtime .* needs 4 agent slots, but only 3 are free/),
          ).toBeVisible();
          for (const owner of owners) {
            expect((await owner.task())?.taskState.pausedAt).not.toBeNull();
            expect((await owner.agents()).agents.every((row) => row.pid === null)).toBe(true);
          }
          await client.e2e.setRuntimeMaxAgents.mutate({
            projectId,
            runtimeId: fixture.runtimeId,
            maxAgents: 4,
          });
          await fixture.release(review);
          await page.getByRole("button", { name: "Resume", exact: true }).click();
          await fixture.waitForGate(resumedReview);
          for (const owner of owners) {
            await expect.poll(async () => (await owner.task())?.taskState.pausedAt).toBeNull();
          }
          for (const [index, { task, handle, agent }] of running.entries()) {
            const owner = behavioralState({ ...fixture, task });
            await expect
              .poll(
                async () => (await owner.agents()).agents.find((row) => row.id === agent.id)?.pid,
              )
              .toBeGreaterThan(0);
            const after = required(
              (await owner.agents()).agents.find((row) => row.id === agent.id),
              handle,
            );
            expect(after).toMatchObject({
              worktreePath: agent.worktreePath,
              branchName: agent.branchName,
              sessionId: agent.sessionId,
              executionGeneration: agent.executionGeneration + 1,
            });
            // A reported successor PID does not establish provider session recovery.
            const resumedSession = await waitForAgentAudit(
              fixture.fakeAgentDir,
              fixture.branch(handle, task),
              {
                pid: required(after.pid, "Resumed PID"),
                method: "GET",
                path: `/session/${required(agent.sessionId, "Retained session")}`,
              },
            );
            expect(resumedSession).toMatchObject({
              pid: after.pid,
              sessionId: agent.sessionId,
              statusCode: 200,
            });
            const history = await readAgentSessionHistory(
              fixture.fakeAgentDir,
              fixture.branch(handle, task),
            );
            expect(await worktreeHead(required(after.worktreePath, "Resumed worktree"))).toBe(
              heads[index],
            );
            expect(history.resumedIds).toContain(agent.sessionId);
            expect(history.createdIds).toEqual(sessions[index]?.createdIds);
            // Spawn/session recovery and each successor's first delivery settle independently.
            const continuation = await waitForAgentAudit(
              fixture.fakeAgentDir,
              fixture.branch(handle, task),
              {
                pid: required(after.pid, "Resumed PID"),
                method: "POST",
                path: `/session/${required(after.sessionId, "Resumed session")}/prompt_async`,
                promptText: resumeInput(task, handle),
              },
            );
            expect(continuation).toMatchObject({
              pid: after.pid,
              sessionId: after.sessionId,
              statusCode: 204,
              promptText: resumeInput(task, handle),
            });
            expect(
              resumeInputCount(
                await readAgentPrompts(fixture.fakeAgentDir, fixture.branch(handle, task)),
                resumeInput(task, handle),
              ),
            ).toBe(1);
          }
          expect(
            (await sState.validations()).validations.find((row) => row.id === validation.id),
          ).toMatchObject({
            id: validation.id,
            validatorAgentId: validation.validatorAgentId,
            attemptId: validation.attemptId,
            commitSha: validation.commitSha,
            findings: validation.findings,
            status: "running",
            roundStatus: "running",
          });
          expect(await Promise.all(owners.map((owner) => owner.phase()))).toEqual(phases);
          const todoIdentity = (rows: typeof todos) =>
            rows.map((row) =>
              row.todos.map((todo) => ({
                seq: todo.seq,
                completed: todo.completed,
                content: todo.content,
              })),
            );
          expect(
            todoIdentity(
              await Promise.all(owners.map((owner) => client.task.todoSlice.query(owner.owner))),
            ),
          ).toEqual(todoIdentity(todos));
          // At settled scope inspection, no successor has received a duplicate continuation.
          for (const { task, handle } of running) {
            expect(
              resumeInputCount(
                await readAgentPrompts(fixture.fakeAgentDir, fixture.branch(handle, task)),
                resumeInput(task, handle),
              ),
            ).toBe(1);
          }
        });
        await test.step("GOAL-07-Child-Local-Pause", async () => {
          await fixture.navigate(childT);
          await page.getByRole("button", { name: "Pause", exact: true }).click();
          await expect
            .poll(async () => (await tState.agents()).agents.every((row) => row.pid === null))
            .toBe(true);
          expect((await state.task())?.taskState.pausedAt).toBeNull();
          expect((await sState.task())?.taskState.pausedAt).toBeNull();
          for (const { agent, task } of running.filter((row) => row.task.id !== childT.id)) {
            const owner = behavioralState({ ...fixture, task });
            expect(
              (await owner.agents()).agents.find((row) => row.id === agent.id)?.pid,
            ).toBeGreaterThan(0);
          }
          await sendBehavioralChat(fixture, "GOAL07 working after child-local pause");
          await observer.waitForTurn("coordinator", "GOAL07 working after child-local pause");
        });
        await test.step("GOAL-07-Paused-Cancel-Setup", pause);

        const proofPath = info.outputPath("goal07-pause-runtime-proof.json");
        await writeFile(
          proofPath,
          JSON.stringify(
            {
              runtimeId: fixture.runtimeId,
              before: running,
              validation,
              wire: proxy.audit,
              sessions: await Promise.all(
                running.map(({ task, handle }) =>
                  readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch(handle, task)),
                ),
              ),
            },
            null,
            2,
          ),
        );
        await info.attach("GOAL07 exact stop and resumed session proof", {
          path: proofPath,
          contentType: "application/json",
        });

        await test.step("GOAL-07-Cancel-Cascade", async () => {
          await client.task.updateStatus.mutate({
            projectId,
            id: fixture.task.id,
            ...(await renderedAbandonActionCredentials(client, projectId, fixture.task.id)),
          });
          await state.waitForPhase("closed");
          expect((await state.task())?.taskState).toMatchObject({
            phase: "closed",
            outcome: "abandoned",
          });
          const cascade = await settleTaskEffects(fixture, ["goal_cascade"]);
          expect(cascade).toHaveLength(1);
          expect(cascade[0]).toMatchObject({ kind: "goal_cascade", state: "succeeded" });
          for (const childState of [sState, tState]) {
            await childState.waitForPhase("closed");
            expect((await childState.task())?.taskState).toMatchObject({
              phase: "closed",
              outcome: "abandoned",
            });
          }
          expect(
            (await sState.validations()).validations.find((row) => row.id === validation.id),
          ).toMatchObject({
            id: validation.id,
            status: "cancelled",
            roundStatus: "cancelled",
          });
          for (const owner of [sFixture, { ...fixture, task: childT }, fixture]) {
            await settleAgentDataRemovals(owner);
          }
          for (const { task, handle, agent } of running) {
            const audit = await readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle, task));
            expect(audit.filter((row) => row.path === "/process/start")).toHaveLength(2);
            expect(audit).toContainEqual(
              expect.objectContaining({ pid: agent.pid, path: "/process/exit" }),
            );
            await expect
              .poll(() => {
                try {
                  process.kill(required(agent.pid, "Agent pid"), 0);
                  return true;
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
                  throw error;
                }
              })
              .toBe(false);
            await expect(stat(agent.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
          }
          expect((await state.agents()).agents.every((row) => row.pid === null)).toBe(true);
          expect((await sState.agents()).agents.every((row) => row.pid === null)).toBe(true);
        });
        await test.step("GOAL-07-Staged-Discarded", async () => {
          for (const task of [fixture.task, childS]) {
            await expect
              .poll(
                async () =>
                  (await memoryChanges(fixture, task)).changes
                    .filter((entry) => entry.source === "stage")
                    .find((head) => head.seq === memory.seq)?.status,
                { timeout: 40_000 },
              )
              .toBe("discarded");
            const history = (await memoryChanges(fixture, task)).changes
              .filter((entry) => entry.source === "stage")
              .find((head) => head.seq === memory.seq);
            expect(history?.baseContent).toBeTruthy();
            expect(history?.content).toContain("three attempts");
          }
          expect(await client.memory.get.query({ projectId, id: memory.id })).toMatchObject({
            content: SHARED_MEMORY,
          });
          const goalChange = required(
            (await memoryChanges(fixture)).changes.find((head) => head.seq === memory.seq),
            "Discarded goal memory",
          );
          const row = page.getByTestId(`sidebar-memory-${String(goalChange.seq)}`);
          await expect(row).toHaveAttribute("data-memory-status", "discarded");
          await expect(row.locator(".line-through")).toBeVisible();
          await row.click();
          await expect(
            page.getByTestId("memory-change-drawer").getByTestId("memory-change-diff"),
          ).toBeVisible();
          await page.keyboard.press("Escape");
        });
        await test.step("GOAL-07-Promoted-Survives", async () => {
          expect((await uState.task())?.taskState).toMatchObject({ phase: "setup", outcome: null });
          expect((await uState.task())?.task).toMatchObject({
            goalTaskId: null,
            relatedTaskId: fixture.task.id,
            promotedToBacklogAt: promotion,
          });
          expect((await uState.agents()).agents).toHaveLength(0);
        });
        await test.step("GOAL-07-No-Restart", async () => {
          const processStarts = async () =>
            Promise.all(
              [
                ...running.map(({ task, handle }) => ({ task, handle })),
                { task: backlog, handle: "coordinator" },
              ].map(async ({ task, handle }) =>
                (await readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle, task))).filter(
                  (row) => row.path === "/process/start",
                ),
              ),
            );
          const agentRows = () =>
            Promise.all(
              [state, sState, tState, uState].map(async (taskState) =>
                (await taskState.agents()).agents.map(({ id, pid, wireName }) => ({
                  id,
                  pid,
                  wireName,
                })),
              ),
            );
          const before = await processStarts();
          const agentsBefore = await agentRows();
          await settleTaskEffects(fixture, ["goal_cascade"]);
          await settleAgentDataRemovals(fixture);
          await page.waitForTimeout(1_500);
          expect(await processStarts()).toEqual(before);
          expect(await agentRows()).toEqual(agentsBefore);
          expect((await tState.agents()).agents.every((agent) => agent.pid === null)).toBe(true);
          expect((await uState.agents()).agents).toHaveLength(0);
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

test.describe("GOAL-10", () => {
  // Covers GOAL-10.

  test("GOAL-10: The goalie cancels live children and the routed child stays reachable", async ({
    page,
  }, info) => {
    test.setTimeout(480_000);
    await withBehavioralRuntime(
      page,
      info,
      {
        fakeGitLab: true,
        scenario: (unique, provider) => goalScenario(unique, provider),
      },
      async (fixture) => {
        const state = behavioralState(fixture);
        const { client, projectId } = fixture.seeded;
        const observer = observeBehavioralNotifications(page, fixture);
        const create = fixture.gate("goal-10-create");
        const prepared = fixture.gate("goal-10-prepared");
        const working = fixture.gate("goal-10-running");
        const commit = fixture.gate("goal-10-commit");
        const capacityWaiting = fixture.gate("goal-10-capacity-waiting");
        const pendingCancelled = fixture.gate("goal-10-pending-cancelled");
        const runningCancelled = fixture.gate("goal-10-running-cancelled");
        const reviewCancelled = fixture.gate("goal-10-review-cancelled");
        const refused = fixture.gate("goal-10-refused");
        const startChild = (name: string) =>
          callsTool(
            "create_child",
            {
              user_managed: false,
              title: name,
              assignment: `Implement child ${name}.`,
              workflow: "Standard",
              require_plan_approval: name === "P",
            },
            { saveAs: name },
          );
        await fixture.program(
          "coordinator",
          script()
            .turn(
              fillsTaskDetails({
                title: "Cancel children safely",
                content: "Exercise each live child phase.",
              }),
              submitsPlan("# Goal Plan\nCreate children and cancel each one."),
              responds("Goal Plan pending."),
            )
            .on(
              PLAN_APPROVED,
              awaitsRelease(create, { busy: true, timeoutMs: 120_000 }),
              startChild("P"),
              startChild("R"),
              startChild("V"),
              awaitsRelease(prepared, { busy: true, timeoutMs: 120_000 }),
              responds("Children prepared."),
            )
            .on(
              "goal-10-create-q",
              startChild("Q"),
              awaitsRelease(capacityWaiting, { busy: true, timeoutMs: 120_000 }),
              responds("Q started."),
            )
            .on(
              "goal-10-cancel-pending",
              callsTool("cancel_child", { ref: bagRef("Q.id") }),
              callsTool("cancel_child", { ref: bagRef("P.id") }),
              awaitsRelease(pendingCancelled, { busy: true, timeoutMs: 120_000 }),
              responds("Q and P cancelled."),
            )
            .on(
              "goal-10-cancel-running",
              callsTool("cancel_child", { ref: bagRef("R.id") }),
              awaitsRelease(runningCancelled, { busy: true, timeoutMs: 120_000 }),
              responds("R cancelled."),
            )
            .on(
              "goal-10-cancel-review",
              callsTool("cancel_child", { ref: bagRef("V.id") }),
              awaitsRelease(reviewCancelled, { busy: true, timeoutMs: 120_000 }),
              responds("V cancelled."),
            )
            .on(
              "goal-10-stale-accept",
              accepts({
                refPattern: "unc://[^\\s]+/result/\\d+-\\d+",
                expectError: "Result",
                saveAs: "staleAccept",
              }),
              responds("Stale acceptance refused."),
            )
            .on(
              "goal-10-cancel-again",
              callsTool(
                "cancel_child",
                { ref: bagRef("R.id") },
                {
                  expectError: "can only cancel a non-terminal child",
                  saveAs: "closedRefusal",
                },
              ),
              awaitsRelease(refused, { busy: true, timeoutMs: 120_000 }),
              responds("Closed cancellation refused."),
            )
            .build(),
        );
        const children = new Map<string, BehavioralTask>();
        const startedAgents = new Map<string, { pid: number; worktreePath: string }>();
        const child = (name: string) => required(children.get(name), name);
        const childFixture = (name: string) => ({ ...fixture, task: child(name) });
        const childState = (name: string) => behavioralState(childFixture(name));
        const list = () =>
          client.task.list.query({
            projectId,
            relatedTaskId: fixture.task.id,
          });
        const pane = page.getByTestId("sidebar-tasks-pane");
        const link = (name: string) => pane.getByTestId(`sidebar-task-link-${child(name).id}`);
        const closed = async (name: string, started = true) => {
          const target = childState(name);
          await target.waitForPhase("closed");
          expect((await target.task())?.taskState.outcome).toBe("abandoned");
          await settleAgentDataRemovals(childFixture(name));
          if (started) {
            const previous = required(startedAgents.get(name), "Started child");
            await expectRemovedPaths([previous.worktreePath]);
            await expect
              .poll(async () => (await target.agents()).agents.every((row) => row.pid === null))
              .toBe(true);
            await expect
              .poll(() => {
                try {
                  process.kill(previous.pid, 0);
                  return true;
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
                  throw error;
                }
              })
              .toBe(false);
          } else {
            expect((await target.agents()).agents.every((agent) => agent.pid === null)).toBe(true);
            expect(
              await readAgentAudit(
                fixture.fakeAgentDir,
                fixture.branch("coordinator", child(name)),
              ),
            ).toEqual([]);
          }
        };
        let resultRef = "";
        try {
          await test.step("GOAL-10-Children-Start", async () => {
            await fixture.boot();
            await fixture.go();
            await state.waitForPlan();
            await approvePlan(page);
            await fixture.waitForGate(create);
            await configureGoal(fixture, { holdChildStarts: true, childEffort: "off" });
            await fixture.release(create);
            await fixture.waitForGate(prepared);
            for (const name of ["P", "R", "V"]) {
              children.set(
                name,
                required(
                  (await list()).find((row) => row.title === name),
                  name,
                ),
              );
              const program = script().turn(
                submitsPlan(`# ${name} Plan\nImplement ${name}.`),
                responds("Plan submitted."),
              );
              if (name === "R")
                program.on(
                  PLAN_APPROVED,
                  awaitsRelease(working, { busy: true, timeoutMs: 120_000 }),
                  responds("R released."),
                );
              if (name === "V")
                program.on(
                  PLAN_APPROVED,
                  editsFiles({ "src/v.ts": "export const v = true;\n" }),
                  commits("test: implement V", ["src/v.ts"]),
                  awaitsRelease(commit, { busy: true, timeoutMs: 120_000 }),
                  submitsResult({ command_id: "goal-10-v-result", summary: "Implemented V." }),
                  responds("V submitted."),
                );
              await fixture.program("coordinator", program.build(), child(name));
            }
            await fixture.release(prepared);
            await configureGoal(fixture, { holdChildStarts: false, childEffort: "off" });
            await childState("P").waitForPlan();
            await fixture.waitForGate(working);
            await releaseObservedCommit(childFixture("V"), commit);
            await childState("V").waitForPhase("assess");
            resultRef = required(
              (await childState("V").results()).currentResult?.attempts.at(-1)?.ref,
              "V Result",
            );
            for (const name of ["P", "R", "V"]) {
              await expect(link(name)).toBeVisible();
              const agent = required(
                (await childState(name).agents()).agents.find(
                  (row) => row.wireName === "coordinator",
                ),
                "Child coordinator",
              );
              startedAgents.set(name, {
                pid: required(agent.pid, "Child pid"),
                worktreePath: agent.worktreePath,
              });
            }
            expect(await childState("P").phase()).toBe("plan");
            expect(await childState("R").phase()).toBe("execute");
          });
          await test.step("GOAL-10-Capacity-Waiting-Child", async () => {
            await configureGoal(fixture, { holdChildStarts: true });
            await sendBehavioralChat(fixture, "goal-10-create-q");
            await fixture.waitForGate(capacityWaiting);
            children.set(
              "Q",
              required(
                (await list()).find((row) => row.title === "Q"),
                "Q",
              ),
            );
            expect(
              (await childState("Q").agents()).agents.every((agent) => agent.pid === null),
            ).toBe(true);
            await expect(link("Q")).toBeVisible();
            const waitingDot = link("Q").getByRole("img", { name: /Waiting for agent slot/ });
            await expect(waitingDot).toHaveClass(/\bdot\b/);
            await expect(waitingDot).toHaveClass(/inactive/);
            await expect(waitingDot).toHaveClass(/pulse-soft/);
            expect(
              await Promise.all(["P", "R", "V"].map((name) => childState(name).phase())),
            ).toEqual(["plan", "execute", "assess"]);
            await fixture.release(capacityWaiting);
          });
          await test.step("GOAL-10-Cancel-Pending", async () => {
            await sendBehavioralChat(fixture, "goal-10-cancel-pending");
            await fixture.waitForGate(pendingCancelled);
            await closed("Q", false);
            await closed("P");
            expect(
              (
                await client.task.actions.query({ projectId, taskId: child("P").id })
              )?.availableActions.some((action) => action.kind === "approve_plan"),
            ).toBe(false);
            await fixture.release(pendingCancelled);
          });
          await test.step("GOAL-10-Cancel-Running", async () => {
            await link("R").click();
            await expect(link("R")).toHaveClass(/task-sel/);
            await sendBehavioralChat(fixture, "goal-10-cancel-running");
            await fixture.waitForGate(runningCancelled);
            await closed("R");
            expect(await state.phase()).toBe("execute");
            expect(await childState("V").phase()).toBe("assess");
            await fixture.release(runningCancelled);
          });
          await test.step("GOAL-10-Closed-Child-Pinned", async () => {
            const route = page.url();
            await expect(link("R")).toHaveCount(1);
            await expect(link("R")).toHaveClass(/task-sel/);
            expect((await list()).some((row) => row.id === child("R").id)).toBe(false);
            await page.reload();
            await expect(page).toHaveURL(route);
            await expect(link("R")).toHaveCount(1);
            await expect(link("R")).toHaveClass(/task-sel/);
            await pane.getByTestId(`sidebar-task-link-${fixture.task.id}`).click();
            await expect(link("R")).toHaveCount(0);
            await expect(link("V")).toBeVisible();
          });
          await test.step("GOAL-10-Cancel-Review", async () => {
            await sendBehavioralChat(fixture, "goal-10-cancel-review");
            await fixture.waitForGate(reviewCancelled);
            await closed("V");
            await fixture.navigate(child("V"));
            await expect(page.getByRole("button", { name: /^Accept( and merge)?$/ })).toHaveCount(
              0,
            );
            await fixture.navigate();
            await fixture.release(reviewCancelled);
            await sendBehavioralChat(fixture, `goal-10-stale-accept ${resultRef}`);
            await observer.waitForTurn("coordinator", "goal-10-stale-accept");
            const bag = (
              await readAgentSession<{ staleAccept: { error: string } }>(
                fixture.fakeAgentDir,
                fixture.branch("coordinator"),
              )
            ).bag;
            expect(bag.staleAccept.error).toBeTruthy();
            expect(await state.phase()).toBe("execute");
            expect(await list()).toHaveLength(0);
          });
          await test.step("GOAL-10-Terminal-Cancel-Refused", async () => {
            const before = (await readTaskEventRows(page)).filter(
              (row) => row.taskId === child("R").id,
            );
            const starts = await readAgentAudit(
              fixture.fakeAgentDir,
              fixture.branch("coordinator", child("R")),
            );
            await sendBehavioralChat(fixture, "goal-10-cancel-again");
            await fixture.waitForGate(refused);
            expect(
              (await readTaskEventRows(page))
                .filter((row) => !before.some((old) => old.eventId === row.eventId))
                .filter((row) => row.taskId === child("R").id),
            ).toEqual([]);
            expect(
              await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator", child("R"))),
            ).toEqual(starts);
            await fixture.release(refused);
          });
        } finally {
          await fixture.seeded.client.e2e.setRuntimeMaxAgents.mutate({
            projectId: fixture.seeded.projectId,
            runtimeId: fixture.runtimeId,
            maxAgents: null,
          });
          observer.dispose();
          await page.goto("about:blank");
        }
      },
    );
  });
});
