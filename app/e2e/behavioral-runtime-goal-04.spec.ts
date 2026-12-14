// Covers GOAL-04.
import { stat } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  callsTool,
  commits,
  decidesFindings,
  editsFiles,
  fillsTaskDetails,
  finishesValidation,
  readAgentSession,
  readAgentTurns,
  reportsFindings,
  responds,
  script,
  submitsPlan,
  submitsResult,
  updatesFindings,
} from "./helpers/agent-script";
import { sendBehavioralChat, settleTaskEffects } from "./helpers/behavioral-dormancy";
import { configureGoal, GOAL_IDLE_NUDGE, goalScenario } from "./helpers/behavioral-goal";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED, SETTLEMENT } from "./helpers/behavioral-programs";
import { approvePlan } from "./helpers/behavioral-review";
import { required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, observeAgentCommit } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState, worktreeHead } from "./helpers/behavioral-state";

const PATH = "src/tray/retry-budget.ts";
const ASSIGNMENT = "Implement the retry budget and preserve completed repairs.";
const REPLACEMENT = "Finish the retry budget from the frozen fifth attempt, including its finding.";
const CHECKPOINT = "Confirm the replacement handoff is complete.";

test("GOAL-04: The review budget runs out and a replacement child takes over", async ({
  page,
}, info) => {
  test.setTimeout(600_000);
  let slug = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = goalScenario(unique, provider, { goalValidators: ["Reviewer"] });
        slug = scenario.slug;
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const create = fixture.gate("goal-04-create");
      const created = fixture.gate("goal-04-created");
      const replacementCreated = fixture.gate("goal-04-replacement-created");
      const replacementStarted = fixture.gate("goal-04-replacement-started");
      const attemptRefs = Array.from({ length: 5 }, (_, i) => `unc://${slug}/result/1-${i + 1}`);
      const findingRefs = Array.from(
        { length: 5 },
        (_, i) => `unc://${slug}/validation/${i * 2 + 1}/1`,
      );
      const commitGates = Array.from({ length: 5 }, (_, i) =>
        fixture.gate(`goal-04-commit-${i + 1}`),
      );
      const reviewGates = Array.from({ length: 5 }, (_, i) =>
        fixture.gate(`goal-04-review-${i + 1}`),
      );
      const changeGates = Array.from({ length: 5 }, (_, i) =>
        fixture.gate(`goal-04-changes-${i + 1}`),
      );
      const goalie = script()
        .turn(
          fillsTaskDetails({ title: "Finish the retry budget", content: ASSIGNMENT }),
          submitsPlan(
            "# Goal Plan\n\nReview successive retry-budget repairs, then replace a capped child.\n",
          ),
        )
        .on(
          PLAN_APPROVED,
          awaitsRelease(create, { timeoutMs: 120_000 }),
          callsTool(
            "create_child",
            {
              user_managed: false,
              title: "Retry budget R",
              assignment: ASSIGNMENT,
              workflow: "Standard",
              require_plan_approval: false,
            },
            { saveAs: "source" },
          ),
          awaitsRelease(created, { timeoutMs: 120_000 }),
          responds("R is ready to start."),
        );
      for (let i = 0; i < 5; i++) {
        const attempt = required(attemptRefs[i], "Attempt ref");
        const reviewGate = required(reviewGates[i], "Review gate");
        const changeGate = required(changeGates[i], "Change gate");
        // The first review takes the goal's never-reviewed Reviewer.
        const reviewer = i === 0 ? "reviewer" : `reviewer_${i + 1}`;
        const validation = i * 2 + 1;
        goalie.on(
          new RegExp(`A goal child[^]*review: ${attempt.replaceAll(".", "\\.")}(?!\\d)`),
          awaitsRelease(reviewGate, { timeoutMs: 120_000 }),
          callsTool(
            "request_validation",
            { ref: attempt, assignment: `Check retry-budget edge case ${i + 1}.` },
            { saveAs: `review${i + 1}` },
          ),
          responds(`Attempt ${i + 1} is under review.`),
        );
        goalie.on(
          new RegExp(`/validation/${validation}: 1 finding`),
          awaitsRelease(changeGate, { timeoutMs: 120_000 }),
          ...(i < 4
            ? [
                callsTool("request_changes", {
                  ref: attempt,
                  assignment: `Repair retry-budget edge case ${i + 1}.`,
                }),
                responds(`Repair ${i + 1} requested.`),
              ]
            : [
                callsTool(
                  "request_changes",
                  { ref: attempt, assignment: "Repair the fifth retry-budget edge case." },
                  {
                    expectError: "request_changes_attempt_cap:attempt=5,cap=5",
                    saveAs: "capRefusal",
                  },
                ),
                callsTool(
                  "create_child",
                  {
                    user_managed: false,
                    title: "Retry budget R2",
                    assignment: REPLACEMENT,
                    workflow: "Standard",
                    require_plan_approval: false,
                    from_result: attempt,
                  },
                  { saveAs: "replacement" },
                ),
                callsTool(
                  "create_child",
                  {
                    user_managed: false,
                    title: "Duplicate retry budget replacement",
                    assignment: REPLACEMENT,
                    workflow: "Standard",
                    from_result: attempt,
                  },
                  { expectError: "create_child_live_replacement", saveAs: "duplicateRefusal" },
                ),
                awaitsRelease(replacementCreated, { timeoutMs: 120_000 }),
                responds("The replacement is starting at the fifth attempt."),
              ]),
        );
        await fixture.program(
          reviewer,
          idleReplies(
            script()
              .turn(
                reportsFindings([
                  {
                    severity: "MAJOR",
                    title: `Retry-budget edge case ${i + 1}`,
                    detail: `Attempt ${i + 1} does not preserve retry-budget boundary ${i + 1}.`,
                  },
                ]),
                finishesValidation(`Retry-budget boundary ${i + 1} needs repair.`),
                responds("Review complete."),
              )
              .on(
                /re-verification/i,
                updatesFindings(
                  "assigned",
                  "resolved",
                  `Retry-budget boundary ${i + 1} is repaired.`,
                ),
                finishesValidation("The requested repair is correct."),
                responds("Repair verified."),
              ),
          ).build(),
        );
      }
      goalie
        .onEach(SETTLEMENT, responds("Repair verification settled."))
        .onEach(GOAL_IDLE_NUDGE, responds("The retry-budget child is still under review."))
        .on(CHECKPOINT, responds("The replacement handoff is complete."));
      await fixture.program("coordinator", idleReplies(goalie).build());
      try {
        await fixture.boot();
        await fixture.go();
        await state.waitForPlan();
        await approvePlan(page);
        await fixture.waitForGate(create);
        await configureGoal(fixture, { holdChildStarts: true, childEffort: "off" });
        await fixture.release(create);
        await fixture.waitForGate(created);
        const children = await fixture.seeded.client.task.list.query({
          projectId: fixture.seeded.projectId,
          relatedTaskId: fixture.task.id,
        });
        const source = required(
          children.find((row) => row.title === "Retry budget R"),
          "R",
        );
        const childFixture = { ...fixture, task: source };
        const childState = behavioralState(childFixture);
        const childObserver = observeBehavioralNotifications(page, fixture, source);
        try {
          const child = script()
            .turn(
              submitsPlan(
                "# Child Plan\n\nImplement the retry budget and repair reviewed boundaries.\n",
              ),
            )
            .on(
              PLAN_APPROVED,
              editsFiles({ [PATH]: "export const repairedBoundaries = 0;\n" }),
              commits("fix: implement retry budget", [PATH]),
              awaitsRelease(required(commitGates[0], "First commit gate"), { timeoutMs: 120_000 }),
              submitsResult({ command_id: "goal-04-attempt-1", summary: "Initial retry budget." }),
            );
          for (let i = 0; i < 4; i++) {
            child.on(
              /^Validation of .* found issues:/,
              editsFiles({ [PATH]: `export const repairedBoundaries = ${i + 1};\n` }),
              decidesFindings([required(findingRefs[i], "Finding ref")], "fixed"),
              commits(`fix: repair retry-budget boundary ${i + 1}`, [PATH]),
              awaitsRelease(required(commitGates[i + 1], "Repair commit gate"), {
                timeoutMs: 120_000,
              }),
              submitsResult({
                command_id: `goal-04-attempt-${i + 2}`,
                summary: `Repaired retry-budget boundary ${i + 1}.`,
              }),
            );
          }
          await fixture.program("coordinator", idleReplies(child).build(), source);
          await fixture.release(created);
          await configureGoal(fixture, { holdChildStarts: false, childEffort: "off" });
          await fixture.waitForGate(required(commitGates[0], "Initial commit gate"));
          await observeAgentCommit(fixture, "coordinator", source);
          await fixture.release(required(commitGates[0], "Initial commit gate"));
          await childState.waitForAttempts(1);
          expect(
            (await fixture.seeded.client.task.taskMetaSlice.query(childState.owner)).task
              .validationEffort,
          ).toBe("off");

          let originalReviewer: number | null = null;
          await test.step("GOAL-04-Request-Changes", async () => {
            await fixture.waitForGate(required(reviewGates[0], "First review gate"));
            await fixture.release(required(reviewGates[0], "First review gate"));
            const pass = await childState.waitForValidation({
              kind: "result",
              status: "completed",
              roundStatus: "settled",
            });
            originalReviewer = pass.validatorAgentId;
            expect(pass.findings).toEqual([
              expect.objectContaining({ ref: findingRefs[0], severity: "MAJOR" }),
            ]);
            await fixture.waitForGate(required(changeGates[0], "First change gate"));
            await fixture.release(required(changeGates[0], "First change gate"));
            const prompt = await childObserver.waitForPrompt(
              "coordinator",
              /^Validation of .* found issues:/,
            );
            expect(prompt.promptText).toContain(required(attemptRefs[0], "First attempt ref"));
            expect(prompt.promptText).toContain(required(findingRefs[0], "First finding ref"));
            expect(prompt.promptText).toContain("Repair retry-budget edge case 1.");
            expect(prompt.promptText).toContain("Assignment for this turn:");
            await fixture.waitForGate(required(commitGates[1], "Second commit gate"));
            await observeAgentCommit(fixture, "coordinator", source);
            expect(
              (await childState.validations()).validations
                .flatMap((row) => row.findings)
                .find((row) => row.ref === findingRefs[0]),
            ).toMatchObject({ decision: "fixed" });
            await fixture.release(required(commitGates[1], "Second commit gate"));
            await childState.waitForAttempts(2);
          });
          let frozenHead = "";
          let sourceWorktree = "";
          await test.step("GOAL-04-Review-Cap", async () => {
            for (let i = 1; i < 5; i++) {
              const attempts = required(await childState.waitForAttempts(i + 1), "Source Result");
              const attempt = required(attempts.attempts.at(-1), "Current source attempt");
              expect(attempt.ref).toBe(attemptRefs[i]);
              const repair = await childState.waitForValidation({
                kind: "result",
                attemptId: attempt.id,
                status: "completed",
                roundStatus: "settled",
              });
              expect(repair.purpose).toBe("reverify");
              expect(repair.validatorAgentId).toBe(originalReviewer);
              expect(repair.findings).toHaveLength(0);
              expect(
                (await childState.validations()).validations
                  .flatMap((row) => row.findings)
                  .find((row) => row.ref === findingRefs[i - 1]),
              ).toMatchObject({ status: "closed", closedReason: "resolved" });
              await fixture.waitForGate(required(reviewGates[i], "Review gate"));
              await fixture.release(required(reviewGates[i], "Review gate"));
              const pass = await childState.waitForValidation({
                kind: "result",
                attemptId: attempt.id,
                status: "completed",
                afterId: repair.id,
                roundStatus: "settled",
              });
              expect(pass.purpose).toBe("fresh");
              originalReviewer = pass.validatorAgentId;
              expect(pass.findings).toEqual([
                expect.objectContaining({ ref: findingRefs[i], severity: "MAJOR" }),
              ]);
              await fixture.waitForGate(required(changeGates[i], "Change gate"));
              if (i === 4) {
                const snapshot = required(
                  attempt.items.find((item) => item.type === "goal_child_snapshot"),
                  "Frozen source snapshot",
                );
                frozenHead = required(snapshot.snapshot, "Frozen source snapshot metadata").headSha;
                sourceWorktree = required(
                  (await childState.agents()).agents.find((row) => row.wireName === "coordinator"),
                  "Source coordinator",
                ).worktreePath;
                await configureGoal(fixture, { holdChildStarts: true, childEffort: "off" });
                await fixture.release(required(changeGates[i], "Fifth change gate"));
              } else {
                await fixture.release(required(changeGates[i], "Change gate"));
                await fixture.waitForGate(required(commitGates[i + 1], "Repair commit gate"));
                await observeAgentCommit(fixture, "coordinator", source);
                await fixture.release(required(commitGates[i + 1], "Repair commit gate"));
              }
            }
            await fixture.waitForGate(replacementCreated);
            const bag = (
              await readAgentSession(fixture.fakeAgentDir, fixture.branch("coordinator"))
            ).bag;
            expect(bag.capRefusal).toMatchObject({
              error: expect.stringContaining("request_changes_attempt_cap:attempt=5,cap=5"),
            });
            const reviews = (await childState.validations()).validations.filter(
              (row) => row.status === "completed",
            );
            expect(new Set(reviews.map((row) => row.attemptId)).size).toBe(5);
            expect((await childState.results()).currentResult?.attempts).toHaveLength(5);
          });
          const replacements = await fixture.seeded.client.task.list.query({
            projectId: fixture.seeded.projectId,
            relatedTaskId: fixture.task.id,
          });
          const replacement = required(
            replacements.find((row) => row.title === "Retry budget R2"),
            "R2",
          );
          const replacementState = behavioralState({ ...fixture, task: replacement });
          await test.step("GOAL-04-Replacement-Created", async () => {
            expect(replacements).toHaveLength(2);
            expect((await replacementState.task())?.task).toMatchObject({
              goalTaskId: fixture.task.id,
            });
            expect(
              (await replacementState.agents()).agents.every((agent) => agent.pid === null),
            ).toBe(true);
            expect((await childState.task())?.taskState.phase).toBe("assess");
            expect((await childState.task())?.task.errorArchived).toBe(false);
            const bag = (
              await readAgentSession(fixture.fakeAgentDir, fixture.branch("coordinator"))
            ).bag;
            expect(bag.duplicateRefusal).toMatchObject({
              error: expect.stringContaining("create_child_live_replacement"),
            });
            await fixture.program(
              "coordinator",
              idleReplies(
                script().turn(
                  awaitsRelease(replacementStarted, { timeoutMs: 120_000 }),
                  responds("The replacement has the fifth attempt and its repair assignment."),
                ),
              ).build(),
              replacement,
            );
            await fixture.release(replacementCreated);
          });
          const replacementObserver = observeBehavioralNotifications(page, fixture, replacement);
          try {
            await test.step("GOAL-04-Replacement-Packet", async () => {
              await configureGoal(fixture, { holdChildStarts: false, childEffort: "off" });
              await fixture.waitForGate(replacementStarted);
              const prompt = await replacementObserver.waitForPrompt(
                "coordinator",
                /^Validation of .* found issues:/,
              );
              expect(prompt.promptText).toMatch(
                new RegExp(
                  `^Validation of ${required(attemptRefs[4], "Fifth attempt ref")} found issues:`,
                ),
              );
              expect(prompt.promptText).toContain(required(findingRefs[4], "Carried finding ref"));
              expect(prompt.promptText).toContain("Retry-budget edge case 5");
              expect(prompt.promptText).toContain("Assignment for this turn:\n" + REPLACEMENT);
              const agent = required(
                (await replacementState.agents()).agents.find(
                  (row) => row.wireName === "coordinator",
                ),
                "Replacement coordinator",
              );
              expect(await worktreeHead(agent.worktreePath)).toBe(frozenHead);
              await fixture.release(replacementStarted);
            });
            await test.step("GOAL-04-Source-Retired", async () => {
              await childState.waitForPhase("closed");
              expect((await childState.task())?.taskState.outcome).toBe("error");
              expect((await childState.task())?.task.errorArchived).toBe(true);
              const cleanup = await settleTaskEffects(childFixture, ["worktree_cleanup"]);
              expect(cleanup.filter((row) => row.kind === "worktree_cleanup")).not.toHaveLength(0);
              await expect
                .poll(
                  async () =>
                    stat(sourceWorktree).then(
                      () => true,
                      () => false,
                    ),
                  { timeout: 40_000 },
                )
                .toBe(false);
              await settleTaskEffects({ ...fixture, task: replacement }, [
                "goal_child_replacement_retire",
              ]);
              await sendBehavioralChat(fixture, CHECKPOINT);
              await observer.waitForTurn("coordinator", CHECKPOINT);
              expect(
                await observer.prompts("coordinator", /^failed unc:\/\/\S+\/task\/\d+/),
              ).toHaveLength(0);
              await replacementObserver.waitForTurn(
                "coordinator",
                /^Validation of .* found issues:/,
              );
              const turns = await readAgentTurns(
                fixture.fakeAgentDir,
                fixture.branch("coordinator", replacement),
              );
              expect(turns[0]?.input).toContain(REPLACEMENT);
              await assertScriptedTurns(fixture, [
                "coordinator",
                "reviewer",
                ...Array.from({ length: 4 }, (_, i) => `reviewer_${i + 2}`),
              ]);
              await assertScriptedTurns(fixture, ["coordinator"], source);
              await assertScriptedTurns(fixture, ["coordinator"], replacement);
            });
          } finally {
            replacementObserver.dispose();
          }
        } finally {
          childObserver.dispose();
        }
      } finally {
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
