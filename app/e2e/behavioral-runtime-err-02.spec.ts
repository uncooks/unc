import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  errors,
  readAgentPrompts,
  responds,
  script,
  submitsPlan,
  bagRef,
  callsTool,
  capturesWorkingDirectory,
  readAgentSession,
  readAgentTurns,
} from "./helpers/agent-script";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { errorEvidence, errorScenario } from "./helpers/behavioral-errors";
import { PLAN_APPROVED } from "./helpers/behavioral-programs";
import { advanceAgentRetry } from "./helpers/behavioral-retry";
import { withBehavioralRuntime, behavioralScenario } from "./helpers/behavioral-runtime";
import { writeFile } from "node:fs/promises";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";

// Covers ERR-02.

test("ERR-02 Retry ladder", async ({ page }, info) => {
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
      await fixture.seeded.client.project.update.mutate({
        id: fixture.seeded.projectId,
        memoryEnabled: false,
      });
      const gates = [
        "err-02-rate",
        "err-02-network",
        "err-02-fourth",
        "err-02-fifth",
        "err-02-exhausted",
      ].map(fixture.gate);
      const [rate, network, fourth, fifth, exhausted] = gates;
      if (!rate || !network || !fourth || !fifth || !exhausted)
        throw new Error("Retry gates missing");
      await fixture.program(
        "coordinator",
        script()
          .turn(submitsPlan("# Plan\n\nExercise the retry ladder."))
          .on(PLAN_APPROVED, errors("overloaded"))
          .on("continue", awaitsRelease(rate, { timeoutMs: 120_000 }), errors("rate_limited"))
          .on("continue", awaitsRelease(network, { timeoutMs: 120_000 }), errors("network"))
          .on("continue", awaitsRelease(fourth, { timeoutMs: 120_000 }), errors("overloaded"))
          .on("continue", awaitsRelease(fifth, { timeoutMs: 120_000 }), errors("overloaded"))
          .on("continue", awaitsRelease(exhausted, { timeoutMs: 120_000 }), errors("overloaded"))
          .on("err-02-chat-forgives", responds("Recovered."))
          .on("err-02-new-overload", errors("overloaded"))
          .build(),
      );
      let retryOwner:
        | { id: number; executionGeneration: number; sessionId: string | null }
        | undefined;
      const marker = async (kind: string) => {
        const failed = await evidence.error(kind, "coordinator", true);
        expect(failed.retryNotBefore).toBeInstanceOf(Date);
        expect(Number.isFinite(failed.retryNotBefore?.getTime())).toBe(true);
        expect(failed).toMatchObject({
          state: "errored",
          lastErrorKind: kind,
          runtimeId: fixture.runtimeId,
        });
        expect(failed.pid).toBeGreaterThan(0);
        retryOwner ??= {
          id: failed.id,
          executionGeneration: failed.executionGeneration,
          sessionId: failed.sessionId,
        };
        expect(failed).toMatchObject(retryOwner);
        await evidence.health("healthy");
        return failed;
      };
      const continued = async (count: number) => {
        const prompts = (
          await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator"))
        ).filter((row) => row.promptText === "continue");
        expect(prompts).toHaveLength(count);
        expect(new Set(prompts.map((row) => row.pid)).size).toBe(count);
        const agent = await evidence.agent();
        if (!retryOwner) throw new Error("Retry owner missing");
        expect(agent).toMatchObject({ id: retryOwner.id, sessionId: retryOwner.sessionId });
        expect(agent.executionGeneration).toBeGreaterThan(retryOwner.executionGeneration);
        retryOwner = { ...retryOwner, executionGeneration: agent.executionGeneration };
        expect(agent.lastErrorKind).toBeNull();
        expect(agent.retryNotBefore).toBeNull();
        await evidence.resumed();
      };
      await fixture.boot();
      await fixture.go();
      await test.step("ERR-02-Overloaded-Armed", async () => {
        await marker("overloaded");
      });
      await test.step("ERR-02-Retry-Replaces", async () => {
        await advanceAgentRetry(fixture, "coordinator", { seconds: 31 });
        await fixture.waitForGate(rate);
        await continued(1);
      });
      await test.step("ERR-02-Ladder", async () => {
        await fixture.release(rate);
        await marker("rate_limited");
        await advanceAgentRetry(fixture, "coordinator", { seconds: 121 });
        await fixture.waitForGate(network);
        await continued(2);
        await fixture.release(network);
        await marker("network");
        await advanceAgentRetry(fixture, "coordinator", { seconds: 301 });
        await fixture.waitForGate(fourth);
        await continued(3);
        await fixture.release(fourth);
        await marker("overloaded");
        await advanceAgentRetry(fixture, "coordinator", { seconds: 601 });
        await fixture.waitForGate(fifth);
        await continued(4);
        await fixture.release(fifth);
        await marker("overloaded");
        await advanceAgentRetry(fixture, "coordinator", { seconds: 901 });
        await fixture.waitForGate(exhausted);
        await continued(5);
      });
      await test.step("ERR-02-Exhausted", async () => {
        await fixture.release(exhausted);
        await evidence.state.waitForPhase("closed");
        expect((await evidence.state.task())?.taskState.outcome).toBe("error");
        await expect.poll(async () => (await evidence.agent()).pid, { timeout: 40_000 }).toBeNull();
        await advanceAgentRetry(fixture, "coordinator", { expectReplacement: false });
      });
      await test.step("ERR-02-Chat-Forgives", async () => {
        await sendBehavioralChat(fixture, "err-02-chat-forgives");
        await evidence.state.waitForPhase("execute");
        await evidence.idle();
        await evidence.health("healthy");
        expect(await evidence.promptCount("err-02-chat-forgives")).toBe(1);
        await sendBehavioralChat(fixture, "err-02-new-overload");
        await marker("overloaded");
      });
    },
  );
});

