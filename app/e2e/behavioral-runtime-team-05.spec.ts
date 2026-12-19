// Covers TEAM-05.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  assigns,
  awaitsRelease,
  bagRef,
  callsTool,
  capturesInheritedText,
  commits,
  editsFiles,
  finishesAssignment,
  readAgentAudit,
  readAgentPrompts,
  readAgentSession,
  readAgentTurns,
  responds,
  script,
  stopsAgent,
  submitsPlan,
} from "./helpers/agent-script";
import { agentMenuAction } from "./helpers/behavioral-errors";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState, worktreeHead } from "./helpers/behavioral-state";

interface ForkResult {
  forks: { agent_id: string; status: string; error?: string; message?: string }[];
}
interface CoordinatorBag {
  inheritedFork: ForkResult;
  capacityFork: ForkResult;
  added: { workers: { agent_id: string; status: string }[] };
}
interface ClaudeSessionMetadata {
  sessionId: string;
  sessionPath: string;
  cwd: string;
  resumedId: string | null;
  inheritedMessages: {
    sessionId: string;
    cwd: string;
    type: string;
    message?: { content: string };
  }[];
}

const BUSY_FORK = "TEAM-05: try busy fork";
const INHERIT_FORK = "TEAM-05: fork inherited context";
const CAPACITY_FORK = "TEAM-05: fork at capacity";
const CAPACITY_ADD = "TEAM-05: add at capacity";
const STOP_FORK = "TEAM-05: stop dev_2";
const STOP_CAPACITY_FORK = "TEAM-05: stop dev_3";
const ASSIGNMENT_B =
  "Assignment B: report the TEAM_SENTINEL value from your inherited conversation.";
const ASSIGNMENT_C = "Assignment C: report that the freed runtime slot reached this worker.";

