// Covers TEAM-08.
import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  assigns,
  callsTool,
  finishesAssignment,
  readAgentAudit,
  readAgentPrompts,
  readAgentSession,
  readAgentSessionHistory,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const FORK = "TEAM08 accept two waiting forks";
const SOURCE = "TEAM08 ordinary source remains usable";
const NOTE = "TEAM08 unrelated ordinary todo";
const ASSIGNMENTS = ["TEAM08 cancelled fork assignment B", "TEAM08 cancelled fork assignment C"];
const NOTICE = /^Forks cancelled while paused:/;
interface Bag {
  forks: { forks: { agent_id: string; status: string; message?: string }[] };
}

test("TEAM-08 Pause terminally cancels never-started forks", async ({ page }, info) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      runtimeWsProxy: true,
      adapters: ["opencode", "claude"],
      expectedBackgroundDiagnostics: [
        /^tRPC 412: http:\/\/127\.0\.0\.1:\d+\/api\/trpc\/task\.resumeTask\?batch=1$/,
        /^console: Failed to load resource: the server responded with a status of 412 \(Precondition Failed\)$/,
        /^tRPC error PRECONDITION_FAILED: Cannot resume: runtime \S+ needs 2 agent slots, but only 1 are free \(the resume set exceeds maxAgents\)\.: http:\/\/127\.0\.0\.1:\d+\/api\/trpc\/task\.resumeTask\?batch=1$/,
      ],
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
      const { client, projectId } = fixture.seeded;
      const state = behavioralState(fixture);
      await client.project.update.mutate({ id: projectId, memoryEnabled: false });
      const observer = observeBehavioralNotifications(page, fixture);
      const agent = async (wireName: string) => {
        const row = (await state.agents()).agents.find((row) => row.wireName === wireName);
        if (!row) throw new Error(`Missing ${wireName}`);
        return row;
      };
      const prompts = (handle: string) =>
        readAgentPrompts(fixture.fakeAgentDir, fixture.branch(handle));
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# TEAM08\n\nRetain ordinary agents and cancel unstarted forks."))
            .on(
              PLAN_APPROVED,
              callsTool("create_todo", { content: NOTE }),
              assigns({ worker: "dev", content: "TEAM08 source assignment A" }),
              responds("Source assigned."),
            )
            .on(
              FORK,
              callsTool(
                "fork_agent",
                { source_agent_id: "dev", n: 2, assignments: ASSIGNMENTS },
                { saveAs: "forks" },
              ),
              responds("Two waiting forks accepted."),
            )
            .onEach(/^continue$/m, responds("Coordinator continued."))
            .onEach(NOTICE, responds("Cancelled forks recorded; do not re-fork."))
            .onEach(
              SOURCE,
              callsTool("ask_agent", { agent_id: "dev", content: SOURCE }),
              responds("Source input sent."),
            )
            .onEach(/\[assignment #\d+ finished\]/, responds("Source finished.")),
        ).build(),
      );
      await fixture.program(
        "dev",
        idleReplies(
          script()
            .turn(
              finishesAssignment({ outcome: "Source ready for fork." }),
              responds("Source idle."),
            )
            .onEach(/^continue$/m, responds("Ordinary source continued."))
            .onEach(SOURCE, responds("Ordinary source barrier is clear.")),
        ).build(),
      );
      for (const handle of ["dev_2", "dev_3"])
        await fixture.program(
          handle,
          script().turn(responds("ERROR: cancelled fork started.")).build(),
        );
      try {
        await fixture.boot();
        const proxy = fixture.runtimeWsProxy;
        if (!proxy) throw new Error("Missing wire audit");
        proxy.beginAudit();
        await fixture.go();
        await state.waitForPhase("execute");
        await observer.waitForTurn("dev", "TEAM08 source assignment A");
        for (const handle of ["coordinator", "dev"])
          await expect
            .poll(async () => ({
              state: (await agent(handle)).state,
              live: (await agent(handle)).pid !== null,
            }))
            .toEqual({ state: "idle", live: true });
        const ordinary = await Promise.all([agent("coordinator"), agent("dev")]);
        await client.e2e.setRuntimeMaxAgents.mutate({
          projectId,
          runtimeId: fixture.runtimeId,
          maxAgents: 2,
        });
        await test.step("TEAM-08-Accepted-Waiting", async () => {
          await sendBehavioralChat(fixture, FORK);
          await observer.waitForTurn("coordinator", FORK);
          const bag = (
            await readAgentSession<Bag>(fixture.fakeAgentDir, fixture.branch("coordinator"))
          ).bag;
          expect(bag.forks.forks).toEqual(
            ["dev_2", "dev_3"].map((agent_id) => ({
              agent_id,
              status: "waiting",
              message: "waiting for a free agent slot",
            })),
          );
          for (const handle of ["dev_2", "dev_3"]) {
            expect(await agent(handle)).toMatchObject({
              pid: null,
              state: "unknown",
              slotWait: { runtimeId: fixture.runtimeId, reason: "capacity" },
            });
            expect(await prompts(handle)).toEqual([]);
            expect(await readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle))).toEqual([]);
          }
        });
        const cancelled = await Promise.all([agent("dev_2"), agent("dev_3")]);
        const beforeTodos = (await client.task.todoSlice.query(state.owner)).todos;
        const note = beforeTodos.find((row) => row.content === NOTE);
        expect(note).toBeDefined();
        const pauseSequence = proxy.audit.length;
        await test.step("TEAM-08-Pause-Cancels-Forks", async () => {
          await page.getByRole("button", { name: "Pause", exact: true }).click();
          await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeEnabled();
          await expect
            .poll(async () => (await state.agents()).agents.every((row) => row.pid === null))
            .toBe(true);
          for (const before of ordinary) {
            expect(
              proxy.audit
                .slice(pauseSequence)
                .find(
                  (row) =>
                    row.message.command?.type === "StopAgent" &&
                    row.message.command.agentId === String(before.id),
                )?.message.command,
            ).toMatchObject({
              keepWorktree: true,
              expectedExecutionGeneration: before.executionGeneration,
              expectedSpawnIncarnationId: before.spawnIncarnationId,
            });
            await expect
              .poll(() =>
                proxy.audit
                  .slice(pauseSequence)
                  .some(
                    (row) =>
                      row.message.signal?.type === "AgentExited" &&
                      row.message.signal.agentId === String(before.id) &&
                      row.message.signal.spawnIncarnationId === before.spawnIncarnationId,
                  ),
              )
              .toBe(true);
          }
          const todos = (await client.task.todoSlice.query(state.owner)).todos;
          for (const fork of cancelled) {
            expect(await agent(fork.wireName)).toMatchObject({
              pid: null,
              stopReason: "retired",
              hasStartOwner: false,
              slotWait: null,
            });
            expect(
              todos.find(
                (row) => row.targetAgentId === fork.id && ASSIGNMENTS.includes(row.content),
              ),
            ).toMatchObject({ completed: true, resolution: "cancelled: task paused" });
            expect(await prompts(fork.wireName)).toEqual([]);
          }
          expect(todos.find((row) => row.seq === note?.seq)).toEqual(note);
          expect(
            (await prompts("coordinator")).some((row) =>
              (row.promptText ?? "").startsWith("Forks cancelled while paused:"),
            ),
          ).toBe(false);
        });
        await test.step("TEAM-08-Refused-Resume-No-Notice", async () => {
          await client.e2e.setRuntimeMaxAgents.mutate({
            projectId,
            runtimeId: fixture.runtimeId,
            maxAgents: 1,
          });
          await page.getByRole("button", { name: "Resume", exact: true }).click();
          await expect(
            page.getByText(/Cannot resume: runtime .* needs 2 agent slots, but only 1 are free/),
          ).toBeVisible();
          expect((await state.task())?.taskState.pausedAt).not.toBeNull();
          expect((await state.agents()).agents.every((row) => row.pid === null)).toBe(true);
          expect(
            (await prompts("coordinator")).some((row) =>
              (row.promptText ?? "").startsWith("Forks cancelled while paused:"),
            ),
          ).toBe(false);
        });
        await test.step("TEAM-08-Ordinary-Resume-One-Aggregate", async () => {
          await client.e2e.setRuntimeMaxAgents.mutate({
            projectId,
            runtimeId: fixture.runtimeId,
            maxAgents: 2,
          });
          await page.getByRole("button", { name: "Resume", exact: true }).click();
          await observer.waitForTurn("coordinator", NOTICE);
          for (const before of ordinary) {
            await expect.poll(async () => (await agent(before.wireName)).pid).toBeGreaterThan(0);
            expect(await agent(before.wireName)).toMatchObject({
              sessionId: before.sessionId,
              executionGeneration: before.executionGeneration + 1,
              worktreePath: before.worktreePath,
            });
            await expect
              .poll(
                async () =>
                  (await prompts(before.wireName)).flatMap(
                    (row) => row.promptText?.match(/^continue$/gm) ?? [],
                  ).length,
              )
              .toBe(1);
          }
          expect(await readAgentAudit(fixture.fakeAgentDir, fixture.branch("dev"))).toContainEqual(
            expect.objectContaining({
              method: "CLAUDE",
              path: "/session/resume",
              sessionId: ordinary[1].sessionId,
            }),
          );
          const commandId = crypto.randomUUID();
          const receipt = await client.task.resumeTask.mutate({ ...state.owner, commandId });
          expect(
            (await client.task.resumeTask.mutate({ ...state.owner, commandId })).commandOutcome,
          ).toEqual({ ...receipt.commandOutcome, replayed: true });
          await client.task.resumeTask.mutate({ ...state.owner, commandId: crypto.randomUUID() });
          await sendBehavioralChat(fixture, SOURCE);
          await observer.waitForTurn("dev", SOURCE);
          const notices = (await prompts("coordinator")).flatMap(
            (row) => row.promptText?.match(/^Forks cancelled while paused:.*$/gm) ?? [],
          );
          expect(notices).toHaveLength(1);
          expect(notices[0]).toContain("dev_2 (cancelled: task paused)");
          expect(notices[0]).toContain("dev_3 (cancelled: task paused)");
          for (const fork of cancelled) {
            expect(await agent(fork.wireName)).toMatchObject({
              pid: null,
              stopReason: "retired",
              hasStartOwner: false,
            });
            expect(
              await readAgentAudit(fixture.fakeAgentDir, fixture.branch(fork.wireName)),
            ).toEqual([]);
            expect(await prompts(fork.wireName)).toEqual([]);
            expect(
              proxy.audit.some(
                (row) =>
                  row.message.command?.type === "SpawnAgent" &&
                  row.message.command.agentId === String(fork.id),
              ),
            ).toBe(false);
          }
          expect(
            (await client.task.todoSlice.query(state.owner)).todos.find(
              (row) => row.seq === note?.seq,
            ),
          ).toEqual(note);
        });
        const path = info.outputPath("team08-runtime-proof.json");
        await writeFile(
          path,
          JSON.stringify(
            {
              runtimeId: fixture.runtimeId,
              ordinary,
              cancelled,
              todos: (await client.task.todoSlice.query(state.owner)).todos,
              providerAudits: await Promise.all(
                ordinary.map((row) =>
                  readAgentAudit(fixture.fakeAgentDir, fixture.branch(row.wireName)),
                ),
              ),
              wire: proxy.audit,
              sessions: await Promise.all(
                ordinary.map((row) =>
                  readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch(row.wireName)),
                ),
              ),
            },
            null,
            2,
          ),
        );
        await info.attach("TEAM08 cancellation and ordinary resume proof", {
          path,
          contentType: "application/json",
        });
        await page.goto("about:blank");
      } finally {
        await client.e2e.setRuntimeMaxAgents.mutate({
          projectId,
          runtimeId: fixture.runtimeId,
          maxAgents: null,
        });
      }
    },
  );
});
