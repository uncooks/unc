// Covers TEAM-07.
import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  awaitsRelease,
  assigns,
  callsTool,
  commits,
  countPromptOccurrences,
  editsFiles,
  finishesAssignment,
  readAgentAudit,
  readAgentPrompts,
  readAgentSessionHistory,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState, worktreeHead } from "./helpers/behavioral-state";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";

const ASSIGNMENTS = [
  "TEAM07 idle assignment",
  "TEAM07 busy assignment",
  "TEAM07 waiting assignment",
];
const STORED = "TEAM07 stored chat while paused";
const BOUND = "TEAM07 delivery boundary after resume";

test("TEAM-07 Pause and resume a team without losing its work", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      runtimeWsProxy: true,
      expectedBackgroundDiagnostics: [
        /^tRPC 412: http:\/\/127\.0\.0\.1:\d+\/api\/trpc\/task\.resumeTask\?batch=1$/,
        /^console: Failed to load resource: the server responded with a status of 412 \(Precondition Failed\)$/,
        /^tRPC error PRECONDITION_FAILED: Cannot resume: runtime \S+ needs 4 agent slots, but only 2 are free \(the resume set exceeds maxAgents\)\.: http:\/\/127\.0\.0\.1:\d+\/api\/trpc\/task\.resumeTask\?batch=1$/,
      ],
      scenario: (unique, provider) => {
        const spec = behavioralScenario(unique, provider);
        spec.roles = spec.roles.filter((role) => role.name !== "Reviewer");
        spec.roles.push({
          name: "Dev",
          description: "Preserves assigned work",
          systemPrompt: "Follow the scripted assignment.",
          adapter: "opencode",
          model: "fake/scripted",
        });
        spec.workflow.roleNames = ["Dev"];
        const first = spec.tasks[0];
        if (!first) throw new Error("Task missing");
        first.requirePlanApproval = false;
        spec.tasks.push({ ...first, slug: "other-task", title: "TEAM07 competing task" });
        return spec;
      },
    },
    async (fixture) => {
      const { client, projectId } = fixture.seeded;
      const second = fixture.seeded.tasks[1];
      if (!second) throw new Error("Competing task missing");
      const state = behavioralState(fixture);
      const other = behavioralState({ seeded: fixture.seeded, task: second });
      const observer = observeBehavioralNotifications(page, fixture);
      const busy = fixture.gate("team07-busy");
      const competitor = fixture.gate("team07-other");
      await client.project.update.mutate({ id: projectId, memoryEnabled: false });
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# Team pause\n\nPreserve team work across a user pause."))
            .on(
              PLAN_APPROVED,
              assigns({ worker: "dev", content: ASSIGNMENTS[0] ?? "missing idle assignment" }),
              callsTool("add_worker", { agent_id: "dev", n: 2, assignments: ASSIGNMENTS.slice(1) }),
              responds("Team accepted."),
            )
            .onEach(/^continue$/m, responds("Coordinator continued."))
            .onEach(/\[assignment #\d+ finished\]/, responds("Idle assignment outcome retained."))
            .on(STORED, responds("Stored message received."))
            .on(BOUND, responds("Resume boundary reached."))
            .onEach(
              /^\d+ workers? (?:has|have) \d+ commits? on their own branches/,
              responds("Keep the team worktrees."),
            ),
        ).build(),
      );
      await fixture.program(
        "dev",
        idleReplies(
          script()
            .turn(
              editsFiles({ "team07-idle.txt": "idle worker retained\n" }),
              commits("TEAM07 idle commit", ["team07-idle.txt"]),
              finishesAssignment({ outcome: "Idle worker committed its retained change." }),
              responds("Idle assignment retained."),
            )
            .onEach(/^continue$/m, responds("Idle worker continued.")),
        ).build(),
      );
      await fixture.program(
        "dev_2",
        idleReplies(
          script()
            .turn(
              editsFiles({ "team07-busy.txt": "busy worker retained\n" }),
              commits("TEAM07 busy commit", ["team07-busy.txt"]),
              awaitsRelease(busy, { busy: true, timeoutMs: 120_000 }),
              responds("Busy work released."),
            )
            .onEach(/^continue$/m, responds("Busy worker continued.")),
        ).build(),
      );
      await fixture.program(
        "dev_3",
        idleReplies(script().turn(responds("Waiting assignment received."))).build(),
      );
      await fixture.program(
        "coordinator",
        script()
          .turn(awaitsRelease(competitor, { busy: true, timeoutMs: 120_000 }))
          .build(),
        second,
      );
      const agent = async (wireName: string, source = state) => {
        const row = (await source.agents()).agents.find(
          (candidate) => candidate.wireName === wireName,
        );
        if (!row) throw new Error(`Missing ${wireName}`);
        return row;
      };
      const prompts = (handle: string) =>
        readAgentPrompts(fixture.fakeAgentDir, fixture.branch(handle));
      let runtimeId: string | undefined;
      try {
        await fixture.boot({
          beforeConnect: async (id) => {
            runtimeId = id;
            await client.e2e.setRuntimeMaxAgents.mutate({ projectId, runtimeId: id, maxAgents: 3 });
          },
        });
        const proxy = fixture.runtimeWsProxy;
        if (!proxy) throw new Error("Wire audit proxy missing");
        proxy.beginAudit();
        await fixture.go();
        await state.waitForPhase("execute");
        await fixture.waitForGate(busy);
        await observer.waitForTurn("dev", ASSIGNMENTS[0] ?? "missing assignment");
        await observer.waitForTurn("coordinator", PLAN_APPROVED);
        await expect.poll(async () => (await agent("dev")).state).toBe("idle");
        // Fake-agent progress precedes persistence of the provider session signal.
        await expect
          .poll(
            async () => {
              const live = await Promise.all(
                ["coordinator", "dev", "dev_2"].map((handle) => agent(handle)),
              );
              return live.every((row) => row.pid !== null && row.sessionId !== null);
            },
            { timeout: 60_000 },
          )
          .toBe(true);
        const started = await Promise.all(
          ["coordinator", "dev", "dev_2"].map((handle) => agent(handle)),
        );
        const waiting = await agent("dev_3");
        const incarnations = new Map<number, string>();
        for (const row of started) {
          const incarnation = proxy.audit.find(
            (entry) =>
              entry.direction === "runtime" &&
              entry.message.signal?.type === "AgentSpawned" &&
              entry.message.signal.agentId === String(row.id),
          )?.message.signal?.spawnIncarnationId;
          if (!incarnation) throw new Error(`Missing real spawn identity for ${row.wireName}`);
          incarnations.set(row.id, incarnation);
        }
        const startEffects = () =>
          client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["runtime_spawn"],
            observe: true,
            limit: 128,
          });
        const waitingEffect = (await startEffects()).find(
          (row) => row.target === String(waiting.id) && row.state === "pending",
        );
        if (!waitingEffect) throw new Error("Ordinary accepted launch effect missing");
        const beforeTodos = (await client.task.todoSlice.query(state.owner)).todos;
        const idleHead = await worktreeHead(started[1]?.worktreePath ?? "");
        const busyHead = await worktreeHead(started[2]?.worktreePath ?? "");
        await state.waitForCommit({
          agentId: started[1]?.id ?? 0,
          branch: fixture.branch("dev"),
          sha: idleHead,
        });
        await state.waitForCommit({
          agentId: started[2]?.id ?? 0,
          branch: fixture.branch("dev_2"),
          sha: busyHead,
        });
        await test.step("TEAM-07-Team-Ready", async () => {
          expect(started.every((row) => row.pid !== null && row.sessionId !== null)).toBe(true);
          expect(waiting.pid).toBeNull();
          expect(await prompts("dev_3")).toEqual([]);
          await expect
            .poll(
              async () =>
                (await state.agentSlice()).agents.find((row) => row.id === waiting.id)?.slotWait,
            )
            .toMatchObject({ runtimeId: fixture.runtimeId });
        });
        await fixture.navigate(second);
        await fixture.go();
        await other.waitForPhase("plan");
        const otherAgent = await agent("coordinator", other);
        expect(otherAgent.pid).toBeNull();
        await fixture.navigate();
        const pauseSequence = proxy.audit.length;
        await test.step("TEAM-07-Pause-Retains-Work", async () => {
          await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
          await page.getByRole("button", { name: "Pause", exact: true }).hover();
          await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(
            "Pausing stops all running agents on this task",
          );
          await page.getByRole("button", { name: "Pause", exact: true }).click();
          await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeEnabled();
          await expect(
            page
              .locator("main")
              .getByRole("status")
              .filter({ hasText: /^Paused$/ }),
          ).toBeVisible();
          const pausedDot = page
            .getByTestId(`sidebar-task-link-${fixture.task.id}`)
            .getByRole("img", { name: "Paused", exact: true });
          await expect(pausedDot).toBeVisible();
          await expect(pausedDot).toHaveClass(/\bdone\b/);
          await expect(pausedDot).not.toHaveClass(/pulse-soft/);
          await expect
            .poll(
              async () => (await state.agents()).agents.filter((row) => row.pid !== null).length,
              { timeout: 60_000 },
            )
            .toBe(0);
          expect((await state.task())?.taskState).toMatchObject({ phase: "execute" });
          expect((await startEffects()).find((row) => row.id === waitingEffect.id)).toMatchObject({
            state: "dead",
            lastError: "Task paused by user.",
            retryAttempts: waitingEffect.retryAttempts,
          });
          for (const before of started) {
            const after = await agent(before.wireName);
            expect(after).toMatchObject({
              sessionId: before.sessionId,
              worktreePath: before.worktreePath,
              branchName: before.branchName,
            });
            const stop = proxy.audit
              .slice(pauseSequence)
              .find(
                (row) =>
                  row.direction === "command" &&
                  row.message.command?.type === "StopAgent" &&
                  row.message.command.agentId === String(before.id),
              );
            expect(stop?.message.command).toMatchObject({
              keepWorktree: true,
              expectedExecutionGeneration: before.executionGeneration,
              expectedSpawnIncarnationId: incarnations.get(before.id),
            });
            await expect
              .poll(
                async () =>
                  (
                    await readAgentAudit(fixture.fakeAgentDir, fixture.branch(before.wireName))
                  ).filter((row) => row.path === "/process/exit").length,
              )
              .toBeGreaterThan(0);
          }
          expect(await worktreeHead(started[1]?.worktreePath ?? "")).toBe(idleHead);
          expect(await worktreeHead(started[2]?.worktreePath ?? "")).toBe(busyHead);
          expect(
            await readFile(join(started[2]?.worktreePath ?? "", "team07-busy.txt"), "utf8"),
          ).toBe("busy worker retained\n");
          expect(
            (await client.task.todoSlice.query(state.owner)).todos
              .filter((row) => row.kind === "assignment")
              .map((row) => ({ seq: row.seq, completed: row.completed, content: row.content })),
          ).toEqual(
            beforeTodos
              .filter((row) => row.kind === "assignment")
              .map((row) => ({ seq: row.seq, completed: row.completed, content: row.content })),
          );
        });
        await test.step("TEAM-07-Exact-Exit-Feeds-FIFO", async () => {
          await fixture.waitForGate(competitor, 60_000);
          const start = proxy.audit.find(
            (row) =>
              row.message.command?.type === "SpawnAgent" &&
              row.message.command.agentId === String(otherAgent.id),
          );
          if (!start) throw new Error("Competing spawn command missing");
          expect(
            proxy.audit
              .slice(pauseSequence, start.sequence)
              .some(
                (row) =>
                  row.direction === "runtime" &&
                  row.message.signal?.type === "AgentExited" &&
                  started.some(
                    (agent) =>
                      String(agent.id) === row.message.signal?.agentId &&
                      agent.executionGeneration === row.message.signal.executionGeneration &&
                      incarnations.get(agent.id) === row.message.signal.spawnIncarnationId,
                  ),
              ),
          ).toBe(true);
          expect(await prompts("dev_3")).toEqual([]);
        });
        await test.step("TEAM-07-Chat-Stored-No-Execution", async () => {
          const prior = await Promise.all(["coordinator", "dev", "dev_2", "dev_3"].map(prompts));
          await sendBehavioralChat(fixture, STORED);
          const assertPausedChat = async () => {
            await expect(page.getByTestId("paused-composer-notice")).toHaveText(
              "Messages are saved and will be delivered when you Resume.",
            );
            await expect(page.getByTestId("chat-waiting-for-resume")).toHaveText(
              "Waiting for Resume",
            );
            await expect(page.getByTestId("agent-status-line").getByRole("status")).toHaveText(
              "Paused",
            );
            const bubble = page.locator("[data-chat-event-id]").filter({ hasText: STORED });
            await expect(bubble).toHaveCount(1);
            await bubble.hover();
            await expect(
              bubble.getByRole("button", { name: "Interrupt and send now" }),
            ).toHaveCount(0);
            await expect(bubble.getByTestId("chat-message-cancel")).toBeVisible();
            const coordinator = page.getByTestId(`sidebar-agent-row-${started[0]?.id}`);
            const dot = coordinator.getByRole("img", { name: "Paused", exact: true });
            await expect(dot).toBeVisible();
            await expect(dot).toHaveClass(/\bdone\b/);
            await expect(dot).not.toHaveClass(/pulse/);
            await coordinator.getByRole("button").first().hover();
            const pausedTooltip = page
              .locator('[data-slot="tooltip-content"][data-open]')
              .filter({ hasText: "Paused" });
            await expect(pausedTooltip).toBeVisible();
            await expect(pausedTooltip).toContainText("Paused");
          };
          await assertPausedChat();
          const desktop = page.viewportSize();
          await page.setViewportSize({ width: 390, height: 844 });
          // Resume lives only in the task panel footer; at 390px that is the drawer.
          await page.getByRole("button", { name: "Open task panel", exact: true }).click();
          await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeInViewport();
          await page.keyboard.press("Escape");
          if (desktop) await page.setViewportSize(desktop);
          await page.reload();
          await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeEnabled();
          await assertPausedChat();
          expect((await state.task())?.taskState.pausedAt).not.toBeNull();
          expect(
            (await prompts("coordinator")).some((row) => row.promptText?.includes(STORED)),
          ).toBe(false);
          expect(await Promise.all(["coordinator", "dev", "dev_2", "dev_3"].map(prompts))).toEqual(
            prior,
          );
        });
        await test.step("TEAM-07-Resume-Capacity-Refused", async () => {
          await page.getByRole("button", { name: "Resume", exact: true }).click();
          await expect(
            page.getByText(/Cannot resume: runtime .* needs 4 agent slots, but only \d+ are free/),
          ).toBeVisible();
          await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeEnabled();
          expect((await state.task())?.taskState.pausedAt).not.toBeNull();
          expect((await state.agents()).agents.every((row) => row.pid === null)).toBe(true);
        });
        await test.step("TEAM-07-Resume-Exactly-Once", async () => {
          await client.e2e.setRuntimeMaxAgents.mutate({
            projectId,
            runtimeId: fixture.runtimeId,
            maxAgents: 5,
          });
          await fixture.release(busy);
          await page.getByRole("button", { name: "Resume", exact: true }).click();
          await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
          await expect
            .poll(
              async () => (await state.agents()).agents.filter((row) => row.pid !== null).length,
              { timeout: 60_000 },
            )
            .toBe(4);
          await observer.waitForTurn("coordinator", STORED);
          await expect(page.getByTestId("paused-composer-notice")).toHaveCount(0);
          await expect(page.getByTestId("chat-waiting-for-resume")).toHaveCount(0);
          await observer.waitForTurn("dev_3", ASSIGNMENTS[2] ?? "missing assignment");
          for (const before of started) await observer.waitForTurn(before.wireName, /^continue$/m);
          await sendBehavioralChat(fixture, BOUND);
          await observer.waitForTurn("coordinator", BOUND);
          for (const before of started) {
            const after = await agent(before.wireName);
            expect(after.sessionId).toBe(before.sessionId);
            expect(after.worktreePath).toBe(before.worktreePath);
            expect(after.executionGeneration).toBeGreaterThan(before.executionGeneration);
            const successor = proxy.audit
              .filter(
                (entry) =>
                  entry.direction === "runtime" &&
                  entry.message.signal?.type === "AgentSpawned" &&
                  entry.message.signal.agentId === String(before.id),
              )
              .at(-1)?.message.signal;
            expect(successor?.executionGeneration).toBe(after.executionGeneration);
            expect(successor?.spawnIncarnationId).not.toBe(incarnations.get(before.id));
            const history = await readAgentSessionHistory(
              fixture.fakeAgentDir,
              fixture.branch(before.wireName),
            );
            expect(history.createdIds).toHaveLength(1);
            expect(history.resumedIds).toContain(before.sessionId);
            expect(
              (await prompts(before.wireName)).flatMap(
                (row) => row.promptText?.match(/^continue$/gm) ?? [],
              ),
            ).toHaveLength(1);
          }
          expect(
            (await prompts("dev_3")).flatMap((row) => row.promptText?.match(/^continue$/gm) ?? []),
          ).toEqual([]);
          expect(
            countPromptOccurrences(await prompts("dev_3"), ASSIGNMENTS[2] ?? "missing assignment"),
          ).toBe(1);
          expect(countPromptOccurrences(await prompts("coordinator"), STORED)).toBe(1);
          expect(await worktreeHead(started[1]?.worktreePath ?? "")).toBe(idleHead);
          expect(await worktreeHead(started[2]?.worktreePath ?? "")).toBe(busyHead);
        });
        await testInfo.attach("TEAM07 provider session and delivery proof", {
          contentType: "application/json",
          body: JSON.stringify(
            await Promise.all(
              started.map(async (before) => ({
                agentId: before.id,
                wireName: before.wireName,
                predecessorGeneration: before.executionGeneration,
                successorGeneration: (await agent(before.wireName)).executionGeneration,
                session: await readAgentSessionHistory(
                  fixture.fakeAgentDir,
                  fixture.branch(before.wireName),
                ),
                continues: (await prompts(before.wireName)).flatMap(
                  (row) => row.promptText?.match(/^continue$/gm) ?? [],
                ).length,
                storedChat: countPromptOccurrences(await prompts(before.wireName), STORED),
              })),
            ),
            null,
            2,
          ),
        });
        await page.goto("about:blank");
      } finally {
        const wire = fixture.runtimeWsProxy?.audit;
        if (wire)
          await testInfo.attach("TEAM07 exact process wire audit", {
            contentType: "application/json",
            body: JSON.stringify(
              wire
                .filter(
                  (row) =>
                    ["SpawnAgent", "StopAgent"].includes(row.message.command?.type ?? "") ||
                    ["AgentSpawned", "AgentExited"].includes(row.message.signal?.type ?? ""),
                )
                .map((row) => ({
                  sequence: row.sequence,
                  direction: row.direction,
                  commandId: row.message.commandId,
                  command: row.message.command
                    ? {
                        type: row.message.command.type,
                        agentId: row.message.command.agentId,
                        executionGeneration: row.message.command.executionGeneration,
                        spawnIncarnationId: row.message.command.spawnIncarnationId,
                        sessionId: row.message.command.sessionId,
                        expectedExecutionGeneration:
                          row.message.command.expectedExecutionGeneration,
                        expectedSpawnIncarnationId: row.message.command.expectedSpawnIncarnationId,
                        keepWorktree: row.message.command.keepWorktree,
                      }
                    : undefined,
                  signal: row.message.signal,
                })),
              null,
              2,
            ),
          });
        if (runtimeId)
          await client.e2e.setRuntimeMaxAgents.mutate({ projectId, runtimeId, maxAgents: null });
      }
    },
  );
});
