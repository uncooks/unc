// Covers ERR-06, ERR-09 and ERR-10.
import { existsSync } from "node:fs";
import { expect, test } from "@playwright/test";
import superjson from "superjson";
import type { UiEventWire } from "../src/lib/ui-event-wire";
import {
  addsWorker,
  asksUser,
  awaitsRelease,
  configureAgentStartupFailure,
  crashes,
  finishesAssignment,
  readAgentAudit,
  readAgentPrompts,
  readAgentSessionHistory,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { agentMenuAction, errorEvidence, errorScenario } from "./helpers/behavioral-errors";
import { PLAN_APPROVED, WORK_IN_PROGRESS_NUDGE } from "./helpers/behavioral-programs";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { required } from "./helpers/behavioral-result-cases";
import { readTaskEventRows } from "./helpers/client-db";

const WORKER = "dev_2";
const ASSIGNMENT = "err-06-worker-assignment";
const QUESTION = "err-06-question-before-exit";

/** A code task on the fixture GitLab repository, so the coordinator's first start clones. */
function codeErrorScenario(unique: string, provider: Parameters<typeof behavioralScenario>[1]) {
  const scenario = errorScenario(unique);
  scenario.repo = behavioralScenario(unique, provider).repo;
  const task = scenario.tasks[0];
  if (!task) throw new Error("Task missing");
  task.deliverable = "code";
  return scenario;
}

function startedCoordinator(reply: string) {
  return script()
    .turn(responds(reply))
    .onEach(WORK_IN_PROGRESS_NUDGE, responds("Waiting for the next recovery action."))
    .build();
}

test("ERR-06 Spawn failure and coordinator loss", async ({ page }, info) => {
  test.setTimeout(300_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: codeErrorScenario,
    },
    async (fixture) => {
      const evidence = errorEvidence(fixture);
      const { client, projectId } = fixture.seeded;
      const owner = evidence.state.owner;
      await client.project.update.mutate({ id: projectId, memoryEnabled: false });
      const exit = fixture.gate("err-06-exit");
      const signal = fixture.gate("err-06-signal");
      const events = async () =>
        (await readTaskEventRows(page))
          .filter((row) => row.taskId === fixture.task.id)
          .map((row) => superjson.parse<UiEventWire>(row.value));
      const failedTask = async () => {
        await evidence.state.waitForPhase("closed");
        expect((await evidence.state.task())?.taskState).toMatchObject({
          outcome: "error",
          closure: { outcome: "error", cause: "agent_exit" },
        });
      };
      const assertExit = async (expected: { exitCode: number | null; signal: string | null }) => {
        await expect
          .poll(
            async () =>
              (await events())
                .filter((event) => event.payload.type === "AgentExited")
                .map((event) => event.payload),
            { timeout: 40_000 },
          )
          .toContainEqual(
            expect.objectContaining({
              type: "AgentExited",
              exitReason: "error",
              ...expected,
              exitCode: expected.exitCode === null ? null : String(expected.exitCode),
            }),
          );
        expect(
          (await events()).filter(
            (event) =>
              event.payload.type === "AgentStateChanged" && event.payload.errorType === "network",
          ),
        ).toEqual([]);
        expect((await evidence.agent()).lastErrorKind).toBeNull();
      };
      await fixture.program(
        "coordinator",
        script()
          .turn(submitsPlan("# Plan\n\nExercise startup and process loss."))
          .on(
            PLAN_APPROVED,
            addsWorker({ agentId: "dev", assignments: [ASSIGNMENT] }),
            responds("Assigned."),
          )
          .on(/Worker dev_2 failed to start:/, responds("Worker startup failure recorded."))
          .on(
            "err-06-ask-and-exit",
            asksUser({ content: QUESTION }),
            crashes({ gate: exit, exitCode: 23 }),
          )
          .on("continue", responds("Coordinator resumed."))
          .on(
            "err-06-kill-signal",
            awaitsRelease(signal, { busy: true, timeoutMs: 120_000 }),
            crashes({ signal: "SIGKILL" }),
          )
          .onEach(WORK_IN_PROGRESS_NUDGE, responds("Waiting for the next recovery action."))
          .build(),
      );
      await fixture.program(
        WORKER,
        script()
          .turn(finishesAssignment({ outcome: "err-06-worker-done" }), responds("Done."))
          .onEach(/Session ending\./, responds("Review complete."))
          .build(),
      );
      await configureAgentStartupFailure(fixture.fakeAgentDir, fixture.branch(WORKER), {
        count: 1,
        exitCode: 23,
      });
      await fixture.boot();
      await fixture.go();
      await evidence.state.waitForPhase("execute");
      let workerId = 0;
      await test.step("ERR-06-Worker-Spawn-Failed", async () => {
        await expect
          .poll(
            async () =>
              (await evidence.state.agents()).agents.find((agent) => agent.wireName === WORKER),
            { timeout: 60_000 },
          )
          .toMatchObject({ state: "errored", pid: null });
        workerId = (await evidence.agent(WORKER)).id;
        await page
          .getByTestId(`sidebar-agent-row-${String(workerId)}`)
          .getByRole("button")
          .first()
          .click();
        await expect(page.getByText(/Agent failed to start:/).first()).toBeVisible();
        await page
          .getByTestId(`sidebar-agent-row-${String((await evidence.agent()).id)}`)
          .getByRole("button")
          .first()
          .click();
        await expect
          .poll(
            async () =>
              (await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator"))).filter(
                (row) => (row.promptText ?? "").includes("Worker dev_2 failed to start:"),
              ).length,
          )
          .toBe(1);
        expect((await client.task.todoSlice.query(owner)).todos).toContainEqual(
          expect.objectContaining({ kind: "assignment", completed: false, content: ASSIGNMENT }),
        );
        expect(await readAgentPrompts(fixture.fakeAgentDir, fixture.branch(WORKER))).toEqual([]);
        await evidence.health("degraded");
      });
      await test.step("ERR-06-Start-Launches", async () => {
        await agentMenuAction(page, workerId, "Start agent");
        await expect
          .poll(
            async () =>
              (await client.task.todoSlice.query(owner)).todos.find(
                (todo) => todo.content === ASSIGNMENT,
              )?.completed,
            { timeout: 40_000 },
          )
          .toBe(true);
        await evidence.idle(WORKER);
        expect((await evidence.agent(WORKER)).pid).not.toBeNull();
        expect(await evidence.promptCount(ASSIGNMENT, WORKER)).toBe(1);
        await evidence.health("healthy");
      });
      const coordinator = await evidence.agent();
      const workerBeforeLoss = await evidence.agent(WORKER);
      if (!coordinator.worktreePath || !workerBeforeLoss.worktreePath)
        throw new Error("Expected both repository worktrees before process loss");
      const worktrees = [coordinator.worktreePath, workerBeforeLoss.worktreePath];
      await sendBehavioralChat(fixture, "err-06-ask-and-exit");
      await fixture.waitForGate(exit);
      await expect
        .poll(
          async () =>
            (await client.task.todoSlice.query(owner)).todos.find((todo) =>
              todo.content.includes(QUESTION),
            )?.completed,
        )
        .toBe(false);
      await test.step("ERR-06-Coordinator-Loss", async () => {
        await fixture.release(exit);
        await failedTask();
        await assertExit({ exitCode: 23, signal: null });
        await expect(page.getByText("Agent exited (exit code 23)").first()).toBeVisible();
        await expect
          .poll(async () =>
            (await client.task.todoSlice.query(owner)).todos.find((todo) =>
              todo.content.includes(QUESTION),
            ),
          )
          .toMatchObject({
            completed: true,
            resolution: "Task closed before a response was received.",
          });
        await expect
          .poll(async () => (await evidence.agent(WORKER)).pid, { timeout: 40_000 })
          .toBeNull();
      });
      await test.step("ERR-06-Start-Revives", async () => {
        await agentMenuAction(page, coordinator.id, "Start agent");
        await evidence.state.waitForPhase("execute");
        await expect
          .poll(async () => (await evidence.agent()).pid, { timeout: 40_000 })
          .not.toBeNull();
        await expect
          .poll(
            async () =>
              (await readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch("coordinator")))
                .resumedIds.length,
            { timeout: 40_000 },
          )
          .toBe(1);
        await evidence.resumed();
        expect((await evidence.agent()).sessionId).toBe(coordinator.sessionId);
        await evidence.idle();
      });
      await test.step("ERR-06-Signal-Loss", async () => {
        await sendBehavioralChat(fixture, "err-06-kill-signal");
        await fixture.waitForGate(signal);
        await expect.poll(async () => (await evidence.agent()).state).toBe("working");
        await fixture.release(signal);
        await failedTask();
        await assertExit({ exitCode: null, signal: "SIGKILL" });
        await expect(page.getByText("Agent exited (signal SIGKILL)").first()).toBeVisible();
      });
      await test.step("ERR-06-Archive-Ends", async () => {
        const action = (await client.task.actions.query(owner))?.availableActions.find(
          (action) => action.kind === "archive_failure",
        );
        if (!action) throw new Error("Archive action missing");
        await client.task.archiveFailure.mutate({
          projectId,
          id: fixture.task.id,
          commandId: crypto.randomUUID(),
          action,
        });
        await expect
          .poll(() => worktrees.map((path) => existsSync(path)), { timeout: 40_000 })
          .toEqual([false, false]);
        expect((await evidence.state.agents()).agents).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: coordinator.id, state: "unknown", pid: null }),
            expect.objectContaining({ id: workerId, state: "unknown", pid: null }),
          ]),
        );
        const before = await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"));
        await expect(
          client.task.respawnAgent.mutate({
            ...owner,
            agentId: coordinator.id,
            commandId: crypto.randomUUID(),
          }),
        ).rejects.toThrow(/archived|retired/i);
        expect(await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"))).toEqual(
          before,
        );
      });
    },
  );
});

