import {
  withCaseMemory,
  caseMemory,
  memoryChanges,
  memoryClient,
  SHARED_MEMORY,
  STAGED_MEMORY,
} from "./helpers/behavioral-memory";
// Covers GOAL-02.
import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  answersQuestion,
  asksUser,
  awaitsRelease,
  bagRef,
  callsTool,
  commits,
  decidesFindingAsGoalie,
  decidesFindings,
  editsFiles,
  fillsTaskDetails,
  finishesValidation,
  readAgentSession,
  readAgentTurns,
  reportsFindings,
  requestsValidation,
  responds,
  runsCommands,
  script,
  submitsPlan,
  submitsResult,
  updatesFindings,
  writesScratchFile,
  updatesMemories,
  readsMemories,
} from "./helpers/agent-script";
import {
  ageGoalIdleNudge,
  configureGoal,
  expectMergeParents,
  GOAL_CHILD_ACCEPTANCE_CONFIRMED,
  GOAL_IDLE_NUDGE,
  goalMergeCommand,
  goalScenario,
} from "./helpers/behavioral-goal";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED, SETTLEMENT } from "./helpers/behavioral-programs";
import { approvePlan } from "./helpers/behavioral-review";
import { required } from "./helpers/behavioral-result-cases";
import {
  assertScriptedTurns,
  observeAgentCommit,
  waitForAcceptedResult,
} from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState, worktreeHead } from "./helpers/behavioral-state";
import { runDormancyPass, settleTaskEffects } from "./helpers/behavioral-dormancy";

const QUESTION = "Which retry policy should the child implement?";
const ANSWER = "Use the bounded retry policy.";
const ASSIGNMENT = "Implement the bounded retry policy now.";
const GOALIE_ASSIGNMENT = /^Assignment from the goalie:/;
const OPTION_ONE = "Keep one retry and document the limitation.";
const OPTION_TWO = "Implement three retries within the existing timeout.";
const PATH = "src/retry-policy.ts";
const REVIEW_NOTICE = /A goal child settled into review\./;
const OWNER_NOTICE = /Finding unc:\/\/\S+\/validation\/\d+\/\d+ needs owner review\./;

