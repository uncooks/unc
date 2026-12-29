// Covers TEAM-02.
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  answersQuestion,
  asksAgent,
  asksUser,
  assigns,
  awaitsRelease,
  bagRef,
  callsTool,
  commits,
  editsFiles,
  finishesAssignment,
  listsTodos,
  readAgentAudit,
  readAgentSession,
  readAgentSessionHistory,
  readAgentTurns,
  readsTodoFromNotice,
  responds,
  runsCommands,
  script,
  submitsPlan,
} from "./helpers/agent-script";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, memoryReviewReply, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, observeAgentCommit } from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const ASSIGNMENT_NOTICE = /\[assignment #\d+\] from coordinator: Read /;
const ANSWER_NOTICE = /\[question #\d+ answered\] by coordinator/;
const FINISHED_NOTICE = /\[assignment #\d+ finished\] by dev: Read /;
const MEMORY_REVIEW = /^Session ending\./;

const FIRST = "TEAM-02: implement the bounded refill check. ".padEnd(500, "refill details ");
const SECOND = "TEAM-02: confirm the refill check after stopping";
const QUESTION = "TEAM-02: which refill boundary should I implement?";
const USER_QUESTION = "Which refill boundary should the worker use?";
const ANSWER = "Keep the boundary at sixty-two degrees";
const WORKER_ANSWER = `${ANSWER}. `.padEnd(500, "boundary details ");
const BLOCKER = "TEAM-02: confirm that the refill check can stay synchronous";
const RESOLUTION = "Keep the refill check synchronous. ".padEnd(500, "resolution details ");
const OUTCOME = "The bounded refill check is committed. ".padEnd(500, "outcome details ");
const STATUS_QUESTION = "TEAM-02: which module did the refill change touch?";
const STATUS_ANSWER = "Only src/team-refill.ts changed. ".padEnd(499, "module details ");
const MERGE = "TEAM-02: integrate the refill check and ask the worker";
const BAD_COMPLETION = "this is an assignment — use `todos finish ";
const UNINTEGRATED = /1 worker has 1 commit on their own branches/;
const LONG_IDLE = /This worker has been idle for a while and the task is still running:/;

test("TEAM-02 A worker's questions, blockers and wrap-up", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  let projectSlug = "";
  expect([FIRST, WORKER_ANSWER, RESOLUTION, OUTCOME].map((text) => text.length)).toEqual([
    500, 500, 500, 500,
  ]);
  expect(STATUS_ANSWER).toHaveLength(499);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        projectSlug = scenario.slug;
        scenario.roles = [
          required(scenario.roles[0], "Coordinator role"),
          {
            name: "Dev",
            description: "Implements delegated refill checks",
            systemPrompt: "Implement the scripted refill assignment.",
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
      const observer = observeBehavioralNotifications(page, fixture);
      const selfTodo = fixture.gate("team-02-self-todo");
      const blocked = fixture.gate("team-02-blocked");
      const resolve = fixture.gate("team-02-resolve-blocker");
      const commit = fixture.gate("team-02-commit-observed");
      const merge = fixture.gate("team-02-merged");
      const stop = fixture.gate("team-02-stop");
      const stopped = fixture.gate("team-02-stop-requested");
      const memory = fixture.gate("team-02-memory-review");
      const revive = fixture.gate("team-02-revive");
      const agent = async (wire: string) =>
        required(
          (await state.agents()).agents.find((row) => row.wireName === wire),
          wire,
        );
      const todos = () => fixture.seeded.client.task.todoSlice.query(state.owner);
      const workerBag = async () =>
        (
          await readAgentSession<{
            assignmentRead: string;
            answerRead: string;
            blockerRead: string;
            lastTodos: { yours: { id: number }[] };
            selfTodo: { id: number };
            workerHead: string;
            agentQuestion: number;
            blocker: { id: number };
          }>(fixture.fakeAgentDir, fixture.branch("dev"))
        ).bag;
      const coordinatorBag = async () =>
        (
          await readAgentSession<{
            outcomeRead: string;
            agentQuestion: number;
            assignment: number;
            finishedAssignments: { todos: { id: number; commit_sha: string | null }[] };
            gracefulStop: { ok: boolean; retired: boolean };
          }>(fixture.fakeAgentDir, fixture.branch("coordinator"))
        ).bag;

      const todoRef = (seq: number) =>
        `unc://${projectSlug}/task/${String(fixture.task.number)}/${String(seq)}`;
      const readLine = (seq: number) => `Read ${todoRef(seq)} for the full content and resolution.`;
      const expectFiledBody = async (
        reply: string,
        field: "content" | "resolution",
        body: string,
      ) => {
        const header = field === "content" ? "path" : "resolution_path";
        const path = required(new RegExp(`^${header}: (.+)$`, "m").exec(reply)?.[1], field);
        expect(await readFile(path, "utf8")).toBe(body);
      };

      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              submitsPlan(
                "# Plan\n\nDelegate the refill check, answer its questions and integrate its commit.",
              ),
            )
            .on(
              PLAN_APPROVED,
              assigns({ worker: "dev", content: FIRST }),
              responds("Refill check assigned."),
            )
            .on(
              QUESTION,
              asksUser({ content: USER_QUESTION, choices: [ANSWER, "Raise the boundary"] }),
              responds("Waiting for the user's boundary decision."),
            )
            .on(
              new RegExp(`\\[question #\\d+ answered\\] by .*${ANSWER}`),
              answersQuestion({ answer: WORKER_ANSWER }),
              responds("The worker has the boundary decision."),
            )
            .on(
              BLOCKER,
              callsTool("list_todos", { agent_id: "coordinator" }, { saveAs: "incomingBlockers" }),
              callsTool("get_todo", { id: bagRef("incomingBlockers.todos.0.id") }),
              awaitsRelease(resolve, { busy: true, timeoutMs: 120_000 }),
              callsTool("resolve_blocker", {
                id: bagRef("incomingBlockers.todos.0.id"),
                resolution: RESOLUTION,
              }),
              responds("The synchronous refill check is authorized."),
            )
            .on(
              FINISHED_NOTICE,
              readsTodoFromNotice("outcomeRead"),
              callsTool(
                "list_todos",
                { agent_id: "dev", status: "all" },
                { saveAs: "finishedAssignments" },
              ),
              responds("Worker commit received. Waiting to integrate it."),
            )
            .on(UNINTEGRATED, responds("The unintegrated worker commit is noted."))
            .on(LONG_IDLE, responds("The idle worker reminder is noted."))
            .on(
              MERGE,
              runsCommands(
                `git merge --no-ff '${fixture.branch("dev")}' -m 'test: integrate refill check'`,
              ),
              awaitsRelease(merge, { busy: true, timeoutMs: 120_000 }),
              asksAgent({ worker: "dev", content: STATUS_QUESTION }),
              responds("Waiting for the worker's module summary."),
            )
            .on(
              STATUS_ANSWER,
              awaitsRelease(stop, { busy: true, timeoutMs: 120_000 }),
              callsTool("stop_agent", { agent_id: "dev" }, { saveAs: "gracefulStop" }),
              awaitsRelease(stopped, { busy: true, timeoutMs: 120_000 }),
              awaitsRelease(revive, { busy: true, timeoutMs: 120_000 }),
              assigns({ worker: "dev", content: SECOND }),
              responds("The worker has a follow-up assignment."),
            )
            .on(
              /Refill check confirmed after revival/,
              responds("Both refill assignments are complete."),
            ),
        ).build(),
      );
      await fixture.program(
        "dev",
        idleReplies(
          script()
            .on(
              ASSIGNMENT_NOTICE,
              readsTodoFromNotice("assignmentRead"),
              listsTodos(),
              callsTool("get_todo", { id: bagRef("lastTodos.yours.0.id") }),
              callsTool(
                "create_todo",
                { content: "Inspect the refill boundary." },
                { saveAs: "selfTodo" },
              ),
              callsTool("complete_todo", {
                id: bagRef("selfTodo.id"),
                resolution: "Boundary inspected.",
              }),
              callsTool(
                "complete_todo",
                { id: bagRef("lastTodos.yours.0.id"), resolution: "Wrong completion tool." },
                { expectError: BAD_COMPLETION },
              ),
              awaitsRelease(selfTodo, { busy: true, timeoutMs: 120_000 }),
              asksAgent({ worker: "coordinator", content: QUESTION }),
              responds("Waiting for the boundary decision."),
            )
            .on(
              ANSWER_NOTICE,
              readsTodoFromNotice("answerRead"),
              callsTool("raise_blocker", { content: BLOCKER }, { saveAs: "blocker" }),
              awaitsRelease(blocked, { timeoutMs: 120_000 }),
            )
            .on(
              /\[blocker #\d+ resolved\] by coordinator/,
              readsTodoFromNotice("blockerRead"),
              editsFiles({ "src/team-refill.ts": "export const refillBoundary = 62;\n" }),
              commits("test: implement bounded refill check", ["src/team-refill.ts"], {
                saveHeadAs: "workerHead",
              }),
              awaitsRelease(commit, { busy: true, timeoutMs: 120_000 }),
              callsTool("finish_assignment", {
                id: bagRef("lastTodos.yours.0.id"),
                outcome: OUTCOME,
                commit_sha: bagRef("workerHead"),
              }),
            )
            .on(STATUS_QUESTION, answersQuestion({ answer: STATUS_ANSWER }))
            .on(
              MEMORY_REVIEW,
              awaitsRelease(memory, { busy: true, timeoutMs: 120_000 }),
              memoryReviewReply(),
            )
            .on(SECOND, finishesAssignment({ outcome: "Refill check confirmed after revival." })),
        ).build(),
      );

      try {
        await fixture.boot();
        await fixture.go();
        let firstSeq = 0;
        let workerSha = "";
        await test.step("TEAM-02-Worker-Todos", async () => {
          await fixture.waitForGate(selfTodo);
          const bag = await workerBag();
          firstSeq = required(bag.lastTodos.yours[0], "Assignment A").id;
          const notice = await observer.waitForPrompt("dev", ASSIGNMENT_NOTICE);
          expect(notice.promptText).toContain(
            `[assignment #${firstSeq}] from coordinator: ${readLine(firstSeq)}`,
          );
          expect(notice.promptText).not.toContain(FIRST);
          await expectFiledBody(bag.assignmentRead, "content", FIRST);
          expect((await todos()).todos.find((todo) => todo.seq === firstSeq)?.content).toBe(FIRST);
          expect((await todos()).todos.find((todo) => todo.seq === bag.selfTodo.id)).toMatchObject({
            completed: true,
            resolution: "Boundary inspected.",
          });
          expect((await todos()).todos.find((todo) => todo.seq === firstSeq)?.completed).toBe(
            false,
          );
          await fixture.release(selfTodo);
        });
        await test.step("TEAM-02-Question-Chain", async () => {
          const question = await observer.waitForPrompt("coordinator", new RegExp(QUESTION));
          const seq = required(
            (await todos()).todos.find(
              (todo) => todo.kind === "question" && todo.content === QUESTION,
            ),
            "Worker question",
          ).seq;
          expect(question.promptText).toContain(
            `[question #${seq}] from dev: ${QUESTION} (use \`todos answer ${seq} --content TEXT\`)`,
          );
          await expect
            .poll(async () => (await todos()).pendingUserQuestion?.content, { timeout: 40_000 })
            .toBe(USER_QUESTION);
          await expect(page.getByRole("button", { name: `1 ${ANSWER}`, exact: true })).toBeVisible({
            timeout: 20_000,
          });
          await page.getByRole("button", { name: `1 ${ANSWER}`, exact: true }).click();
          await page.getByRole("button", { name: "Answer", exact: true }).click();
          const userAnswer = await observer.waitForPrompt(
            "coordinator",
            new RegExp(`\\[question #\\d+ answered\\] by user_${fixture.seeded.user.userHandle}`),
          );
          expect(userAnswer.promptText).toContain(ANSWER);
          const workerAnswer = await observer.waitForPrompt("dev", ANSWER_NOTICE);
          expect(workerAnswer.promptText).toContain(
            `[question #${(await workerBag()).agentQuestion} answered] by coordinator: ${readLine((await workerBag()).agentQuestion)}`,
          );
          expect(workerAnswer.promptText).not.toContain(WORKER_ANSWER);
          await fixture.waitForGate(blocked);
          const bag = await workerBag();
          await expectFiledBody(bag.answerRead, "resolution", WORKER_ANSWER);
          expect(
            (await todos()).todos.find((todo) => todo.seq === bag.agentQuestion),
          ).toMatchObject({
            completed: true,
            content: QUESTION,
            resolution: WORKER_ANSWER,
          });
        });
        await test.step("TEAM-02-Blocker", async () => {
          await fixture.waitForGate(resolve);
          await fixture.waitForGate(blocked);
          const notice = await observer.waitForPrompt("coordinator", new RegExp(BLOCKER));
          const blockerSeq = (await workerBag()).blocker.id;
          expect(notice.promptText).toContain(
            `[blocker #${blockerSeq}] from dev: ${BLOCKER} (use \`todos resolve ${blockerSeq} --content TEXT\`)`,
          );
          // A blocker is a todo; it does not park its creator in a state of its own.
          expect((await todos()).todos.find((todo) => todo.seq === blockerSeq)).toMatchObject({
            completed: false,
          });
          await fixture.release(blocked);
          await expect.poll(async () => (await agent("dev")).state).toBe("idle");
          await fixture.release(resolve);
          const resolved = await observer.waitForPrompt("dev", /\[blocker #\d+ resolved\]/);
          expect(resolved.promptText).toContain(
            `[blocker #${blockerSeq} resolved] by coordinator: ${readLine(blockerSeq)}`,
          );
          expect(resolved.promptText).not.toContain(RESOLUTION);
          await fixture.waitForGate(commit);
          await expectFiledBody((await workerBag()).blockerRead, "resolution", RESOLUTION);
          expect((await todos()).todos.find((todo) => todo.seq === blockerSeq)).toMatchObject({
            completed: true,
            resolution: RESOLUTION,
          });
        });
        await test.step("TEAM-02-Finished-Outcome", async () => {
          workerSha = (await observeAgentCommit(fixture, "dev")).sha;
          expect((await workerBag()).workerHead).toBe(workerSha);
          const worker = await agent("dev");
          // Reconcile-only rows are not work-landed evidence for the nudge.
          await expect
            .poll(
              async () =>
                (await state.artifacts()).artifacts.some(
                  (row) =>
                    row.type === "commit" &&
                    row.agentId === worker.id &&
                    row.refData.branch === fixture.branch("dev") &&
                    row.refData.sha === workerSha &&
                    row.refData.reconcileRecorded !== true,
                ),
              { timeout: 40_000 },
            )
            .toBe(true);
          await fixture.release(commit);
          const finished = await observer.waitForPrompt("coordinator", FINISHED_NOTICE);
          expect(finished.promptText).toContain(
            `[assignment #${firstSeq} finished] by dev: ${readLine(firstSeq)} (commit ${workerSha})`,
          );
          expect((await todos()).todos.find((todo) => todo.seq === firstSeq)).toMatchObject({
            completed: true,
            resolution: OUTCOME,
          });
          expect(finished.promptText).not.toContain(OUTCOME);
          await observer.waitForTurn("coordinator", FINISHED_NOTICE);
          await expectFiledBody((await coordinatorBag()).outcomeRead, "resolution", OUTCOME);
          expect(
            (await coordinatorBag()).finishedAssignments.todos.find((todo) => todo.id === firstSeq)
              ?.commit_sha,
          ).toBe(workerSha);
        });
        await test.step("TEAM-02-Unintegrated-Nudge", async () => {
          // A recorded turn can precede the runtime's idle projection. An
          // already-delivered reminder is also a valid readiness witness.
          await expect
            .poll(
              async () => {
                if ((await observer.prompts("coordinator", UNINTEGRATED)).length > 0) return true;
                const [rows, assignments] = await Promise.all([state.agents(), todos()]);
                return (
                  ["coordinator", "dev"].every(
                    (wire) => rows.agents.find((row) => row.wireName === wire)?.state === "idle",
                  ) &&
                  assignments.todos.some((todo) => todo.seq === firstSeq && todo.completed) &&
                  !assignments.todos.some(
                    (todo) =>
                      !todo.completed && (todo.kind === "question" || todo.kind === "blocker"),
                  )
                );
              },
              { timeout: 40_000 },
            )
            .toBe(true);
          const reminder = await observer.waitForPrompt("coordinator", UNINTEGRATED);
          expect(reminder.promptText).toContain(
            "this is a one-time reminder per follow-up cycle, not a block.",
          );
          await observer.waitForTurn("coordinator", UNINTEGRATED);
          expect(await observer.prompts("coordinator", UNINTEGRATED)).toHaveLength(1);
          expect(
            await observer.prompts("coordinator", /gone idle without submitting a Result/),
          ).toHaveLength(0);
          expect(await state.phase()).toBe("execute");
        });
        await test.step("TEAM-02-Long-Idle-Nudge", async () => {
          await expect
            .poll(
              async () => ({
                coordinator: (await agent("coordinator")).state,
                dev: (await agent("dev")).state,
              }),
              { timeout: 40_000 },
            )
            .toEqual({ coordinator: "idle", dev: "idle" });
          const worker = await agent("dev");
          // Retry while the worker's runtime idle event lags its idle row
          // or a queued input gets the coordinator working again. The aged
          // clock lets the scheduler deliver between retries, so the prompt
          // is also evidence when a later call hits the cooldown.
          await expect
            .poll(
              async () =>
                (
                  await state.ageAndNudgeLongIdleWorkerWhenRuntimeIdle({
                    agentId: worker.id,
                    ms: 11 * 60 * 1000,
                  })
                ).fired || (await observer.prompts("coordinator", LONG_IDLE)).length > 0,
              { timeout: 40_000 },
            )
            .toBe(true);
          await observer.waitForTurn("coordinator", LONG_IDLE);
          expect((await observer.waitForPrompt("coordinator", LONG_IDLE)).promptText).toContain(
            "dev",
          );
          await expect.poll(async () => (await agent("coordinator")).state).toBe("idle");
          const again = await fixture.seeded.client.e2e.ageAndNudgeLongIdleWorker.mutate({
            ...state.owner,
            agentId: worker.id,
            ms: 1,
          });
          expect(again.fired).toBe(false);
          expect(await observer.prompts("coordinator", LONG_IDLE)).toHaveLength(1);
        });
        await sendBehavioralChat(fixture, MERGE);
        await fixture.waitForGate(merge);
        await observeAgentCommit(fixture);
        await test.step("TEAM-02-Coordinator-Asks-Worker", async () => {
          await fixture.release(merge);
          const question = await observer.waitForPrompt("dev", new RegExp(STATUS_QUESTION));
          const seq = required(
            (await todos()).todos.find(
              (todo) => todo.kind === "question" && todo.content === STATUS_QUESTION,
            ),
            "Coordinator question",
          ).seq;
          expect(question.promptText).toContain(
            `[question #${seq}] from coordinator: ${STATUS_QUESTION} (use \`todos answer ${seq} --content TEXT\`)`,
          );
          const answer = await observer.waitForPrompt(
            "coordinator",
            /\[question #\d+ answered\] by dev/,
          );
          await fixture.waitForGate(stop);
          expect((await coordinatorBag()).agentQuestion).toBe(seq);
          expect(answer.promptText).toContain(
            `[question #${seq} answered] by dev: ${STATUS_ANSWER}`,
          );
          expect(answer.promptText).not.toContain("for the full content and resolution.");
          expect((await todos()).todos.find((todo) => todo.seq === seq)?.resolution).toBe(
            STATUS_ANSWER,
          );
        });
        const beforeStop = await agent("dev");
        await test.step("TEAM-02-Stop-Memory-Review", async () => {
          await fixture.release(stop);
          await fixture.waitForGate(memory);
          await fixture.waitForGate(stopped);
          expect((await coordinatorBag()).gracefulStop).toEqual({ ok: true, retired: false });
          const review = await observer.waitForPrompt("dev", MEMORY_REVIEW);
          expect(review.promptText).toMatch(/^Session ending\./);
          await fixture.release(memory);
          await expect
            .poll(
              async () => ({ state: (await agent("dev")).state, pid: (await agent("dev")).pid }),
              { timeout: 40_000 },
            )
            .toEqual({ state: "unknown", pid: null });
          await fixture.release(stopped);
        });
        await test.step("TEAM-02-Revival", async () => {
          await fixture.release(revive);
          await observer.waitForTurn("dev", SECOND);
          const notice = await observer.waitForPrompt(
            "dev",
            /TEAM-02: confirm the refill check after stopping/,
          );
          const seq = required(
            (await todos()).todos.find(
              (todo) => todo.kind === "assignment" && todo.content === SECOND,
            ),
            "Follow-up assignment",
          ).seq;
          expect(notice.promptText).toContain(
            `[assignment #${seq}] from coordinator: ${SECOND} (use \`todos finish ${seq} --content TEXT\`)`,
          );
          expect(notice.promptText).not.toContain("for the full content and resolution.");
          await observer.waitForTurn("coordinator", /Refill check confirmed after revival/);
          expect((await agent("dev")).pid).not.toBe(beforeStop.pid);
          const history = await readAgentSessionHistory(
            fixture.fakeAgentDir,
            fixture.branch("dev"),
          );
          expect(history.processes).toHaveLength(2);
          expect(
            (await todos()).todos
              .filter((todo) => todo.kind === "assignment")
              .map((todo) => [todo.completed, todo.resolution]),
          ).toEqual([
            [true, OUTCOME],
            [true, "Refill check confirmed after revival."],
          ]);
          expect(
            await observer.prompts("coordinator", /Worker dev exited|Worker dev state/),
          ).toHaveLength(0);
          expect(await observer.prompts("coordinator", UNINTEGRATED)).toHaveLength(1);
        });
        const workerTurns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch("dev"));
        const workerReads = workerTurns
          .flatMap((turn) => turn.toolCalls)
          .filter((call) => call.name === "read");
        const bag = await workerBag();
        expect(workerReads.map((call) => call.arguments)).toEqual([
          { ref: todoRef(firstSeq) },
          { ref: todoRef(bag.agentQuestion) },
          { ref: todoRef(bag.blocker.id) },
        ]);
        const coordinatorTurns = await readAgentTurns(
          fixture.fakeAgentDir,
          fixture.branch("coordinator"),
        );
        expect(
          coordinatorTurns
            .flatMap((turn) => turn.toolCalls)
            .filter((call) => call.name === "read")
            .map((call) => call.arguments),
        ).toEqual([{ ref: todoRef(firstSeq) }]);
        expect(
          workerTurns
            .flatMap((turn) => turn.toolCalls)
            .find((call) => call.name === "complete_todo" && call.expectedError),
        ).toMatchObject({
          expectedError: BAD_COMPLETION,
          error: expect.stringContaining(
            `${BAD_COMPLETION}${firstSeq} --content TEXT\` with the full outcome, don't print it to TTY`,
          ),
        });
        expect(
          (await readAgentAudit(fixture.fakeAgentDir, fixture.branch("dev"))).filter(
            (row) => row.path === "/process/start",
          ),
        ).toHaveLength(2);
        await assertScriptedTurns(fixture, ["coordinator", "dev"]);
      } catch (error) {
        const names = [
          "task",
          "agents",
          "artifacts",
          "todos",
          "events",
          "coordinatorAudit",
          "workerAudit",
        ];
        const evidence = await Promise.allSettled([
          state.task(),
          state.agents(),
          state.artifacts(),
          todos(),
          observer.events(),
          readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator")),
          readAgentAudit(fixture.fakeAgentDir, fixture.branch("dev")),
        ]);
        // Diagnostic failures must not replace the original behavioral failure.
        await testInfo
          .attach("team-02-failure-evidence", {
            body: JSON.stringify(
              evidence.map((result, index) => ({
                source: names[index],
                ...(result.status === "fulfilled"
                  ? { value: result.value }
                  : { error: String(result.reason) }),
              })),
              null,
              2,
            ),
            contentType: "application/json",
          })
          .catch(() => undefined);
        throw error;
      } finally {
        observer.dispose();
      }
    },
  );
});