test("ERR-09 Transient start failure shows the next retry time", async ({ page }, info) => {
  test.setTimeout(240_000);
  await withBehavioralRuntime(
    page,
    info,
    { fakeGitLab: true, scenario: codeErrorScenario },
    async (fixture) => {
      const evidence = errorEvidence(fixture);
      const { client, projectId } = fixture.seeded;
      const provider = required(fixture.provider, "GitLab provider");
      const starts = () =>
        client.e2e.runtimeStartEffects.query({ projectId, taskId: fixture.task.id });
      await client.project.update.mutate({ id: projectId, memoryEnabled: false });
      await fixture.program("coordinator", startedCoordinator("err-09-started"));
      await fixture.boot();
      // One upload-pack request per runtime clone attempt: four exhaust its in-process retries.
      provider.failNextUploadPacks(4);
      await fixture.go();
      await test.step("ERR-09-Retry-Time-Visible", async () => {
        await expect
          .poll(async () => (await starts()).spawnFailures, { timeout: 60_000 })
          .toEqual([
            expect.objectContaining({ errorClass: "transient", retryAt: expect.any(String) }),
          ]);
        const { effects, spawnFailures } = await starts();
        const spawn = effects.find((effect) => effect.effectKind === "runtime_spawn");
        expect(spawn).toMatchObject({ transientRetries: 1, state: "pending" });
        const retryAt = required(spawn, "first-start spawn effect").availableAt;
        expect(spawnFailures[0]?.retryAt).toBe(retryAt);
        const retry = page.getByTestId("agent-status-line").getByTestId("spawn-retry");
        await expect(retry).toHaveAttribute("data-retry-at", retryAt);
        await expect(retry).toContainText(/^Retrying at .+ · \S+/);
        expect(
          provider.faultRequests.filter((request) => request.fault === "upload-pack-unavailable"),
        ).toHaveLength(4);
      });
      await test.step("ERR-09-Retry-Launches", async () => {
        await expect
          .poll(async () => (await evidence.agent()).pid, { timeout: 60_000 })
          .not.toBeNull();
        await expect(page.getByText("err-09-started", { exact: true })).toBeVisible();
        await expect(page.getByTestId("spawn-retry")).toHaveCount(0);
        expect((await starts()).effects.find((e) => e.effectKind === "runtime_spawn")?.state).toBe(
          "succeeded",
        );
      });
    },
  );
});

