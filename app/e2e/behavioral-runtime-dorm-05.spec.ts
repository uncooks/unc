// Covers DORM-05.
import { expect, test } from "@playwright/test";
import { DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS } from "@/server/engine/idle-agent-rest";
import {
  awaitsRelease,
  commits,
  editsFiles,
  readAgentAudit,
  readAgentPrompts,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { PLAN_APPROVED, idleReplies } from "./helpers/behavioral-programs";
import { settleTaskEffects } from "./helpers/behavioral-dormancy";
import { observeAgentCommit } from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { createGitLabWebhooks } from "./helpers/gitlab-webhooks";

test("DORM-05 Assess keeps its coordinator process", async ({ page }, info) => {
  test.setTimeout(300_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const spec = behavioralScenario(unique, provider);
        const task = spec.tasks[0];
        if (!task) throw new Error("Task missing");
        task.requirePlanApproval = false;
        task.validationEffort = "off";
        return spec;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const provider = fixture.provider;
      const baseURL = info.project.use.baseURL;
      if (!provider || !baseURL) throw new Error("Provider missing");
      await fixture.seeded.client.project.update.mutate({
        id: fixture.seeded.projectId,
        memoryEnabled: false,
      });
      const committed = fixture.gate("dorm-05-commit");
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# Plan\n\nKeep the assess process."))
            .on(
              PLAN_APPROVED,
              editsFiles({ "src/assess.ts": "export const retained = true;\n" }),
              commits("test: assess retention", ["src/assess.ts"]),
              awaitsRelease(committed, { timeoutMs: 120_000 }),
              submitsResult({ command_id: "dorm-05-result", summary: "Assess retention." }),
            ),
        ).build(),
      );
      await fixture.boot();
      await fixture.go();
      await fixture.waitForGate(committed);
      const commit = await observeAgentCommit(fixture);
      await fixture.release(committed);
      await state.waitForPhase("assess");
      const coordinator = async () =>
        (await state.agents()).agents.find((row) => row.wireName === "coordinator");
      await expect.poll(async () => (await coordinator())?.state).toBe("idle");
      const original = await coordinator();
      if (!original?.pid) throw new Error("Assess coordinator process missing");
      await test.step("DORM-05-Assess-Dwell", async () => {
        await page.waitForTimeout(65_000);
        expect(await coordinator()).toMatchObject({ pid: original.pid, state: "idle" });
        expect(
          (await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"))).filter(
            (row) => row.path === "/process/exit" && row.pid === original.pid,
          ),
        ).toEqual([]);
      });
      await test.step("DORM-05-CI-Ready-Keeps-Process", async () => {
        await settleTaskEffects(fixture, ["result_publish"]);
        provider.setPipeline({
          sha: commit.sha,
          id: 505,
          jobs: [{ id: 5051, name: "assess-tests", status: "success" }],
        });
        const hooks = createGitLabWebhooks({ provider, baseURL });
        await hooks.ensureRegistered(fixture.seeded.client, fixture.seeded.projectId);
        await hooks.deliver(hooks.pipelineHook());
        await expect
          .poll(
            async () =>
              (await state.artifacts()).artifacts.find((row) => row.type === "pr")?.refData
                .ci_assess_tests,
            { timeout: 40_000 },
          )
          .toBe("success");
        expect(await coordinator()).toMatchObject({ pid: original.pid, state: "idle" });
        expect((await state.results()).currentResult?.attempts[0]?.state).toBe("submitted");
      });
      await test.step("DORM-05-Idle-Rest", async () => {
        const result = await fixture.seeded.client.e2e.runIdleRestPass.mutate({
          projectId: fixture.seeded.projectId,
          agentId: original.id,
          idleNow: new Date(
            Date.now() + (DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS + 1) * 1_000,
          ).toISOString(),
        });
        expect(result.parked).toBe(true);
        await settleTaskEffects(fixture, ["runtime_stop"]);
        await expect.poll(async () => (await coordinator())?.pid).toBeNull();
        expect(
          (await readAgentPrompts(fixture.fakeAgentDir)).filter((row) =>
            row.promptText?.includes("Session ending."),
          ),
        ).toEqual([]);
        expect(await state.phase()).toBe("assess");
      });
    },
  );
});
