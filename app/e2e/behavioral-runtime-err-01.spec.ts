// Covers ERR-01.
import { expect, test } from "@playwright/test";
import {
  AGENT_ERROR_DETAILS,
  addsWorker,
  awaitsRelease,
  errors,
  finishesAssignment,
  readAgentAudit,
  readAgentTurns,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { agentMenuAction, errorEvidence, errorScenario } from "./helpers/behavioral-errors";
import { PLAN_APPROVED, WORK_IN_PROGRESS_NUDGE } from "./helpers/behavioral-programs";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";

const USER_KINDS = [
  "context_exhausted",
  "insufficient_credits",
  "policy_refusal",
  "unknown",
] as const;
const WORKER = "dev_2";
const NOTICE = "Worker dev_2 state → errored: Provider authentication failed";

test("ERR-01 Errors that need the user", async ({ page }, info) => {
  test.setTimeout(300_000);
  await withBehavioralRuntime(page, info, { scenario: errorScenario }, async (fixture) => {
    const evidence = errorEvidence(fixture);
    await fixture.seeded.client.project.update.mutate({
      id: fixture.seeded.projectId,
      memoryEnabled: false,
    });
    const reminder = fixture.gate("err-01-reminder");
    const coordinator = script()
      .turn(submitsPlan("# Plan\n\nExercise provider errors and user recovery."))
      .on(PLAN_APPROVED, responds("Warm."))
      .on("err-01-auth", errors("auth_failure"))
      .on("err-01-recover-auth", responds("Recovered."))
      .on(
        "err-01-add-worker",
        addsWorker({ agentId: "dev", assignments: ["Finish err-01-worker-work."] }),
        responds("Assigned."),
      )
      .on(NOTICE, responds("Worker error recorded."));
    for (const kind of USER_KINDS)
      coordinator
        .on(`err-01-fail-${kind}`, errors(kind))
        .on(`err-01-recover-${kind}`, responds("Recovered."));
    await fixture.program("coordinator", coordinator.build());
    await fixture.program(
      WORKER,
      script()
        .turn(errors("auth_failure"))
        .on(
          WORK_IN_PROGRESS_NUDGE,
          awaitsRelease(reminder, { busy: true, timeoutMs: 120_000 }),
          finishesAssignment({ outcome: "err-01-worker-done" }),
          responds("Done."),
        )
        .build(),
    );
    await fixture.boot();
    await fixture.go();
    await evidence.state.waitForPhase("execute");
    const warm = await evidence.idle();
    let live = warm;
    // A non-exempt coordinator `user_action` error has no automatic recovery:
    // the task closes failed, and the user's next chat message reopens it.
    const closedFailed = async (kind: string) => {
      await evidence.state.waitForPhase("closed");
      expect((await evidence.state.task())?.taskState).toMatchObject({
        outcome: "error",
        closure: { outcome: "error", cause: "runtime" },
      });
      // The close stops the process; the error detail stays as the evidence.
      await expect.poll(async () => (await evidence.agent()).pid, { timeout: 40_000 }).toBeNull();
      const agent = await evidence.agent();
      expect(agent).toMatchObject({ lastErrorKind: kind, retryNotBefore: null });
      return agent;
    };
    // The close stops the coordinator; reopening resumes its provider session
    // in a new process.
    const reopenedHealthy = async () => {
      await evidence.state.waitForPhase("execute");
      const reopened = await evidence.idle();
      expect(reopened.pid).not.toBe(live.pid);
      expect(reopened.sessionId).toBe(warm.sessionId);
      await evidence.resumed();
      expect((await evidence.state.task())?.taskState.outcome).toBeNull();
      await evidence.health("healthy");
      live = reopened;
    };
    // An auth failure arms no task close, so the errored process stays live
    // (for Claude, that is where `/login` runs). The scripted provider here
    // recovers on the next chat turn without a credential change.
    await test.step("ERR-01-Auth-Needs-User", async () => {
      await sendBehavioralChat(fixture, "err-01-auth");
      const failed = await evidence.error("auth_failure");
      expect(failed).toMatchObject({ retryNotBefore: null, pid: live.pid });
      expect(failed.lastErrorMessage).toContain(AGENT_ERROR_DETAILS.auth_failure.message);
      await evidence.health("degraded");
      expect((await evidence.state.task())?.taskState).toMatchObject({
        phase: "execute",
        outcome: null,
      });
      await expect(page.getByTestId("agent-auth-panel")).toBeVisible();
      // The sign-in panel is the one surface for an auth failure.
      await expect(page.getByText(/Agent error:/)).toHaveCount(0);
    });
    await test.step("ERR-01-Chat-Recovers", async () => {
      await sendBehavioralChat(fixture, "err-01-recover-auth");
      const recovered = await evidence.idle();
      expect(recovered.pid).toBe(live.pid);
      expect((await evidence.state.task())?.taskState.phase).toBe("execute");
      await evidence.health("healthy");
      await expect(page.getByTestId("agent-auth-panel")).toHaveCount(0);
      expect(await evidence.promptCount("err-01-recover-auth")).toBe(1);
    });
    await test.step("ERR-01-User-Action-Kinds", async () => {
      for (const kind of USER_KINDS) {
        await sendBehavioralChat(fixture, `err-01-fail-${kind}`);
        await closedFailed(kind);
        await sendBehavioralChat(fixture, `err-01-recover-${kind}`);
        await reopenedHealthy();
        expect(await evidence.promptCount(`err-01-recover-${kind}`)).toBe(1);
      }
    });
    await sendBehavioralChat(fixture, "err-01-add-worker");
    const worker = await evidence.error("auth_failure", WORKER);
    await test.step("ERR-01-Worker-Error-Notice", async () => {
      await expect
        .poll(
          async () =>
            (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).filter(
              (turn) => turn.input.includes(NOTICE),
            ).length,
          { timeout: 40_000 },
        )
        .toBe(1);
      await evidence.health("degraded");
      // Worker authentication must not replace the coordinator's status recovery surface.
      await expect(page.getByTestId("agent-auth-panel")).toHaveCount(0);
      const todos = (await fixture.seeded.client.task.todoSlice.query(evidence.state.owner)).todos;
      expect(todos).toContainEqual(
        expect.objectContaining({
          kind: "assignment",
          completed: false,
          content: expect.stringContaining("err-01-worker-work"),
        }),
      );
    });
    await test.step("ERR-01-Start-Replaces-Live", async () => {
      await agentMenuAction(page, worker.id, "Start agent");
      await fixture.waitForGate(reminder);
      const replacement = await evidence.agent(WORKER);
      expect(replacement.pid).not.toBe(worker.pid);
      expect(replacement.lastErrorKind).toBeNull();
      const audit = await readAgentAudit(fixture.fakeAgentDir, fixture.branch(WORKER));
      const exit = audit.find((row) => row.path === "/process/exit" && row.pid === worker.pid);
      expect(exit).toBeDefined();
      expect(
        audit.filter(
          (row) => row.path === "/process/start" && row.sequence > (exit?.sequence ?? Infinity),
        ),
      ).toHaveLength(1);
      await evidence.resumed(WORKER);
      await evidence.health("healthy");
    });
    await test.step("ERR-01-Reminder-Finishes", async () => {
      await fixture.release(reminder);
      await expect
        .poll(
          async () =>
            (await fixture.seeded.client.task.todoSlice.query(evidence.state.owner)).todos
              .filter(
                (todo) => todo.kind === "assignment" && todo.content.includes("err-01-worker-work"),
              )
              .every((todo) => todo.completed),
          { timeout: 40_000 },
        )
        .toBe(true);
      // finish_assignment commits before the provider appends its completed turn record.
      await expect
        .poll(
          async () =>
            (await readAgentTurns(fixture.fakeAgentDir, fixture.branch(WORKER))).filter((turn) =>
              WORK_IN_PROGRESS_NUDGE.test(turn.input),
            ),
          { timeout: 40_000 },
        )
        .toHaveLength(1);
      expect(
        (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).filter((turn) =>
          turn.input.includes(NOTICE),
        ),
      ).toHaveLength(1);
    });
  });
});
