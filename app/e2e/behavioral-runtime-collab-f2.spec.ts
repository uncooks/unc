// Covers the required-Result checkpoint of COLLAB-F2.
import { expect, test } from "@playwright/test";
import {
  answersQuestion,
  asksUser,
  awaitsRelease,
  bagRef,
  callsTool,
  responds,
  script,
  submitsPlan,
  submitsResult,
  updatesMemories,
} from "./helpers/agent-script";
import {
  caseMemory,
  memoryChanges,
  STAGED_MEMORY,
  withCaseMemory,
} from "./helpers/behavioral-memory";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const CHILD = "Retry guidance";
const QUESTION = "How many retries should the guidance recommend?";
const ANSWER = "Recommend up to three retries.";
const ASK = /A child escalated a question\./;
const ANSWER_NOTICE = /\[question #\d+ answered\]/;
const REMINDER = /^You have gone idle without submitting a Result\./;
const REVIEW_NOTICE = /A child submitted a Result for your review\./;
const SUMMARY = "Retry guidance is ready for review.";

test("COLLAB-F2 An Other child is reminded to submit its required Result", async ({
  page,
}, info) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      bindAgentPrograms: true,
      scenario: (unique, provider) => {
        const scenario = withCaseMemory(behavioralScenario(unique, provider));
        scenario.extraWorkflows = [{ ...scenario.workflow, name: "Standard" }];
        scenario.workflow = { ...scenario.workflow, name: "Hub", isCollabWorkflow: true };
        const hub = required(scenario.tasks[0], "Hub task");
        hub.deliverable = "answer";
        hub.requirePlanApproval = false;
        scenario.documentKinds = [{ name: "spec", description: "Project guidance" }];
        return scenario;
      },
    },
    async (fixture) => {
      const { client, projectId } = fixture.seeded;
      const provider = required(fixture.provider, "GitLab provider");
      const memory = await caseMemory(fixture);
      const hubObserver = observeBehavioralNotifications(page, fixture);
      const create = fixture.gate("collab-f2-create-child");
      const submit = fixture.gate("collab-f2-submit");
      let childObserver: ReturnType<typeof observeBehavioralNotifications> | undefined;
      try {
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                awaitsRelease(create, { busy: true }),
                callsTool("create_child", {
                  title: CHILD,
                  assignment: "Propose retry guidance and retain the reusable retry rule.",
                  product: "other",
                  workflow: "Standard",
                  require_plan_approval: false,
                }),
                responds("The child is ready to start."),
              )
              .on(ASK, answersQuestion({ answer: ANSWER }), responds("Retry count clarified."))
              .on(REVIEW_NOTICE, responds("I will consult members about the proposal.")),
          ).build(),
        );
        // The child takes the hub creator's preferred validation effort; this
        // journey covers the Result reminder without a validation pass.
        await client.user.updateUiPrefs.mutate({ validationEffort: "off" });
        await fixture.boot();
        await fixture.go();
        await fixture.waitForGate(create);
        fixture.holdRoutedSpawns();
        await fixture.release(create);
        const findChild = async () =>
          (await client.task.list.query({ projectId, relatedTaskId: fixture.task.id })).find(
            (row) => row.title === CHILD,
          );
        await expect.poll(findChild, { timeout: 40_000 }).toBeDefined();
        const child = required(await findChild(), "Other child");
        const state = behavioralState({ seeded: fixture.seeded, task: child });
        const notices = observeBehavioralNotifications(page, fixture, child);
        childObserver = notices;
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(submitsPlan("# Plan\n\nAsk about the retry count and update the guidance."))
              .on(PLAN_APPROVED, asksUser({ content: QUESTION }), responds("Waiting for guidance."))
              .on(ANSWER_NOTICE, responds("I have the retry count."))
              .on(
                REMINDER,
                awaitsRelease(submit, { busy: true }),
                callsTool(
                  "create_document",
                  {
                    title: CHILD,
                    kind: "spec",
                    body: "# Retries\n\nRecommend up to three retries.",
                    rationale: "Record the agreed retry limit.",
                  },
                  { saveAs: "proposal" },
                ),
                updatesMemories({
                  ref: `memory://${String(memory.seq)}`,
                  content: STAGED_MEMORY,
                  rationale: "Retain the agreed retry rule.",
                }),
                submitsResult({
                  command_id: "collab-f2-required-other",
                  summary: SUMMARY,
                  include: [bagRef("proposal.result_ref")],
                }),
              ),
          ).build(),
          child,
        );

        await test.step("COLLAB-F2-Required-Result-Reminder", async () => {
          expect((await client.project.get.query({ id: projectId })).repoUrl).toBe(
            provider.repoUrl,
          );
          expect(await client.task.get.query({ projectId, id: child.id })).toMatchObject({
            kind: "regular",
            parentTaskId: fixture.task.id,
            userManaged: false,
            deliveryCode: "not_required",
            resultRequirement: "required",
          });
          fixture.releaseRoutedSpawns();
          const answer = await notices.waitForPrompt("coordinator", ANSWER_NOTICE);
          expect(answer.promptText).toContain(ANSWER);
          await fixture.waitForGate(submit);
          expect((await state.results()).currentResult).toBeNull();
          const reminder = await notices.waitForPrompt("coordinator", REMINDER, answer.sequence);
          // Conversation retention suppresses this reminder.
          expect(reminder.promptText).toContain("The Result itself is the deliverable.");
          expect(reminder.promptText).not.toContain("This project has no repository.");
          await fixture.release(submit);
          const result = await state.waitForAttempts(1);
          expect(result?.attempts[0]).toMatchObject({
            state: "submitted",
            summary: SUMMARY,
          });
          expect(result?.attempts[0]?.items).toContainEqual(
            expect.objectContaining({ type: "document_proposal" }),
          );
          expect((await memoryChanges(fixture, child)).changes).toContainEqual(
            expect.objectContaining({ source: "stage", status: "pending" }),
          );
          expect(
            (await state.artifacts()).artifacts.filter((row) => row.type === "commit"),
          ).toEqual([]);
          expect(await notices.prompts("coordinator", REMINDER)).toHaveLength(1);
          await notices.waitForTurn("coordinator", REMINDER);
          await hubObserver.waitForTurn("coordinator", REVIEW_NOTICE);
          await assertScriptedTurns(fixture, ["coordinator"], child);
          await assertScriptedTurns(fixture, ["coordinator"]);
        });
      } finally {
        fixture.releaseRoutedSpawns();
        childObserver?.dispose();
        hubObserver.dispose();
      }
    },
  );
});