test("TEAM-05 Forking and runtime capacity", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      adapters: ["opencode", "claude"],
      scenario: (unique, provider) => {
        const spec = behavioralScenario(unique, provider);
        spec.roles = spec.roles.filter((role) => role.name !== "Reviewer");
        spec.roles.push({
          name: "Dev",
          description: "Implements fork assignments",
          systemPrompt: "Follow the scripted assignment.",
          adapter: "claude",
          model: "sonnet",
        });
        spec.workflow.roleNames = ["Dev"];
        const task = spec.tasks[0];
        if (!task) throw new Error("Scenario task missing");
        task.requirePlanApproval = false;
        return spec;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const { client, projectId } = fixture.seeded;
      await client.project.update.mutate({ id: projectId, memoryEnabled: false });
      const observer = observeBehavioralNotifications(page, fixture);
      const sourceWorking = fixture.gate("team-05-source-working");
      const commitObserved = fixture.gate("team-05-source-commit-observed");
      const sentinel = crypto.randomUUID();
      let runtimeId: string | undefined;
      let sourceHead = "";
      const coordinatorBag = async () =>
        (
          await readAgentSession<CoordinatorBag>(
            fixture.fakeAgentDir,
            fixture.branch("coordinator"),
          )
        ).bag;
      const agent = async (wireName: string) => {
        const row = (await state.agents()).agents.find(
          (candidate) => candidate.wireName === wireName,
        );
        if (!row) throw new Error(`Agent ${wireName} missing`);
        return row;
      };
      const effects = (
        kinds: ("agent_spawn_request" | "runtime_spawn" | "runtime_stop")[],
        observe = true,
      ) => client.e2e.dispatchTaskEffects.mutate({ ...state.owner, kinds, limit: 128, observe });
      const waitForIdle = async (wireName: string) => {
        await expect
          .poll(
            async () => {
              const row = await agent(wireName);
              return { state: row.state, live: row.pid !== null, session: row.sessionId !== null };
            },
            { timeout: 40_000 },
          )
          .toEqual({ state: "idle", live: true, session: true });
      };
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# Fork task\n\nExercise inherited context and runtime capacity."))
            .on(
              PLAN_APPROVED,
              assigns({
                worker: "dev",
                content: `Assignment A: commit a source change. TEAM_SENTINEL=${sentinel}`,
              }),
              responds("Source assignment sent."),
            )
            .on(
              BUSY_FORK,
              callsTool(
                "fork_agent",
                { source_agent_id: "dev", n: 1, assignments: [ASSIGNMENT_B] },
                { expectError: "source agent must be idle to fork" },
              ),
              responds("Busy fork refused."),
            )
            .on(
              INHERIT_FORK,
              callsTool(
                "fork_agent",
                { source_agent_id: "dev", n: 1, assignments: [ASSIGNMENT_B] },
                { saveAs: "inheritedFork" },
              ),
              responds("Inherited fork started."),
            )
            .on(
              CAPACITY_FORK,
              callsTool(
                "fork_agent",
                { source_agent_id: "dev", n: 1, assignments: [ASSIGNMENT_B] },
                { saveAs: "capacityFork" },
              ),
              responds("Capacity fork checked."),
            )
            .on(
              CAPACITY_ADD,
              callsTool(
                "add_worker",
                { agent_id: "dev", n: 1, assignments: [ASSIGNMENT_C] },
                { saveAs: "added" },
              ),
              responds("Fresh worker waiting for a slot."),
            )
            .on(STOP_FORK, stopsAgent({ worker: "dev_2" }), responds("Fork stop requested."))
            .on(
              STOP_CAPACITY_FORK,
              stopsAgent({ worker: "dev_3" }),
              responds("Capacity fork stop requested."),
            )
            .onEach(/\[assignment #\d+ finished\]/, responds("Worker outcome received."))
            .onEach(
              /^\d+ workers? (?:has|have) \d+ commits? on their own branches/,
              responds("Keep the source worktree for the fork checks."),
            ),
        ).build(),
      );
      await fixture.program(
        "dev",
        idleReplies(
          script().turn(
            awaitsRelease(sourceWorking, { busy: true, timeoutMs: 120_000 }),
            editsFiles({ "src/tray/fork-source.ts": "export const forkSource = true;\n" }),
            commits("Record the source fork change", ["src/tray/fork-source.ts"]),
            awaitsRelease(commitObserved, { busy: true, timeoutMs: 120_000 }),
            finishesAssignment({ outcome: "Source change committed for the fork." }),
            responds("Source assignment complete."),
          ),
        ).build(),
      );
      for (const handle of ["dev_2", "dev_3"]) {
        await fixture.program(
          handle,
          idleReplies(
            script().turn(
              capturesInheritedText("TEAM_SENTINEL=([0-9a-f-]+)", "inheritedSentinel"),
              callsTool("list_todos", {}, { saveAs: "openTodos" }),
              callsTool("finish_assignment", {
                id: bagRef("openTodos.yours.0.id"),
                outcome: bagRef("inheritedSentinel"),
              }),
              responds("Inherited conversation reported."),
            ),
          ).build(),
        );
      }
      await fixture.program(
        "dev_4",
        idleReplies(
          script().turn(
            finishesAssignment({ outcome: "The freed runtime slot reached dev_4." }),
            responds("Fresh worker received its assignment."),
          ),
        ).build(),
      );
      try {
        await fixture.boot();
        await fixture.go();
        await state.waitForPhase("execute");
        await fixture.waitForGate(sourceWorking);
        runtimeId = (await agent("coordinator")).runtimeId ?? undefined;
        if (!runtimeId) throw new Error("Runtime missing");
        const catalog = (await client.runtime.list.query()).find((row) => row.id === runtimeId);
        expect(
          catalog?.availableAdapters
            .find((adapter) => adapter.id === "claude")
            ?.models.some((model) => model.id === "sonnet"),
        ).toBe(true);

        await test.step("TEAM-05-Fork-Busy-Refused", async () => {
          expect((await agent("dev")).state).toBe("working");
          await sendBehavioralChat(fixture, BUSY_FORK);
          await observer.waitForTurn("coordinator", BUSY_FORK);
          const turn = (
            await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))
          ).find((row) => row.input.includes(BUSY_FORK));
          expect(turn?.toolCalls.find((call) => call.name === "fork_agent")).toMatchObject({
            expectedError: "source agent must be idle to fork",
          });
          expect((await state.agents()).agents.some((row) => row.wireName === "dev_2")).toBe(false);
        });

        await fixture.release(sourceWorking);
        await fixture.waitForGate(commitObserved);
        const source = await agent("dev");
        sourceHead = await worktreeHead(source.worktreePath);
        await state.waitForCommit({
          agentId: source.id,
          branch: fixture.branch("dev"),
          sha: sourceHead,
        });
        await fixture.release(commitObserved);
        await observer.waitForTurn("dev", /Assignment A:/);
        await waitForIdle("dev");
        await waitForIdle("coordinator");

        await test.step("TEAM-05-Fork-Inherits", async () => {
          await sendBehavioralChat(fixture, INHERIT_FORK);
          await observer.waitForTurn("coordinator", INHERIT_FORK);
          expect((await coordinatorBag()).inheritedFork).toEqual({
            forks: [{ agent_id: "dev_2", status: "spawned" }],
          });
          await observer.waitForTurn("dev_2", /Assignment B:/);
          await waitForIdle("dev_2");
          const fork = await agent("dev_2");
          expect(fork.sessionId).not.toBe(source.sessionId);
          expect(fork.agentConfig.type).toBe("claude");
          expect(await worktreeHead(fork.worktreePath)).toBe(sourceHead);
          const firstInput = (
            await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("dev_2"))
          )[0];
          expect(firstInput?.promptText).toMatch(
            /^You have been forked from @dev into a new worktree at/,
          );
          expect(firstInput?.promptText).not.toContain(sentinel);
          const metadata = JSON.parse(
            await readFile(
              join(fixture.fakeAgentDir, "claude-sessions", `${fork.sessionId}.json`),
              "utf8",
            ),
          ) as ClaudeSessionMetadata;
          expect(metadata).toMatchObject({
            sessionId: fork.sessionId,
            resumedId: fork.sessionId,
            cwd: fork.worktreePath,
          });
          expect(metadata.inheritedMessages.length).toBeGreaterThan(0);
          expect(
            metadata.inheritedMessages.every(
              (row) => row.sessionId === fork.sessionId && row.cwd === fork.worktreePath,
            ),
          ).toBe(true);
          const jsonl = await readFile(metadata.sessionPath, "utf8");
          expect(jsonl).toContain(sentinel);
          expect(jsonl).not.toContain(source.sessionId ?? "missing source session");
          const finish = (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("dev_2")))
            .flatMap((turn) => turn.toolCalls)
            .find((call) => call.name === "finish_assignment");
          expect(finish?.arguments).toMatchObject({ outcome: sentinel });
          const todos = await client.task.todoSlice.query(state.owner);
          expect(
            todos.todos.find((row) => row.targetAgentId === fork.id && row.kind === "assignment")
              ?.resolution,
          ).toBe(sentinel);
        });

        await waitForIdle("coordinator");
        await waitForIdle("dev");
        await waitForIdle("dev_2");
        await expect
          .poll(
            async () =>
              (await effects(["agent_spawn_request", "runtime_spawn"])).filter(
                (row) => row.state !== "succeeded",
              ),
            { timeout: 40_000 },
          )
          .toEqual([]);
        expect(
          (await state.agents()).agents.filter(
            (row) =>
              row.runtimeId === runtimeId && ["idle", "working", "dreaming"].includes(row.state),
          ),
        ).toHaveLength(3);
        await client.e2e.setRuntimeMaxAgents.mutate({ projectId, runtimeId, maxAgents: 3 });

        await test.step("TEAM-05-Capacity-Fork-Waiting", async () => {
          await sendBehavioralChat(fixture, CAPACITY_FORK);
          await observer.waitForTurn("coordinator", CAPACITY_FORK);
          const capacityResult = (await coordinatorBag()).capacityFork;
          expect(capacityResult).toEqual({
            forks: [
              { agent_id: "dev_3", status: "waiting", message: "waiting for a free agent slot" },
            ],
          });
          const waitingFork = await agent("dev_3");
          expect(waitingFork).toMatchObject({ state: "unknown", pid: null });
          const chip = page
            .getByTestId(`sidebar-agent-row-${String(waitingFork.id)}`)
            .locator(".agent-chip");
          await expect(chip.locator(".dot")).toHaveClass(/inactive/);
          await expect(chip.locator(".dot")).toHaveClass(/pulse-soft/);
          await chip.hover();
          await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
            `Waiting for a free agent slot on ${catalog?.name ?? runtimeId} (3/3 in use)`,
          );
          await page.mouse.move(0, 0);
          expect(
            (await readAgentAudit(fixture.fakeAgentDir, fixture.branch("dev_3"))).filter(
              (row) => row.path === "/process/start",
            ),
          ).toHaveLength(0);
        });

        await test.step("TEAM-05-Capacity-Add-Queued", async () => {
          await sendBehavioralChat(fixture, CAPACITY_ADD);
          await observer.waitForTurn("coordinator", CAPACITY_ADD);
          expect((await coordinatorBag()).added).toEqual({
            workers: [{ agent_id: "dev_4", status: "spawned" }],
          });
          const fresh = await agent("dev_4");
          expect(fresh.pid).toBeNull();
          expect(
            (await readAgentAudit(fixture.fakeAgentDir, fixture.branch("dev_4"))).filter(
              (row) => row.path === "/process/start",
            ),
          ).toHaveLength(0);
          expect(
            await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("dev_4")),
          ).toHaveLength(0);
          const todos = await client.task.todoSlice.query(state.owner);
          expect(
            todos.todos.find((row) => row.targetAgentId === fresh.id && row.kind === "assignment"),
          ).toMatchObject({ completed: false, content: ASSIGNMENT_C });
          await expect
            .poll(
              async () => (await effects(["runtime_spawn"])).find((row) => row.state === "pending"),
              { timeout: 40_000 },
            )
            .toMatchObject({ lastError: null, retryAttempts: 0, retryNotBefore: null });
          // slotWait is projected only from an exact start owner marked capacity_waiting_since.
          await expect
            .poll(
              async () =>
                (await state.agentSlice()).agents.find((row) => row.id === fresh.id)?.slotWait,
              { timeout: 40_000 },
            )
            .toMatchObject({ runtimeId });
        });

        await test.step("TEAM-05-Capacity-Frees", async () => {
          await sendBehavioralChat(fixture, STOP_FORK);
          await observer.waitForTurn("coordinator", STOP_FORK);
          await expect
            .poll(() => agent("dev_2"), { timeout: 40_000 })
            .toMatchObject({ state: "unknown", pid: null });
          await expect
            .poll(
              async () =>
                (await effects(["runtime_stop"], false)).every((row) => row.state === "succeeded"),
              { timeout: 40_000 },
            )
            .toBe(true);
          // The older waiting fork takes the first freed slot; the younger start keeps waiting.
          await expect
            .poll(async () => (await agent("dev_3")).pid, { timeout: 40_000 })
            .not.toBeNull();
          await observer.waitForTurn("dev_3", /Assignment B:/);
          await waitForIdle("dev_3");
          expect((await agent("dev_4")).pid).toBeNull();
          const admittedFork = await agent("dev_3");
          expect(admittedFork.sessionId).not.toBe(source.sessionId);
          const metadata = JSON.parse(
            await readFile(
              join(
                fixture.fakeAgentDir,
                "claude-sessions",
                `${admittedFork.sessionId ?? "missing-session"}.json`,
              ),
              "utf8",
            ),
          ) as ClaudeSessionMetadata;
          expect(metadata.inheritedMessages.length).toBeGreaterThan(0);
          expect(await readFile(metadata.sessionPath, "utf8")).toContain(sentinel);
          expect(await worktreeHead(admittedFork.worktreePath)).toBe(sourceHead);
          const todos = await client.task.todoSlice.query(state.owner);
          expect(
            todos.todos.find(
              (row) => row.targetAgentId === admittedFork.id && row.kind === "assignment",
            )?.resolution,
          ).toBe(sentinel);

          // A second stop releases the next slot for the younger add_worker demand.
          await sendBehavioralChat(fixture, STOP_CAPACITY_FORK);
          await observer.waitForTurn("coordinator", STOP_CAPACITY_FORK);
          await expect
            .poll(() => agent("dev_3"), { timeout: 40_000 })
            .toMatchObject({ state: "unknown", pid: null });
          await expect
            .poll(async () => (await agent("dev_4")).pid, { timeout: 40_000 })
            .not.toBeNull();
          const prompt = await observer.waitForPrompt("dev_4", /Assignment C:/);
          expect(prompt.promptText).toContain(ASSIGNMENT_C);
          await observer.waitForTurn("dev_4", /Assignment C:/);
          expect(await agent("dev_3")).toMatchObject({ state: "unknown", pid: null });
          for (const handle of ["coordinator", "dev", "dev_2", "dev_3", "dev_4"]) {
            const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle));
            expect(turns.every((turn) => turn.error === null && turn.matcher !== "fallback")).toBe(
              true,
            );
          }
        });
      } finally {
        if (runtimeId)
          await client.e2e.setRuntimeMaxAgents.mutate({ projectId, runtimeId, maxAgents: null });
        observer.dispose();
      }
    },
  );
});

