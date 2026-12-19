// Covers ERR-05.
import { expect, test } from "@playwright/test";
import {
  addsWorker,
  bagRef,
  callsTool,
  readAgentAudit,
  readAgentPrompts,
  readAgentTurns,
  responds,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { errorEvidence, errorScenario } from "./helpers/behavioral-errors";
import { PLAN_APPROVED } from "./helpers/behavioral-programs";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";

const WORKER = "dev_2";
const REMINDER = "You have incomplete todos and appear idle.";
const NOTICE = "Worker dev_2 state → errored: Stuck in a loop";

test("ERR-05 Nudge loops", async ({ page }, info) => {
  test.setTimeout(300_000);
  await withBehavioralRuntime(page, info, { scenario: errorScenario }, async (fixture) => {
    const evidence = errorEvidence(fixture);
    const { client, projectId } = fixture.seeded;
    await client.project.update.mutate({ id: projectId, memoryEnabled: false });
    const reminders = async (handle: string) =>
      (await readAgentPrompts(fixture.fakeAgentDir, fixture.branch(handle))).filter((row) =>
        (row.promptText ?? "").startsWith(REMINDER),
      );
    const todos = async () => (await client.task.todoSlice.query(evidence.state.owner)).todos;
    const tripped = async (handle: string) => {
      // The execute phase precedes the coordinator's add_worker call.
      await expect
        .poll(() => evidence.findAgent(handle), { timeout: 60_000 })
        .toMatchObject({ state: "errored", errorType: "nudge_loop", pid: null });
      const starts = (await readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle))).filter(
        (row) => row.path === "/process/start",
      );
      expect(starts).toHaveLength(1);
      const start = starts[0];
      if (!start) throw new Error("Missing provider start");
      await expect
        .poll(() => {
          try {
            process.kill(start.pid, 0);
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
            throw error;
          }
        })
        .toBe(false);
      expect(await reminders(handle)).toHaveLength(14);
    };
    await fixture.program(
      "coordinator",
      script()
        .turn(submitsPlan("# Plan\n\nExercise worker and coordinator loop budgets."))
        .on(
          PLAN_APPROVED,
          addsWorker({ agentId: "dev", assignments: ["err-05-original"] }),
          responds("Assigned."),
        )
        .on(NOTICE, responds("Worker loop recorded."))
        .on(
          "err-05-coordinator-loop",
          callsTool("create_todo", { content: "err-05-self-work" }, { saveAs: "selfTodo" }),
          responds("Still working."),
        )
        .onEach(REMINDER, responds("Still working."))
        .on(
          "err-05-revive-task",
          callsTool("complete_todo", { id: bagRef("selfTodo.id") }),
          responds("Self todo complete."),
        )
        .build(),
    );
    await fixture.program(
      WORKER,
      script()
        .turn(responds("Still working."))
        .onEach(REMINDER, responds("Still working."))
        .on(
          "err-05-new-assignment",
          callsTool("list_todos", {}, { saveAs: "open" }),
          callsTool("finish_assignment", {
            id: bagRef("open.yours.0.id"),
            outcome: "Original finished.",
          }),
          callsTool("finish_assignment", {
            id: bagRef("open.yours.1.id"),
            outcome: "New assignment finished.",
          }),
          responds("Both assignments complete."),
        )
        .onEach(/Session ending\./, responds("Session review complete."))
        .build(),
    );
    await fixture.boot();
    await fixture.go();
    await evidence.state.waitForPhase("execute");
    await test.step("ERR-05-Worker-Trips", async () => {
      await tripped(WORKER);
      await evidence.health("degraded");
      await expect.poll(() => evidence.promptCount(NOTICE), { timeout: 40_000 }).toBe(1);
      expect(await todos()).toContainEqual(
        expect.objectContaining({
          kind: "assignment",
          completed: false,
          content: "err-05-original",
        }),
      );
      await page
        .getByTestId(`sidebar-agent-row-${String((await evidence.agent(WORKER)).id)}`)
        .getByRole("button")
        .first()
        .click();
      await expect(page.getByText(/stuck in a loop/i).first()).toBeVisible();
      await page
        .getByTestId(`sidebar-agent-row-${String((await evidence.agent()).id)}`)
        .getByRole("button")
        .first()
        .click();
    });
    await test.step("ERR-05-Worker-Chat-Revives", async () => {
      await sendBehavioralChat(fixture, "[@dev_2](agent://dev_2) err-05-new-assignment");
      await expect
        .poll(async () => (await todos()).filter((todo) => todo.kind === "assignment"), {
          timeout: 40_000,
        })
        .toEqual([
          expect.objectContaining({ completed: true }),
          expect.objectContaining({ completed: true }),
        ]);
      await evidence.idle(WORKER);
      expect((await evidence.agent(WORKER)).errorType).toBeNull();
      await evidence.resumed(WORKER);
      expect(await evidence.promptCount("err-05-new-assignment", WORKER)).toBe(1);
      await evidence.health("healthy");
    });
    await sendBehavioralChat(fixture, "err-05-coordinator-loop");
    await test.step("ERR-05-Coordinator-Trip-Fails", async () => {
      await tripped("coordinator");
      await evidence.state.waitForPhase("closed");
      expect((await evidence.state.task())?.taskState).toMatchObject({
        outcome: "error",
        closure: { outcome: "error", cause: "agent_exit" },
      });
    });
    await test.step("ERR-05-Chat-Revives-Task", async () => {
      await sendBehavioralChat(fixture, "err-05-revive-task");
      await evidence.state.waitForPhase("execute");
      await expect
        .poll(
          async () =>
            (await todos()).find((todo) => todo.content === "err-05-self-work")?.completed,
        )
        .toBe(true);
      await evidence.idle();
      await evidence.resumed();
      expect(await evidence.promptCount("err-05-revive-task")).toBe(1);
      expect(await reminders("coordinator")).toHaveLength(14);
      expect(await evidence.promptCount(NOTICE)).toBe(1);
      for (const handle of ["coordinator", WORKER])
        expect(
          (await readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle))).filter(
            (turn) => turn.error,
          ),
        ).toEqual([]);
    });
  });
});
