// Covers TEAM-01.
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  assigns,
  awaitsRelease,
  bagRef,
  commits,
  editsFiles,
  finishesAssignment,
  readAgentAudit,
  readAgentSession,
  readsTodoFromNotice,
  readsDocument,
  responds,
  runsCommands,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { expectReadBody } from "./helpers/behavioral-goal-documents";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, observeAgentCommit } from "./helpers/behavioral-result-evidence";
import {
  expectResultAcceptable,
  mentionValidator,
  openResultReview,
} from "./helpers/behavioral-review";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { discardRefusedChatMessage, expectRefusedChatMessage } from "./helpers/command-outbox";
import {
  composeTeamChat,
  expectTeamJoinLists,
  teamRefusalDiagnostics,
  teamScenario,
} from "./helpers/behavioral-team";

const DEV = "TEAM-01: implement the refill boundary";
const DEV_OUTCOME = "Refill boundary implemented and committed.";
const REQUEST =
  "TEAM-01: describe the refill boundary for operators. " +
  "Explain the cold-start boundary and its safe refill procedure. ".repeat(10).trimEnd();
const DOCUMENT = "# Operator checklist\n\nKeep the cold-start refill boundary explicit.";
const DOC_OUTCOME = "The operator refill boundary is described.";
const UNKNOWN = "TEAM-01: ask both colleagues about the missing operator guide";
const BEFORE_RESULT = "TEAM-01: review the operator refill guide before publication";
const COORDINATOR_REQUEST = "TEAM-01: ask Docs whether the guide covers cold starts";
const PUBLISH = "TEAM-01: integrate and publish the refill boundary";
const REVIEW_REQUEST = "TEAM-01: check the cold-start wording during review";
const ROUTING = /addressed colleagues in task chat/;