// Covers TEAM-06.
test("TEAM-06 Waiting for a runtime agent slot", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const spec = behavioralScenario(unique, provider);
        spec.roles = spec.roles.filter((role) => role.name === "Coordinator");
        spec.workflow.roleNames = [];
        const first = spec.tasks[0];
        if (!first) throw new Error("Scenario task missing");
        first.slug = "slot-holder";
        first.title = "TEAM-06 Slot holder A";
        first.requirePlanApproval = false;
        spec.tasks.push({ ...first, slug: "slot-waiter", title: "TEAM-06 Slot waiter B" });
        return spec;
      },
    },
    async (fixture) => {
      const { client, projectId } = fixture.seeded;
      const second = fixture.seeded.tasks[1];
      if (!second) throw new Error("Waiting task missing");
      const holder = behavioralState(fixture);
      const waiter = behavioralState({ seeded: fixture.seeded, task: second });
      const holderGate = fixture.gate("team-06-holder-running");
      const waiterGate = fixture.gate("team-06-waiter-running");
      await client.project.update.mutate({ id: projectId, memoryEnabled: false });
      await fixture.program(
        "coordinator",
        script()
          .turn(awaitsRelease(holderGate, { busy: true, timeoutMs: 120_000 }))
          .build(),
      );
      await fixture.program(
        "coordinator",
        script()
          .turn(awaitsRelease(waiterGate, { busy: true, timeoutMs: 120_000 }))
          .build(),
        second,
      );
      const coordinator = async (state: ReturnType<typeof behavioralState>) => {
        const row = (await state.agents()).agents.find((agent) => agent.wireName === "coordinator");
        if (!row) throw new Error("Coordinator missing");
        return row;
      };
      const startEffects = () =>
        client.e2e.dispatchTaskEffects.mutate({
          ...waiter.owner,
          kinds: ["runtime_spawn", "runtime_wake"],
          limit: 128,
          observe: true,
        });
      let runtimeId: string | undefined;
      try {
        await fixture.boot({
          beforeConnect: async (id) => {
            runtimeId = id;
            await client.e2e.setRuntimeMaxAgents.mutate({ projectId, runtimeId: id, maxAgents: 1 });
          },
        });
        await test.step("TEAM-06-A-Running", async () => {
          await fixture.go();
          await fixture.waitForGate(holderGate);
          expect((await coordinator(holder)).pid).not.toBeNull();
        });
        const runtime = (await client.runtime.list.query()).find((row) => row.id === runtimeId);
        if (!runtime) throw new Error("Runtime missing");
        await test.step("TEAM-06-B-Waiting", async () => {
          await fixture.navigate(second);
          await fixture.go();
          await waiter.waitForPhase("plan");
          expect((await waiter.task())?.task).not.toHaveProperty("queueId");
          await expect
            .poll(
              async () =>
                (await waiter.agentSlice()).agents.find((row) => row.wireName === "coordinator")
                  ?.slotWait,
              { timeout: 40_000 },
            )
            .toMatchObject({ runtimeId: runtime.id, runtimeName: runtime.name });
          const waiting = await coordinator(waiter);
          expect(waiting.pid).toBeNull();
          const chip = page
            .getByTestId(`sidebar-agent-row-${String(waiting.id)}`)
            .locator(".agent-chip");
          await expect(chip.locator(".dot")).toHaveClass(/inactive/);
          await expect(chip.locator(".dot")).toHaveClass(/pulse-soft/);
          await chip.hover();
          await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
            `Waiting for a free agent slot on ${runtime.name} (1/1 in use)`,
          );
          await page.mouse.move(0, 0);
          const taskDot = page
            .getByTestId("sidebar-tasks-pane")
            .getByTestId(`sidebar-task-link-${second.id}`)
            .locator(".dot");
          await expect(taskDot).toHaveClass(/inactive/);
          await expect(taskDot).toHaveClass(/pulse-soft/);
        });
        const pending = (await startEffects()).find((effect) => effect.kind === "runtime_spawn");
        expect(pending).toMatchObject({ state: "pending", retryAttempts: 0, lastError: null });
        if (!pending) throw new Error("Waiting runtime start missing");
        const effectId = pending.id;
        await test.step("TEAM-06-Slot-Frees", async () => {
          await fixture.navigate();
          await agentMenuAction(page, (await coordinator(holder)).id, "Stop agent");
          await page
            .getByRole("alertdialog")
            .getByRole("button", { name: "Stop agent", exact: true })
            .click();
          // Observation only: no test-triggered sweep can start the waiting agent.
          await expect
            .poll(async () => (await coordinator(waiter)).pid, { timeout: 40_000 })
            .not.toBeNull();
          await fixture.waitForGate(waiterGate, 40_000);
          await fixture.navigate(second);
          await expect(
            page
              .getByTestId(`sidebar-agent-row-${String((await coordinator(waiter)).id)}`)
              .locator(".agent-chip .dot"),
          ).toHaveClass(/(?:^|\s)active(?:\s|$)/);
        });
        await test.step("TEAM-06-Uncharged", async () => {
          await expect
            .poll(async () => (await startEffects()).find((effect) => effect.id === effectId), {
              timeout: 40_000,
            })
            .toMatchObject({
              state: "succeeded",
              retryAttempts: pending.retryAttempts,
              retryNotBefore: pending.retryNotBefore,
              lastError: pending.lastError,
            });
          expect((await coordinator(waiter)).retryNotBefore).toBeNull();
          expect((await coordinator(waiter)).lastErrorKind).toBeNull();
        });
      } finally {
        if (runtimeId)
          await client.e2e.setRuntimeMaxAgents.mutate({ projectId, runtimeId, maxAgents: null });
      }
    },
  );
});
