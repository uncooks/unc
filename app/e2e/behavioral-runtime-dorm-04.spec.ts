// Covers DORM-04 (including dormant Pause/Resume).
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  addsWorker,
  awaitsRelease,
  countPromptOccurrences,
  finishesAssignment,
  readAgentAudit,
  readAgentPrompts,
  readAgentSession,
  readAgentSessionHistory,
  readAgentTurns,
  responds,
  script,
} from "./helpers/agent-script";
import {
  expectConversationDeleted,
  expectRemovedPaths,
  runDormancyPass,
  sendBehavioralChat,
  settleAgentDataRemovals,
  settleTaskEffects,
  waitForDormancyPark,
  waitForMemoryReviewCompletion,
} from "./helpers/behavioral-dormancy";
import { MEMORY_REVIEW, memoryReviewReply } from "./helpers/behavioral-programs";
import { required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const REVIEW = "Session ending. Review memories relevant to this task";
const REMINDER = "You have gone idle without submitting a Result.";
const LONG_IDLE = "This worker has been idle for a while and the task is still running:";
const WORKER = "worker_2";
const DELEGATE = "DORM-04-delegate-a-short-question";
const ASSIGNMENT = "DORM-04-worker-question";

test("DORM-04 Retained web conversation", async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      scenario: (unique) => {
        const scenario = behavioralScenario(unique);
        scenario.workflow.isCollabWorkflow = true;
        const task = scenario.tasks[0];
        if (!task) throw new Error("Default task missing");
        task.requirePlanApproval = false;
        task.quick = false;
        scenario.roles.push({
          name: "Worker",
          description: "Answers a delegated question",
          systemPrompt: `UNC_E2E_FAKE_AGENT_BRANCH=${WORKER}\nAnswer the scripted question.`,
          adapter: "opencode",
          model: "fake/scripted",
        });
        scenario.workflow.roleNames.push("Worker");
        return scenario;
      },
      runtimeWsProxy: true,
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const agent = async (wireName = "coordinator") =>
        required(
          (await state.agents()).agents.find((row) => row.wireName === wireName),
          wireName,
        );
      const workerReview = fixture.gate("dorm-04-worker-review");
      const firstReview = fixture.gate("dorm-04-first-review");
      const secondReview = fixture.gate("dorm-04-second-review");
      const wakeMarker = "DORM-04-chat-wake-message";
      const reopenMarker = "DORM-04-reopen-after-retention-message";
      const prompts = () => readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator"));
      const count = async (marker: string) => countPromptOccurrences(await prompts(), marker);
      const expectOneIdleReminder = async () => {
        expect(await count(LONG_IDLE)).toBe(1);
      };
      const completed = async (marker: string, expected = 1) => {
        await expect
          .poll(
            async () =>
              (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).filter(
                (turn) => turn.input.includes(marker) && turn.error === null,
              ).length,
            { timeout: 40_000 },
          )
          .toBe(expected);
        await expect
          .poll(
            async () =>
              (await state.agents()).agents.find((agent) => agent.wireName === "coordinator"),
            { timeout: 40_000 },
          )
          .toMatchObject({ state: "idle", dreamingRequestedAt: null });
      };
      let parkedStopEffectIds: string[] = [];
      const incarnationEvidence = () =>
        fixture.seeded.client.task.agentCommandAttempts.query({
          ...state.owner,
          attemptIds: parkedStopEffectIds,
        });
      const park = async (reviewCount: number, reviewGate: string) => {
        const coordinator = await agent();
        const sweep = () => runDormancyPass(fixture);
        await expect
          .poll(sweep, { timeout: 40_000 })
          .toMatchObject({ phase: "dreamed", agentIds: [coordinator.id] });
        await fixture.waitForGate(reviewGate);
        expect(await state.phase()).toBe("execute");
        expect((await sweep()).phase).toBe("waiting");
        await fixture.release(reviewGate);
        await waitForMemoryReviewCompletion(fixture, "coordinator", reviewCount);
        await waitForDormancyPark(fixture);
        expect(await count(REVIEW)).toBe(reviewCount);
        expect(await count(REMINDER)).toBe(0);
        await expectOneIdleReminder();
        expect((await state.task())?.task).toMatchObject({
          phase: "assess",
          assessMode: "dormant",
        });
        parkedStopEffectIds = (await settleTaskEffects(fixture, ["runtime_stop"])).map(
          (effect) => effect.id,
        );
        await expect
          .poll(async () => (await state.agents()).agents.every((agent) => agent.pid === null))
          .toBe(true);
        await expect(page.getByRole("img", { name: /Dormant/ }).first()).toBeVisible();
      };
      await fixture.program(
        "coordinator",
        script()
          .turn(responds("The first conversation message is answered."))
          .on(DELEGATE, addsWorker({ agentId: "worker", assignments: [ASSIGNMENT] }))
          .on(/\[assignment #\d+ finished\]/, responds("The worker's answer is noted."))
          .on(LONG_IDLE, responds("The idle worker reminder is noted."))
          .on(new RegExp(wakeMarker), responds("The waking conversation message is answered."))
          .on(new RegExp(reopenMarker), responds("The retained conversation has a fresh answer."))
          .on(
            MEMORY_REVIEW,
            awaitsRelease(firstReview, { busy: true, timeoutMs: 120_000 }),
            memoryReviewReply(),
          )
          .on(
            MEMORY_REVIEW,
            awaitsRelease(secondReview, { busy: true, timeoutMs: 120_000 }),
            memoryReviewReply(),
          )
          .build(),
      );
      await fixture.program(
        WORKER,
        script()
          .on(
            ASSIGNMENT,
            finishesAssignment({ outcome: "The delegated answer is complete." }),
            responds("The delegated answer is complete."),
          )
          .on(
            /^Session ending\./,
            awaitsRelease(workerReview, { busy: true, timeoutMs: 120_000 }),
            memoryReviewReply(),
          )
          .build(),
      );
      await fixture.boot();
      let originalSession: string;
      const readCheckpoint = async (name: string) => ({
        checkpoint: name,
        taskState: (await state.task())?.taskState,
        agents: (await state.agents()).agents.map(
          ({ id, pid, sessionId, executionGeneration }) => ({
            id,
            pid,
            sessionId,
            executionGeneration,
          }),
        ),
        incarnationEvidence: await incarnationEvidence(),
        processes: (
          await readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch("coordinator"))
        ).processes,
      });
      const pauseEvidence: Awaited<ReturnType<typeof readCheckpoint>>[] = [];
      const checkpoint = async (name: string) => {
        pauseEvidence.push(await readCheckpoint(name));
      };
      const changeExecution = async (paused: boolean) => {
        await page.getByRole("button", { name: paused ? "Pause" : "Resume", exact: true }).click();
        await expect
          .poll(async () => (await state.task())?.taskState.pausedAt != null)
          .toBe(paused);
        await expect(
          page.getByRole("button", { name: paused ? "Resume" : "Pause", exact: true }),
        ).toBeEnabled();
      };
      const dispatchWake = () =>
        fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
          ...state.owner,
          kinds: ["runtime_spawn", "runtime_wake", "db_repair"],
          limit: 128,
        });
      await test.step("DORM-04-Planless-Start", async () => {
        // The spawn is held at the transport so its brief Starting phase is observable.
        const spawn = required(fixture.runtimeWsProxy, "runtime WS proxy").holdNextCommand(
          "SpawnAgent",
        );
        try {
          await fixture.go();
          await spawn.entered;
          await expect(page.getByTestId("agent-status-line")).toContainText("Starting");
        } finally {
          spawn.release();
        }
        await expect
          .poll(
            async () =>
              (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).length,
          )
          .toBe(1);
        await state.waitForPhase("execute");
        expect((await state.task())?.task).toMatchObject({
          kind: "collab",
          origin: "ui",
          integrationOriginChannelKey: null,
        });
        expect(await fixture.seeded.client.e2e.taskDormancyPolicy.query(state.owner)).toEqual({
          retention: "conversation",
          dormancy: "enabled",
        });
        expect(
          await fixture.seeded.client.e2e.listTaskChannels.query({ taskId: fixture.task.id }),
        ).toEqual([]);
        expect((await state.plans()).plans).toEqual([]);
        await expect(
          page.getByText("The first conversation message is answered.", { exact: true }),
        ).toBeVisible();
        await expect(page.getByTestId("agent-status-line")).not.toContainText("Starting");
        originalSession = (
          await readAgentSession(fixture.fakeAgentDir, fixture.branch("coordinator"))
        ).id;
      });
      await test.step("DORM-04-Idle-Worker-Before-Rest", async () => {
        await sendBehavioralChat(fixture, DELEGATE);
        await completed(`finished] by ${WORKER}: `);
        await expect
          .poll(
            async () => ({
              worker: (await agent(WORKER)).state,
              coordinator: (await agent()).state,
            }),
            { timeout: 40_000 },
          )
          .toEqual({ worker: "idle", coordinator: "idle" });
        const worker = await agent(WORKER);
        expect(worker.pid).not.toBeNull();
        const workerPrompts = () => readAgentPrompts(fixture.fakeAgentDir, fixture.branch(WORKER));
        const assignmentPrompts = await workerPrompts();
        expect(countPromptOccurrences(assignmentPrompts, ASSIGNMENT)).toBe(1);
        await expect
          .poll(
            async () => {
              if ((await count(LONG_IDLE)) > 0) return true;
              const result = await state.ageAndNudgeLongIdleWorkerWhenRuntimeIdle({
                agentId: worker.id,
                ms: 11 * 60 * 1000,
              });
              return result.fired || (await count(LONG_IDLE)) > 0;
            },
            { timeout: 40_000 },
          )
          .toBe(true);
        await completed(LONG_IDLE);
        const reminder = (await prompts()).find((row) => row.promptText?.includes(LONG_IDLE));
        expect(reminder?.promptText).toContain(`- \`${WORKER}\`: idle for `);
        await expect(
          page.getByText("The idle worker reminder is noted.", { exact: true }),
        ).toBeVisible();
        expect(await agent(WORKER)).toMatchObject({
          pid: worker.pid,
          state: "idle",
          dreamingRequestedAt: null,
        });
        expect(await workerPrompts()).toEqual(assignmentPrompts);
        expect(await count(REVIEW)).toBe(0);
        expect(await state.phase()).toBe("execute");
        await expectOneIdleReminder();
      });
      await test.step("DORM-04-Rest-Cycle-Review", async () => {
        expect(await count(REVIEW)).toBe(0);
        const worker = await agent(WORKER);
        await expect
          .poll(() => runDormancyPass(fixture), { timeout: 40_000 })
          .toMatchObject({ phase: "dreamed", agentIds: [worker.id] });
        await fixture.waitForGate(workerReview);
        expect(await count(REVIEW)).toBe(0);
        expect((await runDormancyPass(fixture)).phase).toBe("waiting");
        await fixture.release(workerReview);
        await waitForMemoryReviewCompletion(fixture, WORKER);
        await park(1, firstReview);
      });
      await test.step("DORM-04-Dormant-Pause-Without-Demand", async () => {
        const before = await prompts();
        const originalIncarnation = await incarnationEvidence();
        expect(originalIncarnation).not.toEqual([]);
        expect(
          originalIncarnation.every(
            (attempt) => attempt.incarnationId !== null && attempt.state === "dead",
          ),
        ).toBe(true);
        const original = await agent();
        await checkpoint("parked");
        await changeExecution(true);
        expect((await state.task())?.taskState).toMatchObject({
          phase: "assess",
          assessMode: "dormant",
        });
        expect((await runDormancyPass(fixture)).phase).toBe("skipped");
        await dispatchWake();
        expect(await prompts()).toEqual(before);
        await checkpoint("paused without demand");
        await changeExecution(false);
        await dispatchWake();
        expect((await state.task())?.taskState).toMatchObject({
          phase: "assess",
          assessMode: "dormant",
          pausedAt: null,
        });
        expect(await agent()).toMatchObject({
          pid: null,
          sessionId: originalSession,
          executionGeneration: original.executionGeneration,
        });
        expect(await incarnationEvidence()).toEqual(originalIncarnation);
        expect(await prompts()).toEqual(before);
        expect(
          (await readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch("coordinator")))
            .processes,
        ).toHaveLength(1);
        await checkpoint("resumed without invented process");
      });
      await test.step("DORM-04-Paused-Chat-Is-Retained", async () => {
        await changeExecution(true);
        const before = await prompts();
        const accepted = await sendBehavioralChat(fixture, wakeMarker);
        expect(accepted).toMatchObject({
          ok: true,
          commandOutcome: {
            kind: "sendCoordinatorInput",
            replayed: false,
            eventId: expect.any(String),
          },
        });
        await expect(page.getByText(wakeMarker, { exact: true })).toBeVisible();
        await dispatchWake();
        expect((await runDormancyPass(fixture)).phase).toBe("skipped");
        expect((await state.agents()).pendingInputs).toContainEqual(
          expect.objectContaining({
            targetAgentId: (await agent()).id,
            kind: "user_chat",
            claimed: false,
          }),
        );
        expect((await state.task())?.taskState).toMatchObject({
          phase: "assess",
          assessMode: "dormant",
        });
        expect((await state.task())?.taskState.pausedAt).not.toBeNull();
        expect((await state.agents()).agents.every((agent) => agent.pid === null)).toBe(true);
        expect(await prompts()).toEqual(before);
        expect(await count(wakeMarker)).toBe(0);
        expect(
          (await readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch("coordinator")))
            .processes,
        ).toHaveLength(1);
        await checkpoint("chat accepted while paused; no delivery or process");
      });
      await test.step("DORM-04-Chat-Wake", async () => {
        await changeExecution(false);
        await completed(wakeMarker);
        await state.waitForPhase("execute");
        expect(
          (await readAgentSession(fixture.fakeAgentDir, fixture.branch("coordinator"))).id,
        ).toBe(originalSession);
        const history = await readAgentSessionHistory(
          fixture.fakeAgentDir,
          fixture.branch("coordinator"),
        );
        expect(history.createdIds).toEqual([originalSession]);
        expect(history.processes).toHaveLength(2);
        expect(history.processes[1]).toMatchObject({ postCount: 0, resumedIds: [originalSession] });
        expect(await count(wakeMarker)).toBe(1);
        await expectOneIdleReminder();
        expect((await prompts()).filter((row) => row.promptText === "continue")).toEqual([]);
        await checkpoint("buffered chat owns one canonical retained-session wake");
        const proofPath = testInfo.outputPath("dorm-04-pause-proof.json");
        await writeFile(
          proofPath,
          JSON.stringify(
            {
              checkpoints: pauseEvidence,
              wakePromptCount: await count(wakeMarker),
              processAudit: (
                await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"))
              )
                .filter((row) => row.path === "/process/exit" || row.path === "/process/start")
                .map(({ pid, sequence, path, exitCode, signal }) => ({
                  pid,
                  sequence,
                  path,
                  exitCode,
                  signal,
                })),
            },
            null,
            2,
          ),
        );
        await testInfo.attach("DORM-04 dormant pause retained-session proof", {
          path: proofPath,
          contentType: "application/json",
        });
        await expect(
          page.getByText("The waking conversation message is answered.", { exact: true }),
        ).toBeVisible();
      });
      await test.step("DORM-04-Next-Cycle-Review", async () => {
        await park(2, secondReview);
      });
      await test.step("DORM-04-Retention-Reap", async () => {
        const expiredAgents = (await state.agents()).agents.filter(
          (row) => row.runtimeId === fixture.runtimeId,
        );
        expect(expiredAgents.map((row) => row.wireName).sort()).toEqual(
          [WORKER, "coordinator"].sort(),
        );
        const scratch = expiredAgents.map((row) => row.worktreePath).filter(Boolean);
        expect(scratch).not.toHaveLength(0);
        const conversation = join(fixture.fakeAgentDir, "sessions", `${originalSession}.json`);
        await fixture.shutdownRuntime();
        const parkedAt = (await state.task())?.task.phaseChangedAt;
        if (!parkedAt) throw new Error("Conversation park timestamp missing");
        const now = new Date(new Date(parkedAt).getTime() + 91 * 86_400_000).toISOString();
        const outcome = await fixture.seeded.client.e2e.runConversationRetention.mutate({
          ...state.owner,
          now,
        });
        expect(outcome).toMatchObject({ claimed: true, reaped: true });
        const drain = await fixture.seeded.client.e2e.runConversationRetention.mutate({
          ...state.owner,
          now,
        });
        expect(drain.reaped).toBe(false);
        if (drain.claimed)
          expect(
            await fixture.seeded.client.e2e.runConversationRetention.mutate({
              ...state.owner,
              now,
            }),
          ).toMatchObject({ claimed: false, reaped: false });
        await state.waitForPhase("closed");
        expect((await state.task())?.task.closure).toEqual({
          outcome: "success",
          cause: "conversation",
        });
        const { remaining } = await fixture.seeded.client.e2e.settleTaskAgentDataRemovals.mutate({
          ...state.owner,
          observe: true,
        });
        expect(remaining).toHaveLength(expiredAgents.length);
        for (const row of expiredAgents) {
          expect(remaining).toContainEqual(
            expect.objectContaining({
              agentId: row.id,
              runtimeId: fixture.runtimeId,
              scope: "agent",
            }),
          );
        }
        for (const path of scratch) expect((await stat(path)).isDirectory()).toBe(true);
        expect((await stat(conversation)).isFile()).toBe(true);
        await fixture.restartRuntime();
        await settleAgentDataRemovals(fixture);
        await settleTaskEffects(fixture, ["task_data_purge"]);
        await expectRemovedPaths(scratch);
        await expectConversationDeleted(conversation);
        expect((await agent()).sessionId).toBeNull();
        expect(await count(REVIEW)).toBe(2);
        await expectOneIdleReminder();
      });
      await test.step("DORM-04-Reopen", async () => {
        await sendBehavioralChat(fixture, reopenMarker);
        await completed(reopenMarker);
        await state.waitForPhase("execute");
        const session = await readAgentSession(fixture.fakeAgentDir, fixture.branch("coordinator"));
        expect(session.id).not.toBe(originalSession);
        const history = await readAgentSessionHistory(
          fixture.fakeAgentDir,
          fixture.branch("coordinator"),
        );
        expect(history.createdIds).toEqual([originalSession, session.id]);
        expect(history.processes).toHaveLength(3);
        expect(history.processes[2]).toMatchObject({
          postCount: 1,
          createdIds: [session.id],
          resumedIds: [],
        });
        expect(await count(reopenMarker)).toBe(1);
        await expect(
          page.getByText("The retained conversation has a fresh answer.", { exact: true }),
        ).toBeVisible();
        expect(await count(REVIEW)).toBe(2);
        expect(await count(REMINDER)).toBe(0);
        await expectOneIdleReminder();
        await assertScriptedTurns(fixture, ["coordinator", WORKER]);
      });
      await test.step("DORM-04-Member-Close-Keeps-Scratch", async () => {
        const { client } = fixture.seeded;
        const coordinator = await agent();
        expect(coordinator.worktreePath).not.toBe("");
        const marker = join(coordinator.worktreePath, "retained-note.txt");
        await writeFile(marker, "A kept scratch workspace retains its files.");
        const action = required(
          (await client.task.actions.query(state.owner))?.availableActions.find(
            (action) => action.kind === "close_conversation",
          ),
          "Close conversation action",
        );
        await client.task.closeConversation.mutate({
          ...state.owner,
          commandId: crypto.randomUUID(),
          action,
        });
        await state.waitForPhase("closed");
        await settleTaskEffects(fixture, ["runtime_stop"]);
        await expect.poll(async () => (await agent()).pid).toBeNull();
        const { remaining } = await client.e2e.settleTaskAgentDataRemovals.mutate({
          ...state.owner,
          observe: true,
        });
        expect(remaining.map((row) => row.agentId)).not.toContain(coordinator.id);
        await settleAgentDataRemovals(fixture);
        expect(await readFile(marker, "utf8")).toBe("A kept scratch workspace retains its files.");
        expect((await agent()).sessionId).toBe(coordinator.sessionId);
      });
    },
  );
});