test("TEAM-01 Colleagues join and take work from chat", async ({ page }, info) => {
  test.setTimeout(360_000);
  let projectSlug = "";
  page.setDefaultTimeout(20_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      expectedBackgroundDiagnostics: [...teamRefusalDiagnostics, ...teamRefusalDiagnostics],
      scenario: (unique, provider) => {
        const scenario = teamScenario(unique, provider);
        projectSlug = scenario.slug;
        scenario.documentKinds = [{ name: "operator-guide", description: "Operator reference" }];
        scenario.documents = [
          { title: "Frozen operator checklist", kind: "operator-guide", body: DOCUMENT },
        ];
        const main = required(scenario.tasks[0], "Task");
        scenario.tasks.push({
          ...main,
          slug: "related-refill-guidance",
          title: "Related refill guidance",
          quick: false,
        });
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const devCommit = fixture.gate("team-01-dev-commit");
      const publish = fixture.gate("team-01-publish");
      const reviewWork = fixture.gate("team-01-review-work");
      const docsRole = required(fixture.seeded.roleIds.Docs, "Docs role");
      const reviewerRole = required(fixture.seeded.roleIds.Reviewer, "Reviewer role");
      const todos = () => fixture.seeded.client.task.todoSlice.query(state.owner);
      const spawnEffects = () =>
        fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
          ...state.owner,
          kinds: ["agent_spawn_request", "runtime_spawn"],
          observe: true,
        });
      const related = required(fixture.seeded.tasks[1], "Related task");
      const relatedRef = `unc://${projectSlug}/task/${String(related.number)}`;
      const frozenRef = `unc://${projectSlug}/document/1-1`;
      const documentId = required(fixture.seeded.documentIds[0], "Document");
      const document = await fixture.seeded.client.document.get.query({
        projectId: fixture.seeded.projectId,
        documentId,
      });
      await fixture.seeded.client.document.attach.mutate({
        ...state.owner,
        documentId,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      const assignmentText = `[@docs](agent://docs) ${REQUEST} [Related refill guidance](${relatedRef})`;
      const docsBag = async () =>
        (
          await readAgentSession<{
            assignmentRead: string;
            frozenRead: { ref: string; path: string };
          }>(fixture.fakeAgentDir, fixture.branch("docs"))
        ).bag;
      const coordinatorText = `[@coordinator](agent://coordinator) ${COORDINATOR_REQUEST} [@docs](agent://docs)`;
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              submitsPlan(
                "# Plan\n\nImplement the refill boundary and ask Docs for its operator wording.",
              ),
            )
            .on(
              PLAN_APPROVED,
              assigns({ worker: "dev", content: DEV }),
              responds("Refill boundary assigned."),
            )
            .on(new RegExp(DEV_OUTCOME), responds("Worker commit received."))
            .on(/added @docs/, responds("Docs can take the next documentation assignment."))
            .onEach(ROUTING, responds("The addressed colleague has the user's request."))
            .on(new RegExp(DOC_OUTCOME), responds("Operator wording received."))
            .on(
              COORDINATOR_REQUEST,
              responds("I will keep the operator cold-start wording in view."),
            )
            .on(
              PUBLISH,
              runsCommands(
                `git merge --no-ff '${fixture.branch("dev")}' -m 'test: integrate refill boundary'`,
              ),
              editsFiles({ "src/team-published.ts": "export const refillGuideReady = true;\n" }),
              commits("test: publish refill operator guide", ["src/team-published.ts"]),
              awaitsRelease(publish, { busy: true, timeoutMs: 120_000 }),
              submitsResult({
                command_id: "team-01-result",
                summary: "Refill boundary and operator wording integrated.",
              }),
            )
            .on(
              /Cold-start wording checked/,
              responds("The review-time wording check is complete."),
            )
            .onEach(
              /1 worker has 1 commit on their own branches/,
              responds("Worker integration is pending."),
            )
            .onEach(
              /^This task moved to review and/,
              responds("Keeping Docs available for the operator review."),
            )
            .on(
              /^The task left review before a decision on your submitted Result/,
              responds("The review-time Docs request is the follow-up."),
            ),
        ).build(),
      );
      await fixture.program(
        "dev",
        idleReplies(
          script().on(
            DEV,
            editsFiles({ "src/team-refill.ts": "export const refillBoundary = 62;\n" }),
            commits("test: implement refill boundary", ["src/team-refill.ts"], {
              saveHeadAs: "workerHead",
            }),
            awaitsRelease(devCommit, { busy: true, timeoutMs: 120_000 }),
            finishesAssignment({ outcome: DEV_OUTCOME, commitSha: bagRef("workerHead") }),
          ),
        ).build(),
      );
      await fixture.program(
        "docs",
        idleReplies(
          script()
            .on(
              /\[assignment #\d+\] from coordinator: Read unc:/,
              readsTodoFromNotice("assignmentRead"),
              readsDocument(frozenRef, "frozenRead"),
              finishesAssignment({ outcome: DOC_OUTCOME }),
            )
            .on(
              REVIEW_REQUEST,
              awaitsRelease(reviewWork, { busy: true, timeoutMs: 120_000 }),
              finishesAssignment({ outcome: "Cold-start wording checked during review." }),
            ),
        ).build(),
      );
      try {
        await fixture.boot();
        await fixture.go();
        await fixture.waitForGate(devCommit);
        await observeAgentCommit(fixture, "dev");
        await fixture.release(devCommit);
        await observer.waitForTurn("coordinator", DEV_OUTCOME);
        await observer.waitForTurn("coordinator", /1 worker has 1 commit on their own branches/);
        await test.step("TEAM-01-Join-List", async () => {
          await expectTeamJoinLists(page, [docsRole, reviewerRole]);
        });
        await test.step("TEAM-01-Plus-Join", async () => {
          const before = await spawnEffects();
          await page.getByTestId("sidebar-agents-add").click();
          await page.getByTestId(`sidebar-agents-add-${docsRole}`).click();
          const notice = await observer.waitForPrompt("coordinator", /added @docs/);
          expect(notice.promptText).toContain(
            `user_${fixture.seeded.user.userHandle} added @docs (Docs:`,
          );
          expect(notice.promptText).toContain(
            "to this task. Start delegating work that fits its role.",
          );
          expect(notice.promptText).toContain("It is idle until it gets work.");
          await observer.waitForTurn("coordinator", /added @docs/);
          expect(
            (await state.agents()).agents.find((row) => row.wireName === "docs")?.pid,
          ).toBeNull();
          expect(await readAgentAudit(fixture.fakeAgentDir, fixture.branch("docs"))).toEqual([]);
          expect((await spawnEffects()).map((row) => row.id)).toEqual(before.map((row) => row.id));
        });
        await test.step("TEAM-01-Missing-Target-Refused", async () => {
          const coordinatorBefore = await observer.prompts("coordinator", /[\s\S]/);
          const todoBefore = (await todos()).todos.length;
          const draft = await composeTeamChat(
            page,
            `[@docs](agent://docs) [@ghost](agent://ghost) ${UNKNOWN}`,
          );
          await page.getByTestId("task-chat-send").click();
          const refused = await expectRefusedChatMessage(
            page,
            UNKNOWN,
            "Cannot send message: agent://ghost does not resolve to an active colleague or role in this project.",
          );
          await expect(draft).not.toContainText(UNKNOWN);
          expect(await observer.prompts("docs", /[\s\S]/)).toEqual([]);
          expect(await observer.prompts("coordinator", /[\s\S]/)).toHaveLength(
            coordinatorBefore.length,
          );
          expect((await todos()).todos).toHaveLength(todoBefore);
          await discardRefusedChatMessage(page, refused);
        });
        await test.step("TEAM-01-Validator-Mention-Before-Result", async () => {
          await mentionValidator(page, reviewerRole, BEFORE_RESULT);
          const refused = await expectRefusedChatMessage(
            page,
            BEFORE_RESULT,
            "there is no submitted Result to review",
          );
          const draft = page.locator(
            '[contenteditable="true"][data-placeholder="Message to coordinator..."]',
          );
          await expect(draft).not.toContainText(BEFORE_RESULT);
          expect((await state.agents()).agents.some((row) => row.roleId === reviewerRole)).toBe(
            false,
          );
          expect(await readAgentAudit(fixture.fakeAgentDir, fixture.branch("reviewer"))).toEqual(
            [],
          );
          await discardRefusedChatMessage(page, refused);
        });
        await test.step("TEAM-01-Worker-Mention-Assigns", async () => {
          const before = (await todos()).todos.length;
          const coordinatorBefore = await observer.prompts("coordinator", /[\s\S]/);
          const composer = await composeTeamChat(page, `[@docs](agent://docs) ${REQUEST}`);
          await composer.press("End");
          await composer.pressSequentially(" #");
          const menu = page.getByTestId("chat-composer");
          await menu.getByTestId("mention-category-tasks").click();
          await menu.getByTestId(`mention-task-${relatedRef}`).click();
          await expect(composer.locator(`a[href="${relatedRef}"]`)).toBeVisible();
          await page.getByTestId("task-chat-send").click();
          const assignment = await observer.waitForPrompt(
            "docs",
            /\[assignment #\d+\] from coordinator: Read unc:/,
          );
          expect(assignment.promptText).toContain(
            `Read unc://${projectSlug}/task/${String(fixture.task.number)}/`,
          );
          expect(assignment.promptText).toContain(frozenRef);
          expect(assignment.promptText).not.toContain(REQUEST);
          const todo = required(
            (await todos()).todos.find((row) => row.content === assignmentText),
            "Docs assignment",
          );
          expect((await todos()).todos).toHaveLength(before + 1);
          const notice = await observer.waitForPrompt("coordinator", ROUTING);
          expect(notice.promptText).toContain(`- assigned in your name: @docs todo #${todo.seq}`);
          await observer.waitForTurn("coordinator", DOC_OUTCOME);
          const after = (await observer.prompts("coordinator", /[\s\S]/)).slice(
            coordinatorBefore.length,
          );
          expect(
            after.filter(
              (row) =>
                row.promptText !== undefined &&
                /Message from \S+ via unc UI at \S+:/.test(row.promptText) &&
                row.promptText.includes(REQUEST),
            ),
          ).toEqual([]);
          expect(
            (await observer.waitForPrompt("coordinator", new RegExp(DOC_OUTCOME))).promptText,
          ).toContain(`[assignment #${todo.seq} finished] by docs: ${DOC_OUTCOME}`);
        });
        await test.step("TEAM-01-Hash-Ref-Delivered", async () => {
          // The bag is persisted only after the turn's steps; its turn record follows.
          await observer.waitForTurn("docs", /\[assignment #\d+\] from coordinator: Read unc:/);
          const bag = await docsBag();
          const path = required(/^path: (.+)$/m.exec(bag.assignmentRead)?.[1], "Assignment path");
          expect(await readFile(path, "utf8")).toBe(assignmentText);
          expect(bag.frozenRead.ref).toBe(frozenRef);
          await expectReadBody(bag.frozenRead, DOCUMENT);
          const assignment = await observer.waitForPrompt(
            "docs",
            /\[assignment #\d+\] from coordinator: Read unc:/,
          );
          expect(assignment.promptText).not.toContain("upload_document");
        });
        await test.step("TEAM-01-Coordinator-Addressed", async () => {
          const before = (await todos()).todos.length;
          const docsBefore = await observer.prompts("docs", /[\s\S]/);
          await composeTeamChat(page, coordinatorText);
          await page.getByTestId("task-chat-send").click();
          const prompt = await observer.waitForPrompt(
            "coordinator",
            new RegExp(COORDINATOR_REQUEST),
          );
          const escaped = coordinatorText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          expect(prompt.promptText).toMatch(
            new RegExp(`Message from \\S+ via unc UI at \\S+:\\n${escaped}`),
          );
          await observer.waitForTurn("coordinator", COORDINATOR_REQUEST);
          expect(await observer.prompts("docs", /[\s\S]/)).toHaveLength(docsBefore.length);
          expect((await todos()).todos).toHaveLength(before);
        });
        await sendBehavioralChat(fixture, PUBLISH);
        await fixture.waitForGate(publish);
        await observeAgentCommit(fixture);
        await fixture.release(publish);
        await state.waitForPhase("assess");
        await state.waitForAttempts(1);
        await openResultReview(page);
        await expectResultAcceptable(page);
        await test.step("TEAM-01-Review-Mention-Resumes", async () => {
          await composeTeamChat(page, `[@docs](agent://docs) ${REVIEW_REQUEST}`);
          await page.getByTestId("task-chat-send").click();
          await fixture.waitForGate(reviewWork);
          expect(
            (await observer.waitForPrompt("docs", new RegExp(REVIEW_REQUEST))).promptText,
          ).toMatch(/\[assignment #\d+\] from coordinator: /);
          expect(await state.phase()).toBe("execute");
          await fixture.release(reviewWork);
          await observer.waitForTurn("docs", REVIEW_REQUEST);
          await observer.waitForTurn("coordinator", /Cold-start wording checked/);
        });
        await assertScriptedTurns(fixture, ["coordinator", "dev", "docs"]);
      } finally {
        observer.dispose();
      }
    },
  );
});
