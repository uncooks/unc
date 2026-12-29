// Covers TEAM-04.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  commits,
  editsFiles,
  finishesValidation,
  listsTools,
  readAgentAudit,
  readAgentSession,
  responds,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { observeAgentStatusHistory } from "./helpers/agent-status-history";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED, SETTLEMENT } from "./helpers/behavioral-programs";
import { required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, observeAgentCommit } from "./helpers/behavioral-result-evidence";
import { expectResultAcceptable, openResultReview } from "./helpers/behavioral-review";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { composeTeamChat, expectTeamJoinLists, teamScenario } from "./helpers/behavioral-team";

const PUBLISH = "TEAM-04: publish the solo refill change";
const INSTRUCTIONS = "Check the solo refill boundary against the committed module.";

test("TEAM-04 Solo task", async ({ page }, info) => {
  test.setTimeout(360_000);
  page.setDefaultTimeout(20_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => teamScenario(unique, provider, true),
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const ready = fixture.gate("team-04-ready");
      const commit = fixture.gate("team-04-commit");
      const review = fixture.gate("team-04-review");
      const reviewerId = required(fixture.seeded.roleIds.Reviewer, "Reviewer role");
      const devId = required(fixture.seeded.roleIds.Dev, "Dev role");
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# Plan\n\nImplement and publish the solo refill change."))
            .on(
              PLAN_APPROVED,
              listsTools(),
              listsTools({ client: "workers", saveAs: "workerTools" }),
              listsTools({ client: "todos", saveAs: "todoTools" }),
              awaitsRelease(ready, { busy: true, timeoutMs: 120_000 }),
              responds("Solo execution is ready."),
            )
            .on(
              PUBLISH,
              editsFiles({ "src/team-solo.ts": "export const soloRefillBoundary = 62;\n" }),
              commits("test: implement solo refill check", ["src/team-solo.ts"]),
              awaitsRelease(commit, { busy: true, timeoutMs: 120_000 }),
              submitsResult({
                command_id: "team-04-result",
                summary: "Solo refill boundary committed.",
              }),
            )
            .on(/added @dev/, responds("Dev can take the next implementation assignment."))
            .onEach(SETTLEMENT, responds("Review settlement received.")),
        ).build(),
      );
      await fixture.program(
        "reviewer",
        idleReplies(
          script().turn(
            awaitsRelease(review, { busy: true, timeoutMs: 120_000 }),
            finishesValidation("The solo refill boundary is correct."),
            responds("Solo Result review complete."),
          ),
        ).build(),
      );
      try {
        await fixture.boot();
        const status = page.getByTestId("agent-status-line");
        const history = await observeAgentStatusHistory(page);
        try {
          await test.step("TEAM-04-Coordinator-Starting", async () => {
            const upload = required(fixture.provider, "GitLab provider").holdNextUploadPack();
            try {
              await fixture.go();
              await upload.entered;
              await expect(status).toContainText("Starting");
              await expect(status).toContainText("Cloning");
              expect(
                await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator")),
              ).toEqual([]);
              await expect(page.getByText("Solo execution is ready.", { exact: true })).toHaveCount(
                0,
              );
            } finally {
              upload.release();
            }
          });
          await test.step("TEAM-04-Coordinator-Started", async () => {
            await fixture.waitForGate(ready);
            const states = await history.history();
            const starting = states.findIndex((text) => text.includes("Starting"));
            const cloning = states.findIndex((text) => text.includes("Cloning"));
            expect(starting).toBeGreaterThanOrEqual(0);
            expect(cloning).toBeGreaterThanOrEqual(starting);
            await expect(status).not.toContainText("Starting");
            await expect(status).not.toContainText("Cloning");
          });
        } finally {
          await history.dispose();
        }
        await test.step("TEAM-04-Solo-Join-List", async () => {
          await expectTeamJoinLists(page, [devId, reviewerId]);
        });
        await test.step("TEAM-04-Solo-Tools", async () => {
          const { tools, workerTools, todoTools } = (
            await readAgentSession<{
              tools: string[];
              workerTools: string[];
              todoTools: string[];
            }>(fixture.fakeAgentDir, fixture.branch("coordinator"))
          ).bag;
          expect(tools).toEqual(expect.arrayContaining(["submit_plan", "submit_result"]));
          for (const name of [
            "add_worker",
            "fork_agent",
            "list_agents",
            "get_agent",
            "stop_agent",
          ]) {
            expect(tools).not.toContain(name);
            expect(workerTools).toContain(name);
            expect(todoTools).not.toContain(name);
          }
          for (const name of [
            "assign",
            "ask_agent",
            "answer_question",
            "complete_todo",
            "create_todo",
            "finish_assignment",
            "get_todo",
            "list_todos",
            "raise_blocker",
            "resolve_blocker",
          ]) {
            expect(tools).not.toContain(name);
            expect(workerTools).not.toContain(name);
            if (name === "raise_blocker") expect(todoTools).not.toContain(name);
            else expect(todoTools).toContain(name);
          }
          const lists = (
            await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"))
          ).filter((row) => row.path === "tools/list");
          expect(lists.find((row) => row.client === undefined)?.toolNames).toEqual(tools);
          expect(lists.find((row) => row.client === "workers")?.toolNames).toEqual(workerTools);
          expect(lists.find((row) => row.client === "todos")?.toolNames).toEqual(todoTools);
        });
        await fixture.release(ready);
        await observer.waitForTurn("coordinator", PLAN_APPROVED);
        await test.step("TEAM-04-Worker-Join-Delegates", async () => {
          const startup = (
            await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"))
          ).find((row) => row.path === "/process/start");
          expect(startup?.promptText).toContain(
            "While solo, explore the code directly, implement and test the work yourself, and commit it.",
          );
          await page.getByTestId("sidebar-agents-add").click();
          await page.getByTestId(`sidebar-agents-add-${devId}`).click();
          const notice = await observer.waitForPrompt("coordinator", /added @dev/);
          expect(notice.promptText).toContain("Start delegating work that fits its role.");
          await observer.waitForTurn("coordinator", /added @dev/);
          expect((await state.agents()).agents.find((row) => row.roleId === devId)?.pid).toBeNull();
        });
        await test.step("TEAM-04-Validator-Join-Silent", async () => {
          const before = await observer.prompts("coordinator", /[\s\S]/);
          await page.getByTestId("sidebar-agents-add").click();
          await page.getByTestId(`sidebar-agents-add-${reviewerId}`).click();
          await expect
            .poll(async () =>
              (await state.agents()).agents.some((row) => row.roleId === reviewerId),
            )
            .toBe(true);
          expect(
            (await state.agents()).agents.find((row) => row.roleId === reviewerId)?.pid,
          ).toBeNull();
          expect(await readAgentAudit(fixture.fakeAgentDir, fixture.branch("reviewer"))).toEqual(
            [],
          );
          expect(await observer.prompts("coordinator", /[\s\S]/)).toHaveLength(before.length);
        });
        await sendBehavioralChat(fixture, PUBLISH);
        await fixture.waitForGate(commit);
        await observeAgentCommit(fixture);
        await fixture.release(commit);
        await state.waitForPhase("assess");
        await state.waitForAttempts(1);
        await openResultReview(page);
        await expectResultAcceptable(page);
        await test.step("TEAM-04-Review-Mention", async () => {
          const before = await observer.prompts("coordinator", /addressed colleagues in task chat/);
          await composeTeamChat(page, `[@reviewer](agent://reviewer) ${INSTRUCTIONS}`);
          await page.getByTestId("task-chat-send").click();
          await fixture.waitForGate(review);
          const prompt = await observer.waitForPrompt("reviewer", new RegExp(INSTRUCTIONS));
          expect(prompt.promptText).toContain("Run a review pass for Result");
          expect((await state.task())?.taskState).toMatchObject({
            phase: "assess",
            assessMode: "deliverable",
          });
          expect(
            await observer.prompts("coordinator", /addressed colleagues in task chat/),
          ).toHaveLength(before.length);
          await fixture.release(review);
          const validation = await state.waitForValidation({ kind: "result", status: "completed" });
          await observer.waitForTurn("reviewer", INSTRUCTIONS);
          expect(validation.findings).toEqual([]);
          expect((await state.task())?.taskState).toMatchObject({
            phase: "assess",
            assessMode: "deliverable",
          });
          await openResultReview(page);
          await expectResultAcceptable(page);
          expect(
            await observer.prompts("coordinator", /addressed colleagues in task chat/),
          ).toHaveLength(before.length);
        });
        await assertScriptedTurns(fixture, ["coordinator", "reviewer"]);
      } finally {
        observer.dispose();
      }
    },
  );
});