test.describe("ERR-08", () => {
  // Covers ERR-08.

  const WARNING =
    "Runtime command may have executed; retry the same call before starting another operation.";
  const SERVER = `node -e 'const s=require("http").createServer((q,r)=>r.end("err-08-ready"));s.listen(Number(process.env.PORT),"0.0.0.0",()=>console.log("http://localhost:"+s.address().port))'`;

  test("ERR-08: A runtime tool explains failure and uncertain execution", async ({
    page,
  }, info) => {
    test.setTimeout(360_000);
    await withBehavioralRuntime(
      page,
      info,
      {
        fakeGitLab: true,
        runtimeWsProxy: true,
        scenario: (unique, provider) => {
          const scenario = behavioralScenario(unique, provider);
          const task = scenario.tasks[0];
          if (!task) throw new Error("Task missing");
          task.requirePlanApproval = false;
          return scenario;
        },
      },
      async (fixture) => {
        const evidence = errorEvidence(fixture);
        await fixture.seeded.client.project.update.mutate({
          id: fixture.seeded.projectId,
          memoryEnabled: false,
        });
        const rejected = fixture.gate("err-08-rejected");
        const corrected = fixture.gate("err-08-corrected");
        const ambiguous = fixture.gate("err-08-ambiguous");
        const recovered = fixture.gate("err-08-recovered");
        const stopped = fixture.gate("err-08-stopped");
        const args = { command: SERVER, cwd: bagRef("cwd") };
        await fixture.program(
          "coordinator",
          script()
            .turn(
              submitsPlan("# Plan\nExercise real runtime tool failures."),
              responds("Plan submitted."),
            )
            .on(
              PLAN_APPROVED,
              capturesWorkingDirectory(),
              callsTool(
                "run_dev_server",
                { command: SERVER, cwd: "missing-err-08-worktree" },
                { expectError: "No such file or directory", saveAs: "rejectedStart" },
              ),
              awaitsRelease(rejected, { busy: true, timeoutMs: 120_000 }),
              callsTool("run_dev_server", args, { saveAs: "corrected" }),
              awaitsRelease(corrected, { busy: true, timeoutMs: 120_000 }),
              callsTool("run_dev_server", args, { expectError: WARNING, saveAs: "ambiguous" }),
              awaitsRelease(ambiguous, { busy: true, timeoutMs: 120_000 }),
              callsTool("run_dev_server", args, { saveAs: "recovered" }),
              awaitsRelease(recovered, { busy: true, timeoutMs: 120_000 }),
              callsTool("stop_dev_server", {}, { saveAs: "stopped" }),
              awaitsRelease(stopped, { busy: true, timeoutMs: 120_000 }),
              responds("Runtime tools recovered."),
            )
            .build(),
        );
        const bag = async () =>
          (
            await readAgentSession<{
              rejectedStart: { error: string };
              corrected: { url: string };
              ambiguous: { error: string };
              recovered: { url: string };
            }>(fixture.fakeAgentDir, fixture.branch("coordinator"))
          ).bag;
        const browser = await page.context().newPage();
        let priorConnectionId: string | null = null;
        try {
          await test.step("ERR-08-Runtime-Rejection-Detail", async () => {
            await fixture.boot();
            await fixture.go();
            await fixture.waitForGate(rejected);
            const reply = (await bag()).rejectedStart;
            expect(reply.error).toMatch(/ENOENT|No such file or directory/);
            expect(reply.error).not.toBe("Internal server error");
            expect(reply).not.toHaveProperty("url");
            expect((await evidence.agent()).pid).toBeGreaterThan(0);
            expect((await evidence.agent()).devServerUrl).toBeNull();
          });
          await test.step("ERR-08-Corrected-Call", async () => {
            await fixture.release(rejected);
            await fixture.waitForGate(corrected);
            await browser.goto((await bag()).corrected.url);
            await expect(browser.locator("body")).toHaveText("err-08-ready");
          });
          await test.step("ERR-08-Ack-Lost-Warning", async () => {
            const proxy = fixture.runtimeWsProxy;
            if (!proxy) throw new Error("Runtime proxy missing");
            const { connectionId } = await fixture.seeded.client.e2e.runtimeRoutingSession.query({
              projectId: fixture.seeded.projectId,
              runtimeId: fixture.runtimeId,
            });
            expect(connectionId).not.toBeNull();
            priorConnectionId = connectionId;
            const loss = proxy.loseNextAck("RunDevServer");
            await fixture.release(corrected);
            await fixture.waitForGate(ambiguous);
            expect(loss).toMatchObject({ accepted: true, lost: true });
            expect(loss.commandId).toBeTruthy();
            expect((await bag()).ambiguous.error).toBe(`error: ${WARNING}`);
          });
          await test.step("ERR-08-Retry-Same-Call", async () => {
            await expect
              .poll(async () => {
                const { connectionId } =
                  await fixture.seeded.client.e2e.runtimeRoutingSession.query({
                    projectId: fixture.seeded.projectId,
                    runtimeId: fixture.runtimeId,
                  });
                return connectionId !== null && connectionId !== priorConnectionId;
              })
              .toBe(true);
            await fixture.release(ambiguous);
            await fixture.waitForGate(recovered);
            const url = (await bag()).recovered.url;
            await browser.goto(url);
            await expect(browser.locator("body")).toHaveText("err-08-ready");
            expect((await evidence.agent()).devServerUrl).toBe(url);
            await evidence.health("healthy");
            await fixture.release(recovered);
            await fixture.waitForGate(stopped);
            await expect.poll(async () => (await evidence.agent()).devServerUrl).toBeNull();
            await fixture.release(stopped);
            await evidence.idle();
            await assertScriptedTurns(fixture, ["coordinator"]);
          });
        } finally {
          await writeFile(
            info.outputPath("provider-turns.json"),
            JSON.stringify(
              await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator")),
              null,
              2,
            ),
          );
          await browser.close();
          await page.goto("about:blank");
        }
      },
    );
  });
});
