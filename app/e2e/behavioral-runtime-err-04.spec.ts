// Covers ERR-04.
import { expect, test } from "@playwright/test";
import { MIN_AUTO_COMPACT_TOKENS } from "@/lib/model-compaction-policy";
import {
  awaitsRelease,
  compacts,
  readAgentAudit,
  readAgentTurns,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { agentMenuAction, errorEvidence, errorScenario } from "./helpers/behavioral-errors";
import { PLAN_APPROVED } from "./helpers/behavioral-programs";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";

test("ERR-04 Compaction", async ({ page }, info) => {
  test.setTimeout(300_000);
  await withBehavioralRuntime(
    page,
    info,
    {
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
      await client.project.update.mutate({ id: projectId, memoryEnabled: false });
      await client.rules.createProjectModel.mutate({
        projectId,
        modelMatch: "fake/scripted",
        autoCompactTokens: MIN_AUTO_COMPACT_TOKENS,
        maxCompactions: 100,
      });
      const busy = fixture.gate("err-04-busy");
      const summary = fixture.gate("err-04-summary");
      const afterSummary = fixture.gate("err-04-after-summary");
      await fixture.program(
        "coordinator",
        script()
          .turn(submitsPlan("# Plan\n\nExercise manual and automatic compaction."))
          .on(
            PLAN_APPROVED,
            compacts({ tokensAfter: 1100 }),
            compacts({ tokensAfter: 2200 }),
            responds("Warm.", 1000),
          )
          .on(
            "err-04-busy",
            compacts({ tokensAfter: 3300, gate: summary, duplicateCompleted: true }),
            awaitsRelease(busy, { busy: true, timeoutMs: 120_000 }),
            responds("Turn ended.", 4000),
          )
          .on(
            "err-04-after-summary",
            awaitsRelease(afterSummary, { busy: true, timeoutMs: 120_000 }),
            responds("Delivered.", 2000),
          )
          .on(
            "err-04-auto",
            compacts({ tokensAfter: 4400 }),
            responds("Full.", MIN_AUTO_COMPACT_TOKENS + 20_000),
          )
          .on("err-04-sentinel", responds("After.", 4400))
          .build(),
      );
      await fixture.boot();
      await fixture.go();
      await evidence.state.waitForPhase("execute");
      // Execute phase can precede the approval prompt and its closing idle.
      await expect
        .poll(
          async () =>
            (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).find(
              (turn) => turn.input.includes(PLAN_APPROVED),
            ),
          { timeout: 40_000 },
        )
        .toMatchObject({ error: null });
      const coordinator = await evidence.idle();
      const gauge = async (count: number, tokens: number) => {
        await expect
          .poll(
            async () =>
              (await evidence.state.agentSlice()).contextLength.find(
                (row) => row.agentId === coordinator.id,
              ),
            { timeout: 40_000 },
          )
          .toMatchObject({ compactions: count, tokensUsed: tokens });
        await page
          .getByTestId(`sidebar-agent-row-${String(coordinator.id)}`)
          .getByRole("button", { name: /Coordinator/ })
          .hover();
        await expect(
          page
            .locator('[data-slot="tooltip-content"]')
            .getByText("compactions", { exact: true })
            .locator(".."),
        ).toHaveText(new RegExp(`compactions\\s*${String(count)}$`));
        await page.mouse.move(0, 0);
      };
      const summarizes = async () =>
        (await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"))).filter(
          (row) =>
            row.method === "POST" && row.path.endsWith("/summarize") && row.statusCode === 204,
        );
      await test.step("ERR-04-Manual-Applied", async () => {
        for (const [count, tokens] of [
          [1, 1100],
          [2, 2200],
        ] as const) {
          expect(
            await client.task.compactAgent.mutate({
              ...evidence.state.owner,
              agentId: coordinator.id,
            }),
          ).toEqual({ status: "applied" });
          await gauge(count, tokens);
        }
        expect(await summarizes()).toHaveLength(2);
      });
      await test.step("ERR-04-Queued-Waits", async () => {
        await sendBehavioralChat(fixture, "err-04-busy");
        await fixture.waitForGate(busy);
        expect(
          await client.task.compactAgent.mutate({
            ...evidence.state.owner,
            agentId: coordinator.id,
          }),
        ).toEqual({ status: "queued" });
        await gauge(2, 2200);
        await sendBehavioralChat(fixture, "err-04-after-summary");
        expect(await evidence.promptCount("err-04-after-summary")).toBe(0);
        await fixture.release(busy);
        await fixture.waitForGate(summary);
        expect(await summarizes()).toHaveLength(3);
        expect(
          (await evidence.state.agentSlice()).contextLength.find(
            (row) => row.agentId === coordinator.id,
          )?.compactions,
        ).toBe(2);
        expect(await evidence.promptCount("err-04-after-summary")).toBe(0);
        await fixture.release(summary);
        await fixture.waitForGate(afterSummary);
        await gauge(3, 3300);
        expect(await evidence.promptCount("err-04-after-summary")).toBe(1);
        await fixture.release(afterSummary);
        await evidence.idle();
      });
      await test.step("ERR-04-Auto", async () => {
        await sendBehavioralChat(fixture, "err-04-auto");
        await gauge(4, 4400);
        await sendBehavioralChat(fixture, "err-04-sentinel");
        await expect
          .poll(() => evidence.promptCount("err-04-sentinel"), { timeout: 40_000 })
          .toBe(1);
        await evidence.idle();
        await gauge(4, 4400);
        expect(await summarizes()).toHaveLength(4);
      });
      await test.step("ERR-04-Survives-Restart", async () => {
        await client.task.stopAgent.mutate({
          ...evidence.state.owner,
          agentId: coordinator.id,
          commandId: crypto.randomUUID(),
        });
        await expect.poll(async () => (await evidence.agent()).pid, { timeout: 40_000 }).toBeNull();
        await agentMenuAction(page, coordinator.id, "Start agent");
        await evidence.idle();
        expect((await evidence.agent()).pid).not.toBeNull();
        await evidence.resumed();
        await gauge(4, 4400);
        expect(await summarizes()).toHaveLength(4);
      });
    },
  );
});
