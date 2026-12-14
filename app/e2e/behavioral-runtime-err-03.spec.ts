// Covers ERR-03.
import { expect, test } from "@playwright/test";
import {
  errors,
  readAgentAudit,
  readAgentPrompts,
  readAgentSessionHistory,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { agentMenuAction, errorEvidence, errorScenario } from "./helpers/behavioral-errors";
import { PLAN_APPROVED } from "./helpers/behavioral-programs";
import { advanceAgentRetry } from "./helpers/behavioral-retry";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";

test("ERR-03 Quota pause and resume", async ({ page }, info) => {
  test.setTimeout(300_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      runtimeWsProxy: true,
      scenario: (unique) => {
        const scenario = errorScenario(unique);
        scenario.roles = scenario.roles.filter((role) => role.name === "Coordinator");
        scenario.workflow.roleNames = [];
        return scenario;
      },
    },
    async (fixture) => {
      const evidence = errorEvidence(fixture);
      const { client, projectId } = fixture.seeded;
      await client.project.update.mutate({
        id: projectId,
        memoryEnabled: false,
        autoResumeOnQuota: true,
      });
      const resetAt = new Date((Math.floor(Date.now() / 1000) + 3600) * 1000);
      await fixture.program(
        "coordinator",
        script()
          .turn(submitsPlan("# Plan\n\nExercise quota pause and recovery."))
          .on(PLAN_APPROVED, responds("Warm."))
          .on("err-03-no-reset", errors("quota_exceeded"))
          .on("err-03-recover", responds("Recovered."))
          .on("err-03-enabled", errors("quota_exceeded", { resetAt: resetAt.toISOString() }))
          .on("continue", responds("Resumed."))
          .on("err-03-disabled", errors("quota_exceeded", { resetAt: resetAt.toISOString() }))
          .on("err-03-user-pause", errors("quota_exceeded", { resetAt: resetAt.toISOString() }))
          .on("continue", responds("Explicitly resumed after quota reset."))
          .build(),
      );
      await fixture.boot();
      const wire = fixture.runtimeWsProxy;
      if (!wire) throw new Error("Runtime command audit missing");
      wire.beginAudit();
      const quotaMode = async (paused: boolean) => {
        await expect
          .poll(
            async () => (await evidence.state.task())?.taskState.mode.includes("quota_paused"),
            { timeout: 40_000 },
          )
          .toBe(paused);
      };
      await fixture.go();
      await evidence.state.waitForPhase("execute");
      const warm = await evidence.idle();
      await test.step("ERR-03-No-Reset-Needs-User", async () => {
        await sendBehavioralChat(fixture, "err-03-no-reset");
        expect((await evidence.error("quota_exceeded")).pid).toBe(warm.pid);
        await evidence.health("degraded");
        await quotaMode(false);
        await sendBehavioralChat(fixture, "err-03-recover");
        expect((await evidence.idle()).pid).toBe(warm.pid);
        await evidence.health("healthy");
        expect(await evidence.promptCount("err-03-recover")).toBe(1);
      });
      await test.step("ERR-03-Quota-Paused", async () => {
        await sendBehavioralChat(fixture, "err-03-enabled");
        const failed = await evidence.error("quota_exceeded", "coordinator", true);
        expect(failed.retryNotBefore).toEqual(resetAt);
        await quotaMode(true);
        await expect
          .poll(
            async () =>
              (await client.task.entity.query({ projectId, id: fixture.task.id }))
                ?.quotaPausedUntil,
          )
          .toEqual(resetAt);
        await evidence.health("healthy");
      });
      await test.step("ERR-03-Resume-At-Reset", async () => {
        await advanceAgentRetry(fixture, "coordinator", { seconds: 3601 });
        await evidence.idle();
        await evidence.resumed();
        const continues = (
          await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator"))
        ).filter((row) => row.promptText === "continue");
        expect(continues).toHaveLength(1);
        expect(continues[0]?.pid).toBe((await evidence.agent()).pid);
        await quotaMode(false);
        await evidence.health("healthy");
      });
      await test.step("ERR-03-Disabled-No-Auto-Resume", async () => {
        await client.project.update.mutate({ id: projectId, autoResumeOnQuota: false });
        await sendBehavioralChat(fixture, "err-03-disabled");
        expect(
          (await evidence.error("quota_exceeded", "coordinator", true)).retryNotBefore,
        ).toEqual(resetAt);
        expect((await evidence.agent()).autoResumeOnQuota).toBe(false);
        await quotaMode(true);
        await evidence.health("degraded");
        await page
          .getByTestId(`sidebar-agent-row-${String(warm.id)}`)
          .getByRole("button", { name: /Coordinator/ })
          .hover();
        await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
          "Automatic quota resume is disabled. Press Start to try again.",
        );
        await page.mouse.move(0, 0);
      });
      await test.step("ERR-03-No-Auto-Resume", async () => {
        await advanceAgentRetry(fixture, "coordinator", {
          seconds: 3601,
          expectReplacement: false,
        });
        expect((await evidence.agent()).autoResumeOnQuota).toBe(false);
        await evidence.error("quota_exceeded", "coordinator", true);
        await quotaMode(false);
        await evidence.health("degraded");
      });
      await test.step("ERR-03-Start-Resumes", async () => {
        const before = await evidence.agent();
        const prompts = await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator"));
        await agentMenuAction(page, before.id, "Start agent");
        const replacement = await evidence.idle();
        expect(replacement.pid).not.toBe(before.pid);
        expect(replacement.executionGeneration).toBe(before.executionGeneration);
        const audit = await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"));
        const exit = audit.find((row) => row.path === "/process/exit" && row.pid === before.pid);
        expect(exit).toBeDefined();
        expect(
          audit.filter(
            (row) => row.path === "/process/start" && row.sequence > (exit?.sequence ?? Infinity),
          ),
        ).toHaveLength(1);
        await evidence.resumed();
        expect(await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator"))).toEqual(
          prompts,
        );
        await quotaMode(false);
        await evidence.health("healthy");
      });
      await test.step("ERR-03-User-Pause-Blocks-Reset", async () => {
        await client.project.update.mutate({ id: projectId, autoResumeOnQuota: true });
        await sendBehavioralChat(fixture, "err-03-user-pause");
        const before = await evidence.error("quota_exceeded", "coordinator", true);
        const history = await readAgentSessionHistory(
          fixture.fakeAgentDir,
          fixture.branch("coordinator"),
        );
        const wireCutoff = wire.audit.length;
        await page.getByRole("button", { name: "Pause", exact: true }).click();
        await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
        await expect.poll(async () => (await evidence.agent()).pid).toBeNull();
        await expect
          .poll(
            async () =>
              (await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"))).filter(
                (row) => row.path === "/process/exit",
              ).length,
          )
          .toBe(history.resumedIds.length + 1);
        const stop = wire.audit
          .slice(wireCutoff)
          .find(
            (row) =>
              row.direction === "command" &&
              row.message.command?.type === "StopAgent" &&
              row.message.command.agentId === String(before.id),
          );
        expect(stop?.message.command?.expectedSpawnIncarnationId).toEqual(expect.any(String));
        expect(stop?.message.command).toMatchObject({
          keepWorktree: true,
          expectedExecutionGeneration: before.executionGeneration,
          expectedSpawnIncarnationId: wire.audit
            .slice(0, wireCutoff)
            .findLast(
              (row) =>
                row.direction === "runtime" &&
                row.message.signal?.type === "AgentSpawned" &&
                row.message.signal.agentId === String(before.id),
            )?.message.signal?.spawnIncarnationId,
        });
        expect((await evidence.agent()).retryNotBefore).toEqual(before.retryNotBefore);
        await advanceAgentRetry(fixture, "coordinator", {
          seconds: 3601,
          expectReplacement: false,
        });
        const due = await evidence.agent();
        expect(due.retryNotBefore).not.toBeNull();
        expect(due.retryNotBefore?.getTime()).toBeLessThan(Date.now());
        expect(due.sessionId).toBe(before.sessionId);
        expect((await evidence.state.task())?.taskState.pausedAt).not.toBeNull();
        const prompts = await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator"));
        await page.getByRole("button", { name: "Resume", exact: true }).click();
        await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
        const resumed = await evidence.idle();
        expect(resumed.sessionId).toBe(before.sessionId);
        expect(resumed.worktreePath).toBe(before.worktreePath);
        expect((await evidence.resumed()).resumedIds).toHaveLength(history.resumedIds.length + 1);
        await expect
          .poll(
            async () =>
              (await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator"))).filter(
                (row) =>
                  row.sequence > (prompts.at(-1)?.sequence ?? 0) && row.promptText === "continue",
              ).length,
          )
          .toBe(1);
      });
      await info.attach("err-03 runtime command and process proof", {
        body: JSON.stringify(
          {
            wire: wire.audit,
            agents: await evidence.state.agents(),
            processes: await Promise.all(
              ["coordinator"].map(async (handle) => ({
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
