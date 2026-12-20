// Covers ERR-07.
import { expect, test } from "@playwright/test";
import superjson from "superjson";
import type { UiEventWire } from "../src/lib/ui-event-wire";
import {
  addsWorker,
  assigns,
  awaitsRelease,
  errors,
  finishesAssignment,
  countPromptOccurrences,
  readAgentAudit,
  readAgentPrompts,
  readAgentSessionHistory,
  readAgentTurns,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { errorEvidence, errorScenario } from "./helpers/behavioral-errors";
import { PLAN_APPROVED } from "./helpers/behavioral-programs";
import {
  behavioralScenario,
  reconnectPausedRuntime,
  withBehavioralRuntime,
  type BehavioralTask,
} from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { renderedTaskActionCredentials } from "./helpers/task-action";
import { required } from "./helpers/behavioral-result-cases";
import { readTaskEventRows } from "./helpers/client-db";

const WORKER = "dev_2";
const HANDLES = ["coordinator", WORKER] as const;
const RESPONSE = "err-07-disconnected-turn-response";
const NOTICE = "Worker dev_2 state → errored: Provider authentication failed";
const FINISHED = "[assignment #2 finished] by dev_2";

test("ERR-07 Runtime connection loss, crash and shutdown", async ({ page }, info) => {
  test.setTimeout(300_000);
  await withBehavioralRuntime(
    page,
    info,
    { scenario: errorScenario, runtimeWsProxy: true },
    async (fixture) => {
      const evidence = errorEvidence(fixture);
      const { client, projectId } = fixture.seeded;
      const owner = evidence.state.owner;
      await client.project.update.mutate({ id: projectId, memoryEnabled: false });
      const disconnect = fixture.gate("err-07-disconnected");
      const crash = fixture.gate("err-07-crash");
      const prompts = (handle: string) =>
        readAgentPrompts(fixture.fakeAgentDir, fixture.branch(handle));
      const audit = (handle: string) =>
        readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle));
      const continued = async () =>
        (await prompts("coordinator")).filter((row) => row.promptText?.trim() === "continue");
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
          throw error;
        }
      };
      const parked = async () => {
        await expect
          .poll(
            async () =>
              (await evidence.state.agents()).agents
                .filter((agent) => HANDLES.some((handle) => handle === agent.wireName))
                .map((agent) => ({
                  wire: agent.wireName,
                  pid: agent.pid,
                  state: agent.state,
                })),
            { timeout: 40_000 },
          )
          .toEqual(HANDLES.map((wire) => ({ wire, pid: null, state: "unknown" })));
        expect((await evidence.state.task())?.taskState).toMatchObject({
          phase: "execute",
          outcome: null,
          closure: null,
        });
      };
      const connected = async (expected: boolean) => {
        await expect
          .poll(
            async () =>
              (await client.runtime.list.query()).find(
                (runtime) => runtime.id === fixture.runtimeId,
              )?.socketConnected,
            { timeout: 40_000 },
          )
          .toBe(expected);
      };
      await fixture.program(
        "coordinator",
        script()
          .turn(submitsPlan("# Plan\n\nExercise runtime reconnect and process loss."))
          .on(
            PLAN_APPROVED,
            addsWorker({ agentId: "dev", assignments: ["err-07-worker-work"] }),
            responds("Assigned."),
          )
          .on(
            "err-07-socket-turn",
            awaitsRelease(disconnect, { busy: true, timeoutMs: 120_000 }),
            responds(RESPONSE),
          )
          .on(
            "err-07-crash-turn",
            awaitsRelease(crash, { busy: true, timeoutMs: 120_000 }),
            responds("Crash gate released."),
          )
          .on("continue", responds("err-07-crash-resumed"))
          // A coordinator `user_action` error closes the task, so the errored
          // agent that crosses the shutdown is the worker.
          .on(
            "err-07-auth-failure",
            assigns({ worker: WORKER, content: "err-07-auth-failure" }),
            responds("Auth work assigned."),
          )
          .on(NOTICE, responds("Worker error recorded."))
          .on(FINISHED, responds("Worker result recorded."))
          .on("continue", responds("err-07-explicit-resume"))
          .build(),
      );
      await fixture.program(
        WORKER,
        script()
          .turn(finishesAssignment({ outcome: "err-07-worker-done" }), responds("Worker done."))
          // Finishing first leaves no open assignment to remind about after the restart.
          .on(
            "err-07-auth-failure",
            finishesAssignment({ outcome: "err-07-auth-done" }),
            errors("auth_failure"),
          )
          .on("continue", responds("Worker explicitly resumed."))
          .build(),
      );
      await fixture.boot();
      const wire = fixture.runtimeWsProxy;
      if (!wire) throw new Error("Runtime command audit missing");
      wire.beginAudit();
      await fixture.go();
      await evidence.state.waitForPhase("execute");
      await expect
        .poll(
          async () =>
            (await client.task.todoSlice.query(owner)).todos.find(
              (todo) => todo.content === "err-07-worker-work",
            )?.completed,
          { timeout: 40_000 },
        )
        .toBe(true);
      await evidence.idle(WORKER);
      await evidence.idle();
      const original = await Promise.all(HANDLES.map((handle) => evidence.agent(handle)));
      const fakePids = await Promise.all(
        HANDLES.map(async (handle) => {
          const start = (await audit(handle)).find((row) => row.path === "/process/start");
          if (!start) throw new Error(`Missing provider process for ${handle}`);
          return start.pid;
        }),
      );
      await sendBehavioralChat(fixture, "err-07-socket-turn");
      await fixture.waitForGate(disconnect);
      await expect.poll(async () => (await evidence.agent()).state).toBe("working");
      const beforeSocket = await Promise.all(HANDLES.map((handle) => audit(handle)));
      const proxy = fixture.runtimeWsProxy;
      if (!proxy) throw new Error("Runtime proxy missing");
      await test.step("ERR-07-Socket-Loss", async () => {
        proxy.block();
        proxy.drop();
        await connected(false);
        await parked();
        expect(fakePids.map(alive)).toEqual([true, true]);
        await fixture.release(disconnect);
        await expect
          .poll(
            async () =>
              (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).some(
                (turn) => turn.input.includes("err-07-socket-turn"),
              ),
            { timeout: 40_000 },
          )
          .toBe(true);
        expect(fakePids.map(alive)).toEqual([true, true]);
        expect(proxy.stats.dropped).toBeGreaterThan(0);
        await expect.poll(() => proxy.stats.refused, { timeout: 15_000 }).toBeGreaterThan(0);
      });
      await test.step("ERR-07-Reconnect-Keeps-Agents", async () => {
        proxy.unblock();
        await connected(true);
        for (const [index, handle] of HANDLES.entries()) {
          await expect
            .poll(async () => (await evidence.agent(handle)).pid, { timeout: 40_000 })
            .toBe(original[index]?.pid);
          const cutoff = beforeSocket[index]?.at(-1)?.sequence ?? 0;
          expect((await prompts(handle)).filter((row) => row.sequence > cutoff)).toEqual([]);
          expect(
            (await audit(handle)).filter(
              (row) =>
                row.sequence > cutoff &&
                (row.path === "/process/start" ||
                  (row.method === "POST" && row.path === "/session")),
            ),
          ).toEqual([]);
        }
        await expect(page.getByText(RESPONSE, { exact: true })).toHaveCount(1);
        expect(await continued()).toEqual([]);
        await evidence.idle();
      });
      await sendBehavioralChat(fixture, "err-07-crash-turn");
      await fixture.waitForGate(crash);
      await expect.poll(async () => (await evidence.agent()).state).toBe("working");
      const beforeCrashPrompts = await prompts(WORKER);
      await test.step("ERR-07-Crash-Parks", async () => {
        await fixture.crashRuntime();
        await parked();
      });
      await test.step("ERR-07-Restart-Resumes", async () => {
        await fixture.restartRuntime();
        for (const handle of HANDLES) {
          await expect
            .poll(async () => (await evidence.agent(handle)).pid, { timeout: 60_000 })
            .not.toBeNull();
          await expect
            .poll(
              async () =>
                (await readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch(handle)))
                  .resumedIds.length,
              { timeout: 40_000 },
            )
            .toBe(1);
          await evidence.resumed(handle);
        }
        expect(fakePids.map(alive)).toEqual([false, false]);
        await expect.poll(async () => (await continued()).length, { timeout: 40_000 }).toBe(1);
        await expect(page.getByText("err-07-crash-resumed", { exact: true })).toHaveCount(1);
        await evidence.idle();
        await evidence.idle(WORKER);
        expect(await prompts(WORKER)).toEqual(beforeCrashPrompts);
        expect((await evidence.agent()).sessionId).toBe(original[0]?.sessionId);
        expect((await evidence.agent(WORKER)).sessionId).toBe(original[1]?.sessionId);
      });
      await sendBehavioralChat(fixture, "err-07-auth-failure");
      const failed = await evidence.error("auth_failure", WORKER);
      expect(failed.retryNotBefore).toBeNull();
      await expect
        .poll(
          async () => {
            const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"));
            return [NOTICE, `${FINISHED}: err-07-auth-done`].map(
              (text) => turns.filter((turn) => turn.input.includes(text)).length,
            );
          },
          { timeout: 40_000 },
        )
        .toEqual([1, 1]);
      await evidence.idle();
      const beforeShutdownPrompts = await Promise.all(HANDLES.map(prompts));
      const beforeShutdown = (await readTaskEventRows(page))
        .filter((row) => row.taskId === fixture.task.id)
        .map((row) => row.eventId);
      await test.step("ERR-07-Shutdown-Not-Loss", async () => {
        await fixture.shutdownRuntime();
        await expect
          .poll(
            async () =>
              (await readTaskEventRows(page))
                .filter(
                  (row) => row.taskId === fixture.task.id && !beforeShutdown.includes(row.eventId),
                )
                .map((row) => superjson.parse<UiEventWire>(row.value))
                .filter((event) => event.payload.type === "AgentExited")
                .map((event) => event.payload),
            { timeout: 40_000 },
          )
          .toContainEqual(
            expect.objectContaining({
              type: "AgentExited",
              agentId: String(failed.id),
              exitReason: "stopped",
            }),
          );
        expect((await evidence.state.task())?.taskState).toMatchObject({
          phase: "execute",
          outcome: null,
        });
        await fixture.restartRuntime();
        for (const [index, handle] of HANDLES.entries()) {
          await expect
            .poll(async () => (await evidence.agent(handle)).pid, { timeout: 60_000 })
            .not.toBeNull();
          await expect
            .poll(
              async () =>
                (await readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch(handle)))
                  .resumedIds.length,
              { timeout: 40_000 },
            )
            .toBe(2);
          const history = await readAgentSessionHistory(
            fixture.fakeAgentDir,
            fixture.branch(handle),
          );
          expect(history.createdIds).toHaveLength(1);
          expect(history.resumedIds.filter((id) => id === original[index]?.sessionId)).toHaveLength(
            2,
          );
        }
        const fence = await client.e2e.requestAgentRetryPass.mutate({
          ...owner,
          agentId: failed.id,
        });
        await expect
          .poll(
            () =>
              client.e2e.agentRetryPassReceipt.query({
                ...owner,
                agentId: failed.id,
                passFence: fence,
              }),
            { timeout: 40_000 },
          )
          .not.toBeNull();
        for (const [index, handle] of HANDLES.entries())
          expect(await prompts(handle)).toEqual(beforeShutdownPrompts[index]);
        expect((await evidence.state.task())?.taskState).toMatchObject({
          phase: "execute",
          outcome: null,
        });
      });
      await test.step("ERR-07-Paused-Reconnect", async () => {
        const before = await Promise.all(HANDLES.map((handle) => evidence.agent(handle)));
        const histories = await Promise.all(
          HANDLES.map((handle) =>
            readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch(handle)),
          ),
        );
        const beforePauseAudit = await Promise.all(HANDLES.map(audit));
        const wireCutoff = wire.audit.length;
        await page.getByRole("button", { name: "Pause", exact: true }).click();
        await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
        for (const [index, handle] of HANDLES.entries()) {
          await expect.poll(async () => (await evidence.agent(handle)).pid).toBeNull();
          await expect
            .poll(
              async () =>
                (await audit(handle)).filter(
                  (row) =>
                    row.path === "/process/exit" &&
                    row.sequence > (beforePauseAudit[index]?.at(-1)?.sequence ?? 0),
                ).length,
            )
            .toBe(1);
        }
        for (const agent of before) {
          const stop = wire.audit
            .slice(wireCutoff)
            .find(
              (row) =>
                row.direction === "command" &&
                row.message.command?.type === "StopAgent" &&
                row.message.command.agentId === String(agent.id),
            );
          expect(stop?.message.command?.expectedSpawnIncarnationId).toEqual(expect.any(String));
          expect(stop?.message.command).toMatchObject({
            keepWorktree: true,
            expectedExecutionGeneration: agent.executionGeneration,
            expectedSpawnIncarnationId: wire.audit
              .slice(0, wireCutoff)
              .findLast(
                (row) =>
                  row.direction === "runtime" &&
                  row.message.signal?.type === "AgentSpawned" &&
                  row.message.signal.agentId === String(agent.id),
              )?.message.signal?.spawnIncarnationId,
          });
        }
        const stopped = await Promise.all(HANDLES.map(audit));
        const stoppedPrompts = await Promise.all(HANDLES.map(prompts));
        proxy.block();
        proxy.drop();
        await connected(false);
        proxy.unblock();
        await connected(true);
        // Current-runtime ActiveAgents reconciliation and retry passes must not auto-recover.
        for (const [index, handle] of HANDLES.entries()) {
          const agent = await evidence.agent(handle);
          const fence = await client.e2e.requestAgentRetryPass.mutate({
            ...owner,
            agentId: agent.id,
          });
          await expect
            .poll(() =>
              client.e2e.agentRetryPassReceipt.query({
                ...owner,
                agentId: agent.id,
                passFence: fence,
              }),
            )
            .not.toBeNull();
          expect((await evidence.agent(handle)).pid).toBeNull();
          expect(await audit(handle)).toEqual(stopped[index]);
          expect(await prompts(handle)).toEqual(stoppedPrompts[index]);
        }
        expect((await evidence.state.task())?.taskState.pausedAt).not.toBeNull();
        await page.getByRole("button", { name: "Resume", exact: true }).click();
        await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
        for (const [index, handle] of HANDLES.entries()) {
          await expect
            .poll(async () => (await evidence.agent(handle)).pid, { timeout: 60_000 })
            .not.toBeNull();
          await expect
            .poll(
              async () =>
                (await readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch(handle)))
                  .resumedIds.length,
            )
            .toBe((histories[index]?.resumedIds.length ?? 0) + 1);
          expect((await evidence.agent(handle)).sessionId).toBe(before[index]?.sessionId);
          expect((await evidence.agent(handle)).worktreePath).toBe(before[index]?.worktreePath);
          await expect
            .poll(
              async () =>
                (await prompts(handle)).filter(
                  (row) =>
                    row.sequence > (stoppedPrompts[index]?.at(-1)?.sequence ?? 0) &&
                    row.promptText === "continue",
                ).length,
            )
            .toBe(1);
        }
      });
      await info.attach("err-07 runtime command and process proof", {
        body: JSON.stringify(
          {
            wire: wire.audit,
            agents: await evidence.state.agents(),
            processes: await Promise.all(
              ["coordinator", "dev_2"].map(async (handle) => ({
                handle,
                audit: await readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle)),
                session: await readAgentSessionHistory(
                  fixture.fakeAgentDir,
                  fixture.branch(handle),
                ),
              })),
            ),
          },
          null,
          2,
        ),
        contentType: "application/json",
      });
    },
  );
});