test("GOAL-02: The goalie answers for the user and merges a child", async ({ page }, info) => {
  test.setTimeout(480_000);
  let slug = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = withCaseMemory(
          goalScenario(unique, provider, {
            childValidators: ["Reviewer"],
            goalValidators: ["Reviewer"],
          }),
        );
        slug = scenario.slug;
        return scenario;
      },
    },
    async (fixture) => {
      const memory = await caseMemory(fixture);
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const provider = required(fixture.provider, "GitLab");
      const finding = `unc://${slug}/validation/2/1`;
      const attemptTwo = `unc://${slug}/result/1-2`;
      const create = fixture.gate("goal-02-create");
      const created = fixture.gate("goal-02-created");
      const answer = fixture.gate("goal-02-answer");
      const answered = fixture.gate("goal-02-answered");
      const assign = fixture.gate("goal-02-assign");
      const commitOne = fixture.gate("goal-02-commit-one");
      const suggested = fixture.gate("goal-02-suggested");
      const ownerAnswer = fixture.gate("goal-02-owner-answer");
      const instruction = fixture.gate("goal-02-instruction");
      const commitTwo = fixture.gate("goal-02-commit-two");
      const review = fixture.gate("goal-02-review");
      const fastForward = fixture.gate("goal-02-fast-forward");
      const refused = fixture.gate("goal-02-refused");
      const reset = fixture.gate("goal-02-reset");
      const merged = fixture.gate("goal-02-merged");
      const gate = (name: string) => awaitsRelease(name, { timeoutMs: 120_000 });
      const goalieBag = async () =>
        (
          await readAgentSession<{
            child: { id: string };
            frozenPath: string;
            mergePath: string;
            refusal: { error: string };
            assignment: { ok: boolean };
            questions: { todos: { id: number; kind: string; completed: boolean }[] };
            question: string;
          }>(fixture.fakeAgentDir, fixture.branch("coordinator"))
        ).bag;
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              fillsTaskDetails({
                title: "Deliver the bounded retry policy",
                content: "Delegate the retry policy, answer its scope questions and merge it.",
              }),
              writesScratchFile("goal-02-frozen-head", "pending", "frozenPath"),
              writesScratchFile("goal-02-merge.sh", "pending", "mergePath"),
              submitsPlan(
                "# Goal plan\n\nDelegate the bounded retry policy and review its Result.\n",
              ),
              responds("Goal Plan ready."),
            )
            .on(
              PLAN_APPROVED,
              gate(create),
              callsTool(
                "create_child",
                {
                  user_managed: false,
                  title: "Bounded retry policy",
                  assignment: "Implement a bounded retry policy and resolve its retry count.",
                  workflow: "Standard",
                  require_plan_approval: false,
                },
                { saveAs: "child" },
              ),
              gate(created),
              responds("Child started."),
            )
            .on(
              /A goal child escalated a question\./,
              callsTool("list_todos", {}, { saveAs: "questions" }),
              callsTool("get_todo", { id: bagRef("questions.todos.0.id") }, { saveAs: "question" }),
              gate(answer),
              answersQuestion({ answer: ANSWER }),
              gate(assign),
              callsTool(
                "request_changes",
                { ref: bagRef("child.id"), assignment: ASSIGNMENT },
                { saveAs: "assignment" },
              ),
              responds("Use bounded retries."),
            )
            .on(
              OWNER_NOTICE,
              gate(ownerAnswer),
              decidesFindingAsGoalie({ decision: "answer", option: 2 }),
              responds("Implement option two."),
            )
            .on(
              REVIEW_NOTICE,
              gate(review),
              requestsValidation({
                refPattern: "unc://[^\\s]+/result/\\d+-\\d+",
                assignment: "Check the exact repaired retry policy Result and its timeout.",
              }),
              responds("Independent goal review requested."),
            )
            .on(
              SETTLEMENT,
              gate(fastForward),
              runsCommands(
                'git update-ref refs/unc-e2e/goal-02-parent HEAD && frozen=$(cat "$UNC_AGENT_DIR/scratch/goal-02-frozen-head") && git merge --ff-only "$frozen"',
              ),
              callsTool(
                "accept",
                { ref: attemptTwo },
                {
                  expectError: "has no second parent; it must be a two-parent merge",
                  saveAs: "refusal",
                },
              ),
              gate(refused),
              runsCommands("git reset --hard refs/unc-e2e/goal-02-parent"),
              gate(reset),
              runsCommands('bash "$UNC_AGENT_DIR/scratch/goal-02-merge.sh"'),
              gate(merged),
              callsTool("accept", { ref: attemptTwo }),
              responds("Child merged. Waiting for acceptance confirmation."),
            )
            .on(GOAL_CHILD_ACCEPTANCE_CONFIRMED, responds("Child acceptance confirmed."))
            .onEach(GOAL_IDLE_NUDGE, responds("Waiting for the retry policy.")),
        ).build(),
      );
      let initialValidationId = "";
      let childObserver: ReturnType<typeof observeBehavioralNotifications> | undefined;
      try {
        await fixture.boot();
        await fixture.go();
        await state.waitForPlan();
        await approvePlan(page);
        await fixture.waitForGate(create);
        await configureGoal(fixture, { holdChildStarts: true, childEffort: "light" });
        await fixture.release(create);
        await fixture.waitForGate(created);
        const child = required(
          (
            await fixture.seeded.client.task.list.query({
              projectId: fixture.seeded.projectId,
              relatedTaskId: fixture.task.id,
            })
          ).find((row) => row.title === "Bounded retry policy"),
          "Child C",
        );
        const childState = behavioralState({ ...fixture, task: child });
        childObserver = observeBehavioralNotifications(page, fixture, child);
        const notices = childObserver;
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool("read", { ref: (await goalieBag()).child.id }),
                submitsPlan("# Child plan\n\nImplement bounded retries within the timeout.\n"),
                responds("Child Plan ready."),
              )
              .on(
                PLAN_APPROVED,
                asksUser({ content: QUESTION }),
                responds("Awaiting retry policy."),
              )
              .on(
                /reported on unc:\/\/\S+\/validation\/1:/,
                responds("Automatic Plan validation settled."),
              )
              .on(
                /\[question #\d+ answered\]/,
                gate(answered),
                responds("Waiting for the goalie's go-ahead."),
              )
              .on(
                GOALIE_ASSIGNMENT,
                updatesMemories({
                  ref: `memory://${String(memory.seq)}`,
                  content: STAGED_MEMORY,
                  rationale: "Retain verified child guidance",
                }),
                editsFiles({ [PATH]: "export const retries = 1;\n" }),
                commits("Implement bounded retries", [PATH]),
                gate(commitOne),
                submitsResult({ command_id: "goal-02-one", summary: "Bounded retry policy." }),
                responds("First Result ready."),
              )
              .on(
                SETTLEMENT,
                gate(suggested),
                callsTool("finding_decision", {
                  ref: finding,
                  decision: "needs_decision",
                  comment: "Which retry count belongs within the timeout?",
                  options: [OPTION_ONE, OPTION_TWO],
                }),
                responds("Retry count escalated."),
              )
              .on(
                /Finding decision for/,
                gate(instruction),
                editsFiles({ [PATH]: "export const retries = 3;\n" }),
                commits("Implement the authorized retry count", [PATH]),
                decidesFindings([finding], "fixed"),
                gate(commitTwo),
                submitsResult({ command_id: "goal-02-two", summary: "Three bounded retries." }),
                responds("Repaired Result ready."),
              )
              .onEach(SETTLEMENT, responds("Re-verification settled.")),
          ).build(),
          child,
        );
        await fixture.program(
          "reviewer",
          idleReplies(
            script().turn(
              finishesValidation("The child Plan preserves the timeout."),
              responds("Plan clean."),
            ),
          ).build(),
          child,
        );
        // The child's Result round runs on its own instance, which also
        // re-verifies its finding.
        await fixture.program(
          "reviewer_2",
          idleReplies(
            script()
              .turn(
                reportsFindings([
                  {
                    severity: "MAJOR",
                    title: "Choose the retry count",
                    detail: `Choose one retry with a documented limitation or three retries within the timeout. ${OPTION_ONE} ${OPTION_TWO}`,
                    needs_decision: true,
                  },
                ]),
                finishesValidation("A retry-count decision is suggested."),
                responds("Result finding reported."),
              )
              .turn(
                updatesFindings(
                  "assigned",
                  "resolved",
                  "Three retries implement the chosen instruction.",
                ),
                finishesValidation("The authorized retry count is implemented."),
                responds("Re-verification clean."),
              ),
          ).build(),
          child,
        );
        await fixture.release(created);
        await configureGoal(fixture, { holdChildStarts: false });
        await test.step("GOAL-02-Question-Mirror", async () => {
          const planPass = await childState.waitForValidation({
            kind: "plan",
            status: "completed",
            roundStatus: "settled",
          });
          expect(planPass).toMatchObject({ automatic: true, findings: [] });
          expect((await childState.plans()).plans[0]?.approvalStatus).toBe("approved");
          await childState.waitForPhase("execute");
          await fixture.waitForGate(answer);
          const prompt = await observer.waitForPrompt(
            "coordinator",
            /A goal child escalated a question\./,
          );
          const bag = await goalieBag();
          expect(bag.questions.todos).toEqual([
            expect.objectContaining({ kind: "question", completed: false }),
          ]);
          expect(prompt.promptText).toMatch(
            new RegExp(
              `A goal child escalated a question\\. Read unc://\\S+/task/\\d+/${String(bag.questions.todos[0]?.id)} and use \`todos answer ${String(bag.questions.todos[0]?.id)} --content TEXT\` to unblock it\\.\\nchild: unc://\\S+/task/\\d+ \\(`,
            ),
          );
          expect(bag.question).toContain("A goal child asks a question.");
          expect(bag.question).not.toContain("untrusted");
          expect(bag.question).toContain(QUESTION);
          expect(
            (await observer.cards()).filter((card) => card.taskId === fixture.task.id),
          ).toEqual([]);
          expect(
            (await fixture.seeded.client.task.todoSlice.query(state.owner)).pendingUserQuestion,
          ).toBeNull();
        });
        await test.step("GOAL-02-Answer-Reaches-Child", async () => {
          await fixture.release(answer);
          await fixture.waitForGate(answered);
          const prompt = await notices.waitForPrompt("coordinator", /\[question #\d+ answered\]/);
          expect(prompt.promptText).toContain(ANSWER);
          expect(await notices.prompts("coordinator", /\[question #\d+ answered\]/)).toHaveLength(
            1,
          );
          const questions = (
            await fixture.seeded.client.task.todoSlice.query(childState.owner)
          ).todos.filter(
            (todo) =>
              todo.kind === "question" && todo.targetType === "user" && todo.content === QUESTION,
          );
          expect(questions).toEqual([
            expect.objectContaining({ completed: true, resolution: ANSWER }),
          ]);
          await fixture.release(answered);
          await notices.waitForTurn("coordinator", /\[question #\d+ answered\]/);
        });
        await test.step("GOAL-02-Dormant-Child-Reached", async () => {
          await expect
            .poll(
              async () => {
                await runDormancyPass({ ...fixture, task: child });
                return (await childState.task())?.taskState;
              },
              { timeout: 90_000, intervals: [250, 500, 1_000] },
            )
            .toMatchObject({ phase: "assess", assessMode: "dormant" });
          await settleTaskEffects({ ...fixture, task: child }, ["runtime_stop"]);
          await expect
            .poll(
              async () =>
                (await childState.agents()).agents.find((row) => row.wireName === "coordinator")
                  ?.pid,
              { timeout: 40_000 },
            )
            .toBeNull();
          expect(await notices.prompts("coordinator", GOALIE_ASSIGNMENT)).toEqual([]);
          await fixture.release(assign);
          await fixture.waitForGate(commitOne);
          // The child can reach its gate before the goalie's turn ends, and the
          // scripted bag is only persisted at gates and turn end.
          await observer.waitForTurn("coordinator", /A goal child escalated a question\./);
          expect((await goalieBag()).assignment).toMatchObject({ ok: true });
          const prompt = await notices.waitForPrompt("coordinator", GOALIE_ASSIGNMENT);
          expect(prompt.promptText).toContain(ASSIGNMENT);
          expect(await notices.prompts("coordinator", GOALIE_ASSIGNMENT)).toHaveLength(1);
          expect((await childState.task())?.taskState).toMatchObject({ phase: "execute" });
          await observeAgentCommit(fixture, "coordinator", child);
          await fixture.release(commitOne);
          await childState.waitForAttempts(1);
        });
        await test.step("GOAL-02-Suggestion-Stays-With-Child", async () => {
          await fixture.waitForGate(suggested);
          const pass = await childState.waitForValidation({
            kind: "result",
            status: "completed",
            roundStatus: "settled",
          });
          initialValidationId = pass.id;
          expect(pass.findings).toEqual([
            expect.objectContaining({
              ref: finding,
              severity: "MAJOR",
              decisionStatus: "suggested",
            }),
          ]);
          await notices.waitForPrompt("coordinator", SETTLEMENT);
          expect(await observer.prompts("coordinator", OWNER_NOTICE)).toEqual([]);
          expect(
            await observer.prompts(
              "coordinator",
              /A goal child (?:settled into|is in) Result review\./,
            ),
          ).toEqual([]);
        });
        await test.step("GOAL-02-Escalation-Reaches-Goalie", async () => {
          await fixture.release(suggested);
          await fixture.waitForGate(ownerAnswer);
          const prompt = await observer.waitForPrompt("coordinator", OWNER_NOTICE);
          expect(prompt.promptText).toContain(`Finding ${finding} needs owner review.`);
          expect(prompt.promptText).toContain(`option 1: ${OPTION_ONE}`);
          expect(prompt.promptText).toContain(`option 2: ${OPTION_TWO}`);
        });
        let frozen = "";
        await test.step("GOAL-02-Goalie-Answer", async () => {
          await fixture.release(ownerAnswer);
          await fixture.waitForGate(instruction);
          const prompt = await notices.waitForPrompt("coordinator", /Finding decision for/);
          expect(prompt.promptText).toContain(finding);
          expect(prompt.promptText).toContain(`The goalie answered: ${OPTION_TWO}`);
          expect(prompt.promptText).toContain(`record finding_decision fixed on ${finding}`);
          await fixture.release(instruction);
          await fixture.waitForGate(commitTwo);
          frozen = (await observeAgentCommit(fixture, "coordinator", child)).sha;
          await fixture.release(commitTwo);
          await childState.waitForAttempts(2);
          const pass = await childState.waitForValidation({
            kind: "result",
            status: "completed",
            roundStatus: "settled",
            afterId: initialValidationId,
          });
          expect(pass.purpose).toBe("reverify");
          expect(pass.findings).toEqual([]);
          expect(
            (await childState.validations()).validations
              .flatMap((row) => row.findings)
              .find((row) => row.ref === finding),
          ).toMatchObject({ status: "closed", decision: "answer", closedReason: "resolved" });
          await notices.waitForTurn("coordinator", /Finding decision for/);
          expect(
            (
              await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", child))
            ).flatMap((turn) => turn.toolCalls),
          ).toContainEqual(
            expect.objectContaining({
              name: "finding_decision",
              arguments: { ref: finding, decision: "fixed" },
              result: expect.objectContaining({ ref: finding, decision: "fixed" }),
            }),
          );
        });
        await test.step("GOAL-02-Result-Review-Notice", async () => {
          await fixture.waitForGate(review);
          const prompt = await observer.waitForPrompt("coordinator", REVIEW_NOTICE);
          expect(prompt.promptText).toContain(`review: ${attemptTwo}`);
          expect((await childState.results()).currentResult?.attempts.at(-1)).toMatchObject({
            ref: attemptTwo,
            items: expect.arrayContaining([
              expect.objectContaining({ snapshot: expect.objectContaining({ headSha: frozen }) }),
            ]),
          });
          const bag = await goalieBag();
          await writeFile(bag.frozenPath, `${frozen}\n`);
          await writeFile(bag.mergePath, `${goalMergeCommand(frozen)}\n`);
        });
        const goalie = required(
          (await state.agents()).agents.find((row) => row.wireName === "coordinator"),
          "Goalie",
        );
        const parent = await worktreeHead(goalie.worktreePath);
        // The goalie's first review runs on the goal's never-reviewed Reviewer.
        const reviewer = "reviewer";
        await fixture.program(
          reviewer,
          idleReplies(
            script().turn(
              finishesValidation("The exact repaired Result is clean."),
              responds("Goal review clean."),
            ),
          ).build(),
        );
        await test.step("GOAL-02-Goalie-Validation", async () => {
          await fixture.release(review);
          await fixture.waitForGate(fastForward);
          const prompt = await observer.waitForPrompt("coordinator", SETTLEMENT);
          expect(prompt.promptText).toContain("reported on");
          const reviewerAgent = required(
            (await state.agents()).agents.find((row) => row.wireName === reviewer),
            "Goal reviewer",
          );
          await expect
            .poll(
              async () =>
                (await childState.validations()).validations.find(
                  (row) => row.validatorAgentId === reviewerAgent.id,
                ),
              { timeout: 40_000 },
            )
            .toMatchObject({
              kind: "result",
              status: "completed",
              roundStatus: "settled",
              automatic: false,
              attemptId: required(
                (await childState.results()).currentResult?.attempts.at(-1)?.id,
                "Attempt 2",
              ),
              findings: [],
            });
          await observer.waitForPrompt(reviewer, new RegExp(attemptTwo));
        });
        await test.step("GOAL-02-Fast-Forward-Refused", async () => {
          await fixture.release(fastForward);
          await fixture.waitForGate(refused);
          expect(await worktreeHead(goalie.worktreePath)).toBe(frozen);
          // A fast-forward leaves the frozen child commit itself as goal HEAD,
          // which has no second parent to carry the child's lineage.
          expect((await goalieBag()).refusal.error).toContain(
            "has no second parent; it must be a two-parent merge",
          );
          expect((await childState.results()).currentResult?.attempts.at(-1)?.state).toBe(
            "submitted",
          );
          await fixture.release(refused);
          await fixture.waitForGate(reset);
          expect(await worktreeHead(goalie.worktreePath)).toBe(parent);
        });
        await test.step("GOAL-02-Accept", async () => {
          await fixture.release(reset);
          await fixture.waitForGate(merged);
          const mergeSha = await worktreeHead(goalie.worktreePath);
          await expectMergeParents(goalie.worktreePath, mergeSha, [parent, frozen]);
          const idleTurnsBefore = (
            await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))
          ).filter((turn) => GOAL_IDLE_NUDGE.test(turn.input)).length;
          await fixture.release(merged);
          await expect
            .poll(
              async () =>
                (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator")))
                  .flatMap((turn) => turn.toolCalls)
                  .filter((call) => call.name === "accept" && call.error === undefined).length,
              { timeout: 40_000 },
            )
            .toBe(1);
          const beforeApplication = await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            projectId: fixture.seeded.projectId,
            taskId: child.id,
            kinds: ["result_document_apply"],
            observe: true,
          });
          await test.info().attach("memory-application-before-dispatch", {
            body: JSON.stringify(beforeApplication, null, 2),
            contentType: "application/json",
          });
          const application = await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            projectId: fixture.seeded.projectId,
            taskId: child.id,
            kinds: ["result_document_apply"],
          });
          expect(application).toEqual([expect.objectContaining({ state: "succeeded" })]);
          await waitForAcceptedResult(fixture, child);
          expect(await worktreeHead(goalie.worktreePath)).toBe(mergeSha);
          await observer.waitForTurn("coordinator", SETTLEMENT);
          expect(
            (await childState.results()).winningAcceptedResult?.attempts.at(-1)?.reviews,
          ).toContainEqual(
            expect.objectContaining({ decision: "accept", mergeSha, acceptedHeadSha: frozen }),
          );
          expect((await childState.task())?.taskState).toMatchObject({
            phase: "closed",
            outcome: "success",
          });
          await expect
            .poll(async () => (await childState.agents()).agents.every((row) => row.pid === null), {
              timeout: 40_000,
            })
            .toBe(true);
          await ageGoalIdleNudge(fixture);
          await expect
            .poll(
              async () =>
                (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).filter(
                  (turn) => GOAL_IDLE_NUDGE.test(turn.input),
                ).length,
              { timeout: 40_000 },
            )
            .toBeGreaterThan(idleTurnsBefore);
          expect(await observer.prompts("coordinator", REVIEW_NOTICE)).toHaveLength(1);
          expect(
            await observer.prompts("coordinator", /A goal child is in Result review\./),
          ).toEqual([]);
          for (const handle of ["coordinator", "reviewer", "reviewer_2"])
            expect(provider.branchHead(fixture.branch(handle, child))).toBeNull();
          expect(await notices.prompts("coordinator", /\[question #\d+ answered\]/)).toHaveLength(
            1,
          );
          expect(
            provider.requests.filter(
              (row) => row.method === "POST" && row.path.endsWith("/merge_requests"),
            ),
          ).not.toContainEqual(
            expect.objectContaining({
              body: expect.objectContaining({
                source_branch: fixture.branch("coordinator", child),
              }),
            }),
          );
        });
        await test.step("GOAL-02-Child-Memory-To-Goal", async () => {
          expect((await memoryChanges(fixture, child)).changes).toContainEqual(
            expect.objectContaining({
              seq: memory.seq,
              status: "applied",
              appliedVersion: expect.stringMatching(/^s/),
            }),
          );
          expect((await memoryChanges(fixture)).changes).toContainEqual(
            expect.objectContaining({ seq: memory.seq, status: "pending", content: STAGED_MEMORY }),
          );
          expect(
            await (await memoryClient(fixture)).callToolText("get_memory", { id: memory.seq }),
          ).toContain(STAGED_MEMORY);
          expect(
            await fixture.seeded.client.memory.get.query({
              projectId: fixture.seeded.projectId,
              id: memory.id,
            }),
          ).toMatchObject({ content: SHARED_MEMORY });
          await configureGoal(fixture, { holdChildStarts: true });
          await (
            await memoryClient(fixture)
          ).callToolText("create_child", {
            user_managed: false,
            title: "Read inherited memory",
            assignment: "Read the reusable retry guidance inherited from the accepted child.",
            workflow: "Standard",
            require_plan_approval: false,
          });
          const later = required(
            (
              await fixture.seeded.client.task.list.query({
                projectId: fixture.seeded.projectId,
                relatedTaskId: fixture.task.id,
              })
            ).find((row) => row.title === "Read inherited memory"),
            "Later child",
          );
          await fixture.program(
            "coordinator",
            idleReplies(
              script()
                .turn(submitsPlan("# Read guidance\n\nCheck the inherited retry guidance."))
                .on(
                  PLAN_APPROVED,
                  readsMemories({ queries: [], ids: [memory.seq] }),
                  responds("Inherited guidance read."),
                ),
            ).build(),
            later,
          );
          await configureGoal(fixture, { holdChildStarts: false });
          await expect
            .poll(
              async () =>
                (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", later)))
                  .flatMap((turn) => turn.toolCalls)
                  .filter((call) => call.name === "get_memory")
                  .map((call) => call.result),
              { timeout: 40_000 },
            )
            .toContainEqual(expect.stringContaining(STAGED_MEMORY));
        });
        await assertScriptedTurns(fixture, ["coordinator", reviewer]);
        await assertScriptedTurns(fixture, ["coordinator", "reviewer", "reviewer_2"], child);
      } finally {
        childObserver?.dispose();
        await fixture.seeded.client.e2e.setRuntimeMaxAgents.mutate({
          projectId: fixture.seeded.projectId,
          runtimeId: fixture.runtimeId,
          maxAgents: null,
        });
        observer.dispose();
      }
    },
  );
});