test("ERR-10 Graceful restart during a start retries it uncharged", async ({ page }, info) => {
  test.setTimeout(240_000);
  await withBehavioralRuntime(
    page,
    info,
    { fakeGitLab: true, scenario: codeErrorScenario },
    async (fixture) => {
      const evidence = errorEvidence(fixture);
      const { client, projectId } = fixture.seeded;
      const provider = required(fixture.provider, "GitLab provider");
      const starts = () =>
        client.e2e.runtimeStartEffects.query({ projectId, taskId: fixture.task.id });
      await client.project.update.mutate({ id: projectId, memoryEnabled: false });
      await fixture.program("coordinator", startedCoordinator("err-10-started"));
      await fixture.boot();
      const upload = provider.holdNextUploadPack();
      let restartedAt = 0;
      try {
        await fixture.go();
        await upload.entered;
        await test.step("ERR-10-Shutdown-Cancels", async () => {
          await fixture.restartRuntime();
          restartedAt = Date.now();
          await expect
            .poll(async () => (await starts()).spawnFailures, { timeout: 40_000 })
            .toEqual([
              expect.objectContaining({ errorClass: "shutdown_cancelled", retryAt: null }),
            ]);
          const { effects, spawnFailures } = await starts();
          expect(spawnFailures[0]?.error).not.toContain("lost the acknowledged spawn");
          expect(effects.find((effect) => effect.effectKind === "runtime_spawn")).toMatchObject({
            transientRetries: 0,
          });
        });
      } finally {
        upload.release();
      }
      await test.step("ERR-10-Retry-After-Reconnect", async () => {
        await expect
          .poll(async () => (await evidence.agent()).pid, { timeout: 25_000 })
          .not.toBeNull();
        // The uncharged retry is due at once, well inside the first transient backoff.
        expect(Date.now() - restartedAt).toBeLessThan(30_000);
        await expect(page.getByText("err-10-started", { exact: true })).toBeVisible();
        await expect(page.getByText(/lost the acknowledged spawn/)).toHaveCount(0);
        await expect(page.getByTestId("spawn-retry")).toHaveCount(0);
        expect((await starts()).spawnFailures).toHaveLength(1);
      });
    },
  );
});
