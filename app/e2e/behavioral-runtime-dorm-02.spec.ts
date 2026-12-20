import { behavioralReview } from "./helpers/behavioral-review";
// Covers DORM-02.
import { expect, test } from "@playwright/test";
import { DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS } from "@/server/engine/idle-agent-rest";
import { expectTaskStateRow } from "./helpers/sidebar";
import type { CommandOutcome } from "@/lib/browser-command";
import {
  addsWorker,
  assigns,
  awaitsRelease,
  callsTool,
  countPromptOccurrences,
  finishesAssignment,
  readAgentPrompts,
  readAgentSession,
  readAgentSessionHistory,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import {
  runDormancyPass,
  sendBehavioralChat,
  settleTaskEffects,
  waitForDormancyPark,
  waitForMemoryReviewCompletion,
} from "./helpers/behavioral-dormancy";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { MEMORY_REVIEW, memoryReviewReply, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const WORKER = "worker_2";
const FIRST = "DORM-02-first-worker-assignment";
const SECOND = "DORM-02-second-worker-assignment";
const BURST = ["DORM-02-wake-alpha", "DORM-02-wake-beta"] as const;
const STALE = "DORM-02-stale-incomplete-todos-reminder";
const CHAT_WAKE = "DORM-02-chat-after-stale-reminder";
const REVIEW = "Session ending.";

test("DORM-02 Answer task rests and wakes while parked", async ({ page }, info) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      scenario: (unique) => {
        const scenario = behavioralScenario(unique);
        required(scenario.tasks[0], "Task").requirePlanApproval = false;
        required(
          scenario.roles.find((role) => role.name === "Coordinator"),
          "Coordinator role",
        ).systemPrompt = "UNC_E2E_FAKE_AGENT_BRANCH=coordinator\nCoordinate the scripted task.";
        scenario.roles.push({
          name: "Worker",
          description: "Answers delegated questions",
          systemPrompt: `UNC_E2E_FAKE_AGENT_BRANCH=${WORKER}\nComplete each scripted assignment.`,
          adapter: "opencode",
          model: "fake/scripted",
        });
        scenario.workflow.roleNames.push("Worker");
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const replan = fixture.gate("dorm-02-replan");
      const inspectRest = fixture.gate("dorm-02-inspect-rest");
      const reassign = fixture.gate("dorm-02-reassign");
      const coordinatorIdle = fixture.gate("dorm-02-coordinator-idle");
      const workerReview = fixture.gate("dorm-02-worker-review");
      const prompts = (handle?: string) =>
        readAgentPrompts(
          fixture.fakeAgentDir,
          handle === undefined ? undefined : fixture.branch(handle),
        );
      const agent = async (wireName: string) =>
        required(
          (await state.agents()).agents.find((row) => row.wireName === wireName),
          wireName,
        );
      const attempt = async (attemptId: string) =>
        required(
          (
            await fixture.seeded.client.task.agentCommandAttempts.query({
              ...state.owner,
              attemptIds: [attemptId],
            })
          )[0],
          `Agent command attempt ${attemptId}`,
        );
      const sweep = () => runDormancyPass(fixture);
      const dispatch = (kinds: ("runtime_stop" | "runtime_wake" | "db_repair")[]) =>
        fixture.seeded.client.e2e.dispatchTaskEffects.mutate({ ...state.owner, kinds });
      const park = async () => {
        await waitForDormancyPark(fixture);
        expect((await state.task())?.taskState).toMatchObject({
          phase: "assess",
          assessMode: "dormant",
          outcome: null,
        });
        await expectTaskStateRow(page, "Review", "Dormant");
      };
      await fixture.program(
        "coordinator",
        script()
          .turn(submitsPlan("# Plan\n\nAsk the worker twice and retain the answer conversation."))
          .on(
            PLAN_APPROVED,
            addsWorker({ agentId: "worker", assignments: [FIRST] }),
            awaitsRelease(inspectRest, { busy: true, timeoutMs: 120_000 }),
            callsTool("list_agents", {}, { saveAs: "restingAgents" }),
            awaitsRelease(reassign, { busy: true, timeoutMs: 120_000 }),
            assigns({ worker: "workers.worker[0]", content: SECOND }),
            awaitsRelease(coordinatorIdle, { busy: true, timeoutMs: 120_000 }),
            responds("Both delegated answers are complete. Waiting for the user."),
          )
          .on(
            /^The current plan was rejected/,
            awaitsRelease(replan, { timeoutMs: 120_000 }),
            submitsPlan("# Revised Plan\n\nRetain both worker answers and complete when asked."),
          )
          .on(PLAN_APPROVED, responds("Replacement Plan released; waiting for the user."))
          .onEach(/\[assignment #\d+ finished\]/, responds("Worker answer received."))
          .onEach(MEMORY_REVIEW, memoryReviewReply())
          .onEach(/DORM-02-wake-(?:alpha|beta)/, responds("Wake message received."))
          .on(CHAT_WAKE, responds("Chat after rest received."))
          .build(),
      );
      await fixture.program(
        WORKER,
        script()
          .on(
            FIRST,
            finishesAssignment({ outcome: "First answer is complete." }),
            responds("First answer complete."),
          )
          .on(
            SECOND,
            finishesAssignment({ outcome: "Second answer is complete." }),
            responds("Second answer complete."),
          )
          .on(
            /Session ending\./,
            awaitsRelease(workerReview, { busy: true, timeoutMs: 120_000 }),
            memoryReviewReply(),
          )
          .build(),
      );
      try {
        await fixture.boot();
        const [started] = await Promise.all([
          page.waitForResponse((response) =>
            new URL(response.url()).pathname
              .split(",")
              .some((path) => path.endsWith("task.startTask")),
          ),
          fixture.go(),
        ]);
        const startResponses = (await started.json()) as {
          result?: { data?: { json?: { commandOutcome?: CommandOutcome } } };
        }[];
        const coordinatorAttemptId = required(
          startResponses.find(
            (response) => response.result?.data?.json?.commandOutcome?.kind === "startTask",
          )?.result?.data?.json?.commandOutcome?.attemptId,
          "Coordinator start attempt",
        );
        await fixture.waitForGate(inspectRest);
        await observer.waitForTurn(WORKER, FIRST);
        await expect.poll(async () => (await agent(WORKER)).state).toBe("idle");
        const coordinator = await agent("coordinator");
        const coordinatorIncarnation = required(
          (await attempt(coordinatorAttemptId)).currentIncarnationId,
          "Coordinator incarnation",
        );
        const worker = await agent(WORKER);
        const workerSession = required(worker.sessionId, "Worker session");
        const coordinatorSession = required(coordinator.sessionId, "Coordinator session");
        const cycle = required(await state.task(), "Task").taskState.cycle;
        await test.step("DORM-02-Idle-Rest", async () => {
          const before = await prompts("coordinator");
          const stopped = await fixture.seeded.client.e2e.runIdleRestPass.mutate({
            projectId: fixture.seeded.projectId,
            agentId: worker.id,
            idleNow: new Date(
              Date.now() + (DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS + 1) * 1_000,
            ).toISOString(),
          });
          expect(stopped).toMatchObject({ parked: true, reason: "parked" });
          expect(stopped.effectIds).toHaveLength(1);
          const stopAttemptId = required(stopped.effectIds[0], "Idle rest stop attempt");
          const workerIncarnation = required(
            (await attempt(stopAttemptId)).incarnationId,
            "Worker stop incarnation",
          );
          await dispatch(["runtime_stop"]);
          await expect.poll(async () => (await agent(WORKER)).pid).toBeNull();
          await expect
            .poll(() => attempt(stopAttemptId))
            .toMatchObject({
              attemptId: stopAttemptId,
              incarnationId: workerIncarnation,
              currentIncarnationId: workerIncarnation,
              state: "dead",
              agentLive: false,
            });
          await fixture.release(inspectRest);
          await fixture.waitForGate(reassign);
          const bag = (
            await readAgentSession<{
              restingAgents: { agents: { agent_id: string; state: string }[] };
            }>(fixture.fakeAgentDir, fixture.branch("coordinator"))
          ).bag;
          expect(bag.restingAgents.agents).toContainEqual(
            expect.objectContaining({
              agent_id: WORKER,
              state: "idle",
            }),
          );
          expect(await agent("coordinator")).toMatchObject({
            pid: coordinator.pid,
            sessionId: coordinatorSession,
          });
          expect(await attempt(coordinatorAttemptId)).toMatchObject({
            incarnationId: coordinatorIncarnation,
            currentIncarnationId: coordinatorIncarnation,
            state: "live",
            agentLive: true,
          });
          expect(await prompts("coordinator")).toEqual(before);
        });
        await test.step("DORM-02-Rest-Wake-Same-Session", async () => {
          await fixture.release(reassign);
          await fixture.waitForGate(coordinatorIdle);
          await observer.waitForTurn(WORKER, SECOND);
          await expect.poll(async () => (await agent(WORKER)).state).toBe("idle");
          expect((await agent(WORKER)).pid).not.toBe(worker.pid);
          const history = await readAgentSessionHistory(
            fixture.fakeAgentDir,
            fixture.branch(WORKER),
          );
          expect(history.createdIds).toEqual([workerSession]);
          expect(history.resumedIds).toEqual([workerSession]);
          expect(history.processes).toHaveLength(2);
          expect(history.processes[1]).toMatchObject({ postCount: 0, resumedIds: [workerSession] });
          expect(countPromptOccurrences(await prompts(WORKER), SECOND)).toBe(1);
        });
        await test.step("DORM-02-Workers-Review-First", async () => {
          await fixture.release(coordinatorIdle);
          await observer.waitForTurn("coordinator", PLAN_APPROVED);
          await expect.poll(async () => (await agent("coordinator")).state).toBe("idle");
          await expect.poll(sweep, { timeout: 40_000 }).toMatchObject({
            phase: "dreamed",
            agentIds: [worker.id],
          });
          await observer.waitForPrompt(WORKER, /Session ending\./);
          await fixture.waitForGate(workerReview);
          expect(countPromptOccurrences(await prompts("coordinator"), REVIEW)).toBe(0);
          expect((await sweep()).phase).toBe("waiting");
          await fixture.release(workerReview);
          await waitForMemoryReviewCompletion(fixture, WORKER);
          await expect.poll(sweep, { timeout: 40_000 }).toMatchObject({
            phase: "dreamed",
            agentIds: [coordinator.id],
          });
          await observer.waitForPrompt("coordinator", MEMORY_REVIEW);
          await waitForMemoryReviewCompletion(fixture);
          await park();
        });
        await test.step("DORM-02-Burst-Wake", async () => {
          // The stop may settle before chat arrives. Both interleavings must resume once.
          await Promise.all(BURST.map((text) => sendBehavioralChat(fixture, text)));
          await dispatch(["runtime_stop", "db_repair", "runtime_wake"]);
          await expect
            .poll(
              async () => {
                await dispatch(["db_repair", "runtime_wake"]);
                return (await state.task())?.taskState.phase;
              },
              { timeout: 40_000 },
            )
            .toBe("execute");
          for (const marker of BURST) await observer.waitForTurn("coordinator", marker);
          const history = await readAgentSessionHistory(
            fixture.fakeAgentDir,
            fixture.branch("coordinator"),
          );
          expect(history.createdIds).toEqual([coordinatorSession]);
          expect(history.resumedIds).toEqual([coordinatorSession]);
          expect(history.processes).toHaveLength(2);
          expect(history.processes[1]).toMatchObject({
            postCount: 0,
            resumedIds: [coordinatorSession],
          });
          const delivered = await prompts("coordinator");
          for (const marker of BURST) expect(countPromptOccurrences(delivered, marker)).toBe(1);
          expect((await agent("coordinator")).pid).not.toBe(coordinator.pid);
          expect((await state.task())?.taskState.cycle).toBe(cycle);
          await expect.poll(async () => (await agent(WORKER)).pid).toBeNull();
        });
        await test.step("DORM-02-No-Second-Review", async () => {
          await expect.poll(async () => (await agent("coordinator")).state).toBe("idle");
          await park();
          await dispatch(["runtime_stop"]);
          await expect
            .poll(async () => (await state.agents()).agents.every((row) => row.pid === null))
            .toBe(true);
          expect(countPromptOccurrences(await prompts("coordinator"), REVIEW)).toBe(1);
        });
        await test.step("DORM-02-Stale-Reminder-Stays-Parked", async () => {
          const parked = required(await state.task(), "Dormant task").taskState;
          expect(parked).toMatchObject({ phase: "assess", assessMode: "dormant" });
          const parks = await fixture.seeded.client.e2e.taskLifecycleEvents.query({
            ...state.owner,
            eventType: "TaskBecameDormant",
          });
          const parkEvent = required(parks.at(-1), "Current park event");
          // The burst wake can supersede an earlier park stop. This reminder
          // must be injected only after the current park's own stops succeed.
          const parkStops = await settleTaskEffects(
            fixture,
            ["runtime_stop"],
            `lifecycle:${parkEvent.id}`,
          );
          const parkedAgent = await agent("coordinator");
          expect(parkStops.filter((stop) => stop.target === String(parkedAgent.id))).toHaveLength(
            1,
          );
          const sessionHistory = () =>
            readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch("coordinator"));
          const before = await sessionHistory();
          const promptsBefore = await prompts("coordinator");
          const staged = await fixture.seeded.client.e2e.stagePendingSystemInput.mutate({
            ...state.owner,
            kind: "incomplete_todos_nudge",
            text: STALE,
          });
          expect(staged).toMatchObject({
            kind: "incomplete_todos_nudge",
            targetAgentId: coordinator.id,
            claimed: false,
          });
          await expect
            .poll(async () =>
              (await state.agents()).pendingInputs.some((row) => row.id === staged.id),
            )
            .toBe(false);
          await dispatch(["db_repair", "runtime_wake"]);
          expect((await state.task())?.taskState).toMatchObject({
            phase: "assess",
            assessMode: "dormant",
            phaseChangedAt: parked.phaseChangedAt,
            cycle: parked.cycle,
          });
          expect(await agent("coordinator")).toMatchObject({
            pid: null,
            sessionId: coordinatorSession,
            executionGeneration: parkedAgent.executionGeneration,
          });
          expect(await sessionHistory()).toEqual(before);
          expect(await prompts("coordinator")).toEqual(promptsBefore);
          expect(countPromptOccurrences(await prompts("coordinator"), STALE)).toBe(0);

          await sendBehavioralChat(fixture, CHAT_WAKE);
          await dispatch(["db_repair", "runtime_wake"]);
          await state.waitForPhase("execute");
          await observer.waitForTurn("coordinator", CHAT_WAKE);
          const after = await sessionHistory();
          expect(after.createdIds).toEqual(before.createdIds);
          expect(after.processes).toHaveLength(before.processes.length + 1);
          expect(after.processes.at(-1)).toMatchObject({
            postCount: 0,
            resumedIds: [coordinatorSession],
          });
          const delivered = await prompts("coordinator");
          expect(countPromptOccurrences(delivered, CHAT_WAKE)).toBe(1);
          expect(countPromptOccurrences(delivered, STALE)).toBe(0);
          await expect.poll(async () => (await agent("coordinator")).state).toBe("idle");
          await park();
          await dispatch(["runtime_stop"]);
          await expect.poll(async () => (await agent("coordinator")).pid).toBeNull();
          expect(countPromptOccurrences(await prompts("coordinator"), REVIEW)).toBe(1);
        });
        await test.step("DORM-02-Replan-While-Parked", async () => {
          await behavioralReview(fixture).requestReplanning(
            "Retain the answers and revise the completion boundary.",
          );
          await fixture.waitForGate(replan);
          expect((await state.task())?.taskState).toMatchObject({ phase: "plan", cycle });
          expect((await agent("coordinator")).sessionId).toBe(coordinatorSession);
          await fixture.release(replan);
          await state.waitForPhase("execute");
          await observer.waitForTurn("coordinator", /^The current plan was rejected/);
          await expect.poll(async () => (await agent("coordinator")).state).toBe("idle");
          await park();
          await dispatch(["runtime_stop"]);
          await expect.poll(async () => (await agent("coordinator")).pid).toBeNull();
          expect(countPromptOccurrences(await prompts("coordinator"), REVIEW)).toBe(1);
        });
        await assertScriptedTurns(fixture, ["coordinator", WORKER]);
      } finally {
        observer.dispose();
      }
    },
  );
});