for (const kind of ["collab", "manager"] as const) {
  test(`ERR-07 ${kind} pause survives reconnect and resumes exactly once`, async ({
    page,
  }, info) => {
    test.setTimeout(180_000);
    await withBehavioralRuntime(
      page,
      info,
      {
        runtimeWsProxy: true,
        scenario: (unique) => {
          const scenario = behavioralScenario(unique);
          if (kind === "manager") return { ...scenario, tasks: [] };
          scenario.workflow = { ...scenario.workflow, isCollabWorkflow: true };
          const task = required(scenario.tasks[0], "collab task");
          task.quick = false;
          task.deliverable = "answer";
          task.requirePlanApproval = false;
          return scenario;
        },
      },
      async (fixture) => {
        const { client, projectId } = fixture.seeded;
        await client.project.update.mutate({ id: projectId, memoryEnabled: false });
        let task: BehavioralTask;
        if (kind === "manager") {
          const created = await client.task.createManager.mutate({
            projectId,
            brief: "Coordinate this paused manager conversation",
            commandId: crypto.randomUUID(),
          });
          const manager = required(
            await client.task.get.query({ projectId, id: created.taskId }),
            "Manager task",
          );
          expect(manager).toMatchObject({
            kind,
            deliveryCode: "not_required",
            resultRequirement: "optional",
          });
          task = { id: manager.id, slug: manager.slug, number: manager.number };
        } else {
          task = fixture.task;
          expect(await client.task.get.query({ projectId, id: task.id })).toMatchObject({
            kind,
            deliveryCode: "not_required",
            requirePlanApproval: false,
          });
        }
        const state = behavioralState({ seeded: fixture.seeded, task });
        const stored = `ERR-07 retained ${kind} chat`;
        const bound = `ERR-07 ${kind} resume boundary`;
        await fixture.program(
          "coordinator",
          script()
            .turn(responds(`${kind} started.`))
            .onEach(/^continue$/m, responds(`${kind} continued.`))
            .on(stored, responds("Retained chat delivered."))
            .on(bound, responds("Resume boundary reached."))
            .build(),
          task,
        );
        await fixture.boot();
        await fixture.navigate(task);
        const proxy = required(fixture.runtimeWsProxy, "Runtime proxy");
        proxy.beginAudit();
        if (kind === "manager") {
          // The protected Manager workflow takes the adapter/model through
          // the normal first-start admission instead of a fixture role edit.
          await client.task.startTask.mutate({
            ...state.owner,
            ...(await renderedTaskActionCredentials(client, projectId, task.id, "start_task")),
            runtimeId: fixture.runtimeId,
            adapterType: "opencode",
            model: "fake/scripted",
          });
        } else await fixture.go();
        await state.waitForPhase("execute");
        const agent = async () =>
          required(
            (await state.agents()).agents.find((a) => a.wireName === "coordinator"),
            "Coordinator",
          );
        const branch = () => fixture.branch("coordinator", task);
        const audit = () => readAgentAudit(fixture.fakeAgentDir, branch());
        const prompts = () => readAgentPrompts(fixture.fakeAgentDir, branch());
        const history = () => readAgentSessionHistory(fixture.fakeAgentDir, branch());
        await expect
          .poll(
            async () =>
              (await readAgentTurns(fixture.fakeAgentDir, branch())).some(
                (turn) => turn.error === null && turn.matcher !== "fallback",
              ),
            { timeout: 40_000, message: "Planless initial assignment settled" },
          )
          .toBe(true);
        await expect
          .poll(
            async () => (await state.agents()).agents.find((a) => a.wireName === "coordinator"),
            { timeout: 40_000 },
          )
          .toMatchObject({ state: "idle", pid: expect.any(Number), sessionId: expect.any(String) });
        const before = await agent();
        expect(before.agentConfig).toMatchObject({ type: "opencode", model: "fake/scripted" });
        if (kind === "manager") expect(before.roleId).toBe(fixture.seeded.managerRoleId);
        expect((await state.plans()).plans).toEqual([]);
        const beforeHistory = await history();
        expect(beforeHistory.createdIds).toHaveLength(1);
        const pauseWire = proxy.audit.length;
        const beforeAudit = await audit();
        await test.step("Pause and retain input", async () => {
          await page.getByRole("button", { name: "Pause", exact: true }).click();
          await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
          await expect.poll(agent, { timeout: 40_000 }).toMatchObject({
            state: "unknown",
            pid: null,
            stopReason: "task_paused",
            executionGeneration: before.executionGeneration,
          });
          await expect
            .poll(
              async () =>
                (await audit()).filter(
                  (row) =>
                    row.path === "/process/exit" &&
                    row.sequence > (beforeAudit.at(-1)?.sequence ?? 0),
                ).length,
              { timeout: 40_000 },
            )
            .toBe(1);
          const incarnation = required(
            proxy.audit
              .slice(0, pauseWire)
              .findLast(
                (row) =>
                  row.direction === "runtime" &&
                  row.message.signal?.type === "AgentSpawned" &&
                  row.message.signal.agentId === String(before.id),
              )?.message.signal?.spawnIncarnationId,
            "Original incarnation",
          );
          expect(
            proxy.audit
              .slice(pauseWire)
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
                .slice(pauseWire)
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
          await client.task.sendCoordinatorInput.mutate({
            ...state.owner,
            text: stored,
            commandId: crypto.randomUUID(),
          });
          await expect
            .poll(async () =>
              (await state.agents()).pendingInputs.filter(
                (i) => i.targetAgentId === before.id && i.kind === "user_chat" && !i.claimed,
              ),
            )
            .not.toHaveLength(0);
        });
        const paused = required(await state.task(), "Paused task").taskState;
        expect(paused.pausedAt).not.toBeNull();
        const stoppedAudit = await audit();
        const stoppedPrompts = await prompts();
        const pending = (await state.agents()).pendingInputs;
        await test.step("Fresh ActiveAgents cannot wake paused conversation", async () => {
          await reconnectPausedRuntime(fixture, [{ taskId: task.id, agentId: before.id }]);
          expect(await agent()).toMatchObject({
            pid: null,
            state: "unknown",
            stopReason: "task_paused",
            executionGeneration: before.executionGeneration,
            sessionId: before.sessionId,
            worktreePath: before.worktreePath,
          });
          expect((await state.task())?.taskState).toMatchObject({
            phase: "execute",
            pausedAt: paused.pausedAt,
          });
          expect((await state.agents()).pendingInputs).toEqual(pending);
          expect(await audit()).toEqual(stoppedAudit);
          expect(await prompts()).toEqual(stoppedPrompts);
        });
        await test.step("Resume launches one successor and continues once", async () => {
          const resumeWire = proxy.audit.length;
          await page.getByRole("button", { name: "Resume", exact: true }).click();
          await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
          await expect.poll(agent, { timeout: 60_000 }).toMatchObject({
            state: "idle",
            pid: expect.any(Number),
            executionGeneration: before.executionGeneration + 1,
            sessionId: before.sessionId,
            worktreePath: before.worktreePath,
          });
          await expect
            .poll(async () => (await history()).resumedIds, { timeout: 40_000 })
            .toEqual([...beforeHistory.resumedIds, before.sessionId]);
          await expect
            .poll(async () => countPromptOccurrences(await prompts(), stored), { timeout: 40_000 })
            .toBe(1);
          await client.task.sendCoordinatorInput.mutate({
            ...state.owner,
            text: bound,
            commandId: crypto.randomUUID(),
          });
          await expect
            .poll(
              async () =>
                (await readAgentTurns(fixture.fakeAgentDir, branch())).some(
                  (turn) => turn.input.includes(bound) && turn.error === null,
                ),
              { timeout: 40_000 },
            )
            .toBe(true);
          expect(
            (await prompts()).flatMap((row) => row.promptText?.match(/^continue$/gm) ?? []),
          ).toHaveLength(1);
          expect(countPromptOccurrences(await prompts(), stored)).toBe(1);
          expect(
            proxy.audit
              .slice(resumeWire)
              .filter(
                (row) =>
                  row.direction === "command" &&
                  row.message.command?.type === "SpawnAgent" &&
                  row.message.command.agentId === String(before.id),
              ),
          ).toHaveLength(1);
          expect((await state.task())?.taskState).toMatchObject({
            phase: "execute",
            pausedAt: null,
          });
          expect((await state.plans()).plans).toEqual([]);
        });
        await info.attach(`err-07 ${kind} reconnect proof`, {
          body: JSON.stringify(
            {
              wire: proxy.audit,
              process: await audit(),
              session: await history(),
              state: await state.task(),
            },
            null,
            2,
          ),
          contentType: "application/json",
        });
      },
    );
  });
}
