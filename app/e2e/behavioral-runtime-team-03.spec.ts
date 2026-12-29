// Covers TEAM-03.
import { copyFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  addsWorker,
  assigns,
  awaitsRelease,
  bagRef,
  callsTool,
  crashes,
  finishesAssignment,
  listsTodos,
  readAgentAudit,
  readAgentSession,
  readAgentSessionHistory,
  readAgentTurns,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, memoryReviewReply, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { required } from "./helpers/behavioral-result-cases";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const MEMORY_REVIEW = /^Session ending\./;

const OWN = "TEAM-03: inspect the thermostat boundary";
const LOST = "TEAM-03: inspect the ladle boundary";
const RECOVERED = "TEAM-03: finish the abandoned ladle inspection";
const REVIVED = "TEAM-03: inspect the refill boundary after retirement";
const STOP = "TEAM-03: stop the surviving worker";
const REFUSED = "TEAM-03: assignment during memory review";
const CRASH_NOTICE = /Worker dev_3 exited \(code=(?:23|null), signal=none\)\./;

test("TEAM-03 Two workers, a crash and a shutdown", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      runtimeWsProxy: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        scenario.roles = [
          required(scenario.roles[0], "Coordinator role"),
          {
            name: "Dev",
            description: "Inspects delegated modules",
            systemPrompt: "Inspect the scripted assignment.",
            adapter: "opencode",
            model: "fake/scripted",
          },
        ];
        scenario.workflow.roleNames = ["Dev"];
        required(scenario.tasks[0], "Task").requirePlanApproval = false;
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      let proxy: NonNullable<typeof fixture.runtimeWsProxy>;
      const observer = observeBehavioralNotifications(page, fixture);
      const fresh = fixture.gate("team-03-fresh");
      const crash = fixture.gate("team-03-crash");
      const retire = fixture.gate("team-03-retire");
      const retired = fixture.gate("team-03-retired");
      const own = fixture.gate("team-03-own");
      const redelegate = fixture.gate("team-03-redelegate");
      const review = fixture.gate("team-03-memory-review");
      const shuttingDown = fixture.gate("team-03-shutting-down");
      const refusal = fixture.gate("team-03-refusal");
      const revive = fixture.gate("team-03-revive");
      const bag = async () =>
        (
          await readAgentSession<{
            retiredStop: { ok: boolean; retired: boolean };
            gracefulStop: { ok: boolean; retired: boolean };
          }>(fixture.fakeAgentDir, fixture.branch("coordinator"))
        ).bag;
      const agent = async (wire: string) => {
        const row = (await state.agents()).agents.find((candidate) => candidate.wireName === wire);
        if (!row) throw new Error(`${wire} missing`);
        return row;
      };
      const todos = () => fixture.seeded.client.task.todoSlice.query(state.owner);
      const starts = async (wire: string) =>
        (await readAgentAudit(fixture.fakeAgentDir, fixture.branch(wire))).filter(
          (row) => row.method === "PROCESS" && row.path === "/process/start",
        );

      const audit = () => readAgentAudit(fixture.fakeAgentDir, fixture.branch("dev_3"));
      const history = () => readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch("dev_3"));
      const workerSpawns = async () => {
        const id = String((await agent("dev_3")).id);
        return proxy.audit.filter(
          (row) =>
            row.direction === "command" &&
            row.message.command?.type === "SpawnAgent" &&
            row.message.command.agentId === id,
        );
      };
      let firstSession = "";
      let firstWorktree: string | null = null;
      let retireWireBoundary = 0;
      let retireAuditBoundary = 0;
      let retiredStopSequence = 0;
      let retiredIncarnation = "";
      let beforeRetire: Awaited<ReturnType<typeof agent>> | undefined;
      let afterRetire: Awaited<ReturnType<typeof agent>> | undefined;
      const pendingInputs = async () => {
        const rows = await state.agents();
        const id = rows.agents.find((row) => row.wireName === "dev_3")?.id;
        return rows.pendingInputs.filter((row) => row.targetAgentId === id);
      };
      const pendingSnapshots: {
        boundary: string;
        rows: Awaited<ReturnType<typeof pendingInputs>>;
      }[] = [];
      const capturePending = async (boundary: string) => {
        pendingSnapshots.push({ boundary, rows: await pendingInputs() });
      };
      let baseline: Awaited<ReturnType<typeof audit>> = [];
      let baselineHistory: Awaited<ReturnType<typeof history>>;
      const assertRetiredUnchanged = async () => {
        expect(await pendingInputs()).toEqual([]);
        const rows = await audit();
        const executionRows = (entries: typeof rows) =>
          entries.filter(
            (row) =>
              (row.method === "PROCESS" && row.path === "/process/start") ||
              (row.method === "POST" && /\/prompt(?:_async)?$/.test(row.path)),
          );
        expect(executionRows(rows)).toEqual(executionRows(baseline));
        expect(await history()).toEqual(baselineHistory);
        expect((await workerSpawns()).filter((row) => row.sequence > retiredStopSequence)).toEqual(
          [],
        );
        expect(await agent("dev_3")).toMatchObject({
          state: "unknown",
          pid: null,
          stopReason: "retired",
          startPending: false,
          hasStartOwner: false,
          spawnIncarnationId: retiredIncarnation,
          spawnTerminal: true,
        });
      };

      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              submitsPlan(
                "# Plan\n\nRun two independent module inspections and recover a failed worker.",
              ),
            )
            .on(
              PLAN_APPROVED,
              addsWorker({ agentId: "dev", assignments: [OWN, LOST] }),
              awaitsRelease(fresh, { busy: true, timeoutMs: 120_000 }),
              responds("Both module inspections are assigned."),
            )
            .on(
              CRASH_NOTICE,
              awaitsRelease(retire, { busy: true, timeoutMs: 120_000 }),
              callsTool("stop_agent", { agent_id: "dev_3" }, { saveAs: "retiredStop" }),
              awaitsRelease(retired, { busy: true, timeoutMs: 120_000 }),
              responds("The failed worker is retired."),
            )
            .on(
              /\[assignment #\d+ cancelled\] dev_3: /,
              awaitsRelease(redelegate, { busy: true, timeoutMs: 120_000 }),
              assigns({ worker: "dev_2", content: RECOVERED }),
              responds("The surviving worker will finish the inspection."),
            )
            .on(
              STOP,
              callsTool("stop_agent", { agent_id: "dev_2" }, { saveAs: "gracefulStop" }),
              awaitsRelease(shuttingDown, { busy: true, timeoutMs: 120_000 }),
              callsTool(
                "assign",
                { agent_id: "dev_2", content: REFUSED },
                {
                  expectError: "dev_2 is shutting down, try again once it has stopped",
                },
              ),
              awaitsRelease(refusal, { busy: true, timeoutMs: 120_000 }),
              awaitsRelease(revive, { busy: true, timeoutMs: 120_000 }),
              assigns({ worker: "dev_3", content: REVIVED }),
              responds("The retired worker is assigned again."),
            )
            .onEach(/\[assignment #\d+ finished\]/, responds("Inspection outcome received.")),
        ).build(),
      );
      await fixture.program(
        "dev_2",
        idleReplies(
          script()
            .on(
              OWN,
              awaitsRelease(own, { busy: true, timeoutMs: 120_000 }),
              finishesAssignment({ outcome: "Thermostat boundary inspected." }),
            )
            .on(RECOVERED, finishesAssignment({ outcome: "Abandoned ladle inspection complete." }))
            .on(
              MEMORY_REVIEW,
              awaitsRelease(review, { busy: true, timeoutMs: 120_000 }),
              memoryReviewReply(),
            ),
        ).build(),
      );
      await fixture.program(
        "dev_3",
        idleReplies(
          script()
            .on(
              LOST,
              listsTodos(),
              callsTool("get_todo", { id: bagRef("lastTodos.yours.0.id") }),
              crashes({ gate: crash, exitCode: 23 }),
            )
            .on(
              REVIVED,
              finishesAssignment({ outcome: "Refill boundary inspected after revival." }),
            ),
        ).build(),
      );

      try {
        await fixture.boot();
        proxy = required(fixture.runtimeWsProxy, "Runtime wire audit");
        proxy.beginAudit();
        await fixture.go();
        let lostSeq = 0;
        await test.step("TEAM-03-Fresh-Instances", async () => {
          await fixture.waitForGate(fresh);
          await fixture.waitForGate(own);
          await fixture.waitForGate(crash);
          // SessionStarted can land after the turn reaches its gate.
          await expect
            .poll(async () => [(await agent("dev_2")).sessionId, (await agent("dev_3")).sessionId])
            .not.toContain(null);
          const first = await agent("dev_2");
          const second = await agent("dev_3");
          await capturePending("assignment-crash-gate");
          expect((await starts("dev_2"))[0]?.branch).toBe(fixture.branch("dev_2"));
          expect((await starts("dev_3"))[0]?.branch).toBe(fixture.branch("dev_3"));
          const assignmentRows = (await todos()).todos;
          const ownAssignment = required(
            assignmentRows.find(
              (todo) =>
                todo.targetAgentId === first.id && todo.kind === "assignment" && !todo.completed,
            ),
            "First worker assignment",
          );
          const lost = required(
            assignmentRows.find(
              (todo) =>
                todo.targetAgentId === second.id && todo.kind === "assignment" && !todo.completed,
            ),
            "Crashed worker assignment",
          );
          lostSeq = lost.seq;
          expect((await observer.waitForPrompt("dev_2", new RegExp(OWN))).promptText).toContain(
            `[assignment #${ownAssignment.seq}] from coordinator: ${OWN} (use \`todos finish ${ownAssignment.seq} --content TEXT\`)`,
          );
          expect((await observer.waitForPrompt("dev_3", new RegExp(LOST))).promptText).toContain(
            `[assignment #${lostSeq}] from coordinator: ${LOST} (use \`todos finish ${lostSeq} --content TEXT\`)`,
          );
          expect(first.sessionId).toBeTruthy();
          expect(second.sessionId).toBeTruthy();
          firstSession = required(second.sessionId, "First worker session");
          firstWorktree = second.worktreePath;
          expect(first.sessionId).not.toBe(second.sessionId);
          expect(first.worktreePath).not.toBe(second.worktreePath);
          expect(await observer.prompts("dev_2", new RegExp(LOST))).toHaveLength(0);
          expect(await observer.prompts("dev_3", new RegExp(OWN))).toHaveLength(0);
          expect((await agent("dev")).pid).toBeNull();
          expect(await starts("dev")).toHaveLength(0);
          await fixture.release(fresh);
          await observer.waitForTurn("coordinator", PLAN_APPROVED);
          const receipt = (
            await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))
          )
            .flatMap((turn) => turn.toolCalls)
            .find((call) => call.name === "add_worker");
          expect(receipt?.result).toEqual({
            workers: [
              { agent_id: "dev_2", status: "spawned" },
              { agent_id: "dev_3", status: "spawned" },
            ],
          });
        });
        await test.step("TEAM-03-Crash-Notice", async () => {
          await fixture.release(crash);
          await fixture.waitForGate(retire);
          expect(await observer.prompts("coordinator", CRASH_NOTICE)).toHaveLength(1);
          await expect.poll(pendingInputs).toEqual([]);
          await capturePending("original-crash-terminal");
          expect(await starts("dev_3")).toHaveLength(1);
          expect(await workerSpawns()).toHaveLength(1);
          expect((await history()).createdIds).toEqual([firstSession]);
          expect((await history()).resumedIds).toEqual([]);
          const rows = await audit();
          const firstStart = required((await starts("dev_3"))[0], "First physical start");
          const firstExit = required(
            rows.find(
              (row) =>
                row.method === "PROCESS" &&
                row.path === "/process/exit" &&
                row.pid === firstStart.pid,
            ),
            "First physical exit",
          );
          expect(firstExit).toMatchObject({ reason: "scripted-crash", exitCode: 23 });
          expect(firstExit.sequence).toBeGreaterThan(firstStart.sequence);
          expect(
            rows.filter(
              (row) =>
                row.sequence <= firstExit.sequence &&
                row.method === "PROCESS" &&
                row.path === "/process/start",
            ),
          ).toEqual([firstStart]);
          expect(await observer.prompts("dev_3", new RegExp(LOST))).toHaveLength(1);
          expect((await todos()).todos.find((todo) => todo.seq === lostSeq)?.completed).toBe(false);
          expect(await state.phase()).toBe("execute");
        });
        await test.step("TEAM-03-Retire-Voids", async () => {
          expect(await pendingInputs()).toEqual([]);
          expect(await starts("dev_3")).toHaveLength(1);
          expect(await workerSpawns()).toHaveLength(1);
          beforeRetire = await agent("dev_3");
          retireWireBoundary = proxy.audit.length;
          baseline = await audit();
          retireAuditBoundary = baseline.at(-1)?.sequence ?? 0;
          await fixture.release(retire);
          await fixture.waitForGate(retired);
          expect((await bag()).retiredStop).toEqual({ ok: true, retired: true });
          afterRetire = await agent("dev_3");
          const id = String((await agent("dev_3")).id);
          const stops = proxy.audit
            .slice(retireWireBoundary)
            .filter(
              (row) =>
                row.direction === "command" &&
                row.message.command?.type === "StopAgent" &&
                row.message.command.agentId === id,
            );
          expect(stops).toHaveLength(1);
          const stop = required(stops[0], "Retirement StopAgent");
          retiredStopSequence = stop.sequence;
          const spawn = required((await workerSpawns())[0], "Original admitted worker spawn");
          const owner = required(spawn.message.command, "Spawn owner");
          retiredIncarnation = required(owner.spawnIncarnationId, "Retired incarnation");
          expect(stop.message.command).toMatchObject({
            expectedExecutionGeneration: owner.executionGeneration,
            expectedSpawnIncarnationId: retiredIncarnation,
          });
          expect(
            proxy.audit.some(
              (row) =>
                row.direction === "runtime" &&
                row.message.commandId === spawn.message.commandId &&
                row.message.accepted === true,
            ),
          ).toBe(true);
          const isExit = (row: (typeof proxy.audit)[number]) =>
            row.direction === "runtime" &&
            row.message.signal?.type === "AgentExited" &&
            row.message.signal.agentId === id &&
            row.message.signal.executionGeneration === owner.executionGeneration &&
            row.message.signal.spawnIncarnationId === retiredIncarnation;
          expect(await workerSpawns()).toHaveLength(1);
          expect(beforeRetire).toMatchObject({
            state: "unknown",
            pid: null,
            executionGeneration: owner.executionGeneration,
            spawnIncarnationId: retiredIncarnation,
            startPending: false,
            hasStartOwner: false,
            spawnTerminal: true,
          });
          const exit = required(
            proxy.audit.slice(0, retireWireBoundary).find(isExit),
            "Frozen first crash terminal signal",
          );
          expect(exit.sequence).toBeGreaterThan(
            required((await workerSpawns())[0], "Initial spawn frame").sequence,
          );
          expect(exit.sequence).toBeLessThan(stop.sequence);
          expect(exit.message.signal).toMatchObject({ exitCode: 23, exitReason: "error" });
          const first = required((await starts("dev_3"))[0], "Original physical process");
          expect(await starts("dev_3")).toHaveLength(1);
          expect(
            baseline.filter((row) => row.method === "PROCESS" && row.path === "/process/exit"),
          ).toEqual([
            expect.objectContaining({ pid: first.pid, reason: "scripted-crash", exitCode: 23 }),
          ]);
          expect(
            proxy.audit.some(
              (row) =>
                row.direction === "runtime" &&
                row.message.commandId === stop.message.commandId &&
                row.message.accepted === true,
            ),
          ).toBe(true);
          // The exact terminal projection proves this exit is not obsolete runtime evidence.
          await expect
            .poll(() => agent("dev_3"))
            .toMatchObject({
              state: "unknown",
              pid: null,
              stopReason: "retired",
              startPending: false,
              hasStartOwner: false,
              executionGeneration: owner.executionGeneration,
              spawnIncarnationId: retiredIncarnation,
              spawnTerminal: true,
            });
          afterRetire = await agent("dev_3");
          const rows = await audit();
          const processes = await starts("dev_3");
          const spawns = (await workerSpawns()).filter((row) => row.sequence < stop.sequence);
          expect(processes).toHaveLength(1);
          expect(spawns).toHaveLength(1);
          for (const [index, process] of processes.entries()) {
            const spawnFrame = required(spawns[index], "Process spawn command");
            const command = required(spawnFrame.message.command, "Exact process owner");
            expect(command.executionGeneration).toBeDefined();
            expect(command.spawnIncarnationId).toBeTruthy();
            expect(
              proxy.audit.some(
                (row) =>
                  row.direction === "runtime" &&
                  row.message.commandId === spawnFrame.message.commandId &&
                  row.message.accepted === true,
              ),
            ).toBe(true);
            const spawned = proxy.audit.filter(
              (row) =>
                row.direction === "runtime" &&
                row.message.signal?.type === "AgentSpawned" &&
                row.message.signal.agentId === id &&
                row.message.signal.executionGeneration === command.executionGeneration &&
                row.message.signal.spawnIncarnationId === command.spawnIncarnationId,
            );
            expect(spawned).toHaveLength(1);
            expect((spawned[0]?.message.signal as { pid?: number }).pid).toBe(process.pid);
            const exit = required(
              rows.find(
                (row) =>
                  row.method === "PROCESS" &&
                  row.path === "/process/exit" &&
                  row.pid === process.pid,
              ),
              "Physical process exit",
            );
            expect(exit.sequence).toBeGreaterThan(process.sequence);
          }
          // Physical audit bytes captured before stop remain an immutable prefix.
          expect(rows.filter((row) => row.sequence <= retireAuditBoundary)).toEqual(
            baseline.filter((row) => row.sequence <= retireAuditBoundary),
          );
          expect(await observer.prompts("dev_3", new RegExp(LOST))).toHaveLength(1);
          expect((await history()).createdIds).toEqual([firstSession]);
          expect((await history()).resumedIds).toEqual([]);
          expect((await agent("dev_3")).sessionId).toBe(firstSession);
          expect((await agent("dev_3")).worktreePath).toBe(firstWorktree);
          expect(
            rows.filter(
              (row) =>
                row.method === "POST" &&
                /\/prompt(?:_async)?$/.test(row.path) &&
                /\[assignment #(\d+)\] from coordinator: [\s\S]* \(use `todos finish \1 --content TEXT`\)/.test(
                  row.promptText ?? "",
                ),
            ),
          ).toHaveLength(1);
          baseline = rows;
          baselineHistory = await history();
          await assertRetiredUnchanged();
          await fixture.release(retired);
          await fixture.waitForGate(redelegate);
          const notice = await observer.waitForPrompt(
            "coordinator",
            new RegExp(`\\[assignment #${lostSeq} cancelled\\] dev_3: `),
          );
          expect(notice.promptText).toContain(
            "worker retired by coordinator. No outcome is coming for it — re-delegate the work if it still matters.",
          );
          expect((await todos()).todos.find((todo) => todo.seq === lostSeq)?.completed).toBe(true);
          await assertRetiredUnchanged();
        });
        await fixture.release(own);
        await observer.waitForTurn("dev_2", OWN);
        await fixture.release(redelegate);
        await observer.waitForTurn("dev_2", RECOVERED);
        await observer.waitForPrompt("coordinator", /Abandoned ladle inspection complete/);
        await assertRetiredUnchanged();

        await test.step("TEAM-03-Shutting-Down-Refused", async () => {
          await sendBehavioralChat(fixture, STOP);
          await fixture.waitForGate(review);
          await fixture.waitForGate(shuttingDown);
          await assertRetiredUnchanged();
          expect((await bag()).gracefulStop).toEqual({ ok: true, retired: false });
          const before = (await todos()).todos.map((todo) => todo.seq);
          expect((await agent("dev_2")).pid).not.toBeNull();
          expect((await agent("dev_2")).dreamingRequestedAt).not.toBeNull();
          await fixture.release(shuttingDown);
          await fixture.waitForGate(refusal);
          expect((await todos()).todos.map((todo) => todo.seq)).toEqual(before);
          expect((await agent("dev_2")).pid).not.toBeNull();
          expect((await agent("dev_2")).dreamingRequestedAt).not.toBeNull();
          await assertRetiredUnchanged();
          await fixture.release(review);
          await expect
            .poll(
              async () => ({
                state: (await agent("dev_2")).state,
                pid: (await agent("dev_2")).pid,
              }),
              { timeout: 40_000 },
            )
            .toEqual({ state: "unknown", pid: null });
          await fixture.release(refusal);
        });
        await test.step("TEAM-03-Retired-Revived", async () => {
          await fixture.waitForGate(revive);
          await assertRetiredUnchanged();
          await fixture.release(revive);
          await observer.waitForTurn("dev_3", REVIVED);
          await observer.waitForPrompt("coordinator", /Refill boundary inspected after revival/);
          const processes = await starts("dev_3");
          const oldProcesses = baseline.filter(
            (row) => row.method === "PROCESS" && row.path === "/process/start",
          );
          expect(processes).toHaveLength(oldProcesses.length + 1);
          expect(processes.slice(0, -1)).toEqual(oldProcesses);
          const newProcess = required(processes.at(-1), "Explicit revival process");
          expect(oldProcesses.map((row) => row.pid)).not.toContain(newProcess.pid);
          const newHistory = await history();
          expect(newHistory.createdIds).toEqual([firstSession]);
          expect(newHistory.resumedIds).toEqual([...baselineHistory.resumedIds, firstSession]);
          expect(newHistory.processes).toHaveLength(baselineHistory.processes.length + 1);
          expect(newHistory.processes.at(-1)).toMatchObject({
            pid: newProcess.pid,
            postCount: 0,
            createdIds: [],
            resumedIds: [firstSession],
          });
          const newSpawns = (await workerSpawns()).filter(
            (row) => row.sequence > retiredStopSequence,
          );
          expect(newSpawns).toHaveLength(1);
          const revived = required(newSpawns[0]?.message.command, "Explicit revive spawn");
          expect(revived.spawnIncarnationId).not.toBe(retiredIncarnation);
          expect(
            proxy.audit.filter(
              (row) =>
                row.direction === "runtime" &&
                row.message.signal?.type === "AgentSpawned" &&
                row.message.signal.agentId === String(newSpawns[0]?.message.command?.agentId) &&
                row.message.signal.executionGeneration === revived.executionGeneration &&
                row.message.signal.spawnIncarnationId === revived.spawnIncarnationId,
            ),
          ).toHaveLength(1);
          expect(await agent("dev_3")).toMatchObject({
            sessionId: firstSession,
            worktreePath: firstWorktree,
            spawnIncarnationId: revived.spawnIncarnationId,
            pid: newProcess.pid,
          });
          expect(
            proxy.audit.filter(
              (row) =>
                row.sequence > retiredStopSequence &&
                row.direction === "runtime" &&
                row.message.signal?.type === "AgentSpawned" &&
                row.message.signal.spawnIncarnationId === retiredIncarnation,
            ),
          ).toHaveLength(0);
          expect(
            (await todos()).todos.filter(
              (todo) =>
                todo.kind === "assignment" &&
                todo.content === REVIVED &&
                todo.completed &&
                todo.resolution === "Refill boundary inspected after revival.",
            ),
          ).toHaveLength(1);
          expect(await observer.prompts("dev_3", new RegExp(REVIVED))).toHaveLength(1);
          expect(await observer.prompts("dev_3", new RegExp(LOST))).toHaveLength(1);
          const outcomes = (await todos()).todos
            .filter((todo) => todo.kind === "assignment" && todo.completed)
            .map((todo) => todo.resolution);
          expect(outcomes).toEqual(
            expect.arrayContaining([
              "Thermostat boundary inspected.",
              "Abandoned ladle inspection complete.",
              "Refill boundary inspected after revival.",
            ]),
          );
          expect((await todos()).todos.find((todo) => todo.seq === lostSeq)?.completed).toBe(true);
        });
        await observer.waitForTurn("coordinator", /Refill boundary inspected after revival/);
        const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"));
        expect(
          turns
            .flatMap((turn) => turn.toolCalls)
            .find((call) => call.name === "assign" && call.expectedError),
        ).toMatchObject({
          expectedError: "dev_2 is shutting down, try again once it has stopped",
        });
        await assertScriptedTurns(fixture, ["coordinator", "dev_2", "dev_3"]);
      } finally {
        observer.dispose();
        {
          const ownerRow = (row: typeof beforeRetire) =>
            row && {
              id: row.id,
              wireName: row.wireName,
              state: row.state,
              pid: row.pid,
              stopReason: row.stopReason,
              executionGeneration: row.executionGeneration,
              spawnIncarnationId: row.spawnIncarnationId,
              startPending: row.startPending,
              hasStartOwner: row.hasStartOwner,
              spawnTerminal: row.spawnTerminal,
            };
          const wire = fixture.runtimeWsProxy?.audit.map((row) => {
            const command:
              | (NonNullable<typeof row.message.command> & { deliveryAttemptId?: string })
              | undefined = row.message.command;
            const signal:
              | (NonNullable<typeof row.message.signal> & {
                  pid?: number;
                  exitCode?: number | null;
                  exitReason?: string;
                })
              | undefined = row.message.signal;
            return {
              sequence: row.sequence,
              direction: row.direction,
              kind: row.message.kind,
              commandId: row.message.commandId,
              accepted: row.message.accepted,
              command: command && {
                type: command.type,
                agentId: command.agentId,
                executionGeneration: command.executionGeneration,
                spawnIncarnationId: command.spawnIncarnationId,
                expectedExecutionGeneration: command.expectedExecutionGeneration,
                expectedSpawnIncarnationId: command.expectedSpawnIncarnationId,
                deliveryAttemptPresent: typeof command.deliveryAttemptId === "string",
              },
              signal: signal && {
                type: signal.type,
                agentId: signal.agentId,
                executionGeneration: signal.executionGeneration,
                spawnIncarnationId: signal.spawnIncarnationId,
                pid: signal.pid,
                exitCode: signal.exitCode,
                exitReason: signal.exitReason,
              },
            };
          });
          const evidencePath = testInfo.outputPath("team03-terminal-owner-audit.json");
          await writeFile(
            evidencePath,
            JSON.stringify(
              {
                retireWireBoundary,
                retireAuditBoundary,
                retiredStopSequence,
                beforeRetire: ownerRow(beforeRetire),
                afterRetire: ownerRow(afterRetire),
                pendingSnapshots,
                wire,
              },
              null,
              2,
            ),
          );
          // A direct copy survives Playwright's passing-test output cleanup.
          const retained = await mkdtemp(join(tmpdir(), "team03-evidence-"));
          const retainedPath = join(retained, "team03-terminal-owner-audit.json");
          await copyFile(evidencePath, retainedPath);
          await testInfo.attach("team03-terminal-owner-audit", {
            contentType: "application/json",
            path: retainedPath,
          });
        }
      }
    },
  );
});
