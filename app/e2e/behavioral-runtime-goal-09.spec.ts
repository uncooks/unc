import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  accepts,
  awaitsRelease,
  callsTool,
  commits,
  editsFiles,
  fillsTaskDetails,
  resolvesMemoryConflict,
  responds,
  runsCommands,
  script,
  submitsPlan,
  submitsResult,
  updatesMemories,
  bagRef,
  capturesInputText,
  proposesDocument,
  readsDocument,
} from "./helpers/agent-script";
import {
  configureGoal,
  GOAL_CHILD_ACCEPTANCE_CONFIRMED,
  GOAL_CHILD_ACCEPTANCE_RETURNED,
  GOAL_IDLE_NUDGE,
  goalMergeCommand,
  goalScenario,
} from "./helpers/behavioral-goal";
import {
  caseMemory,
  memoryChanges,
  SHARED_MEMORY,
  STAGED_MEMORY,
  withCaseMemory,
} from "./helpers/behavioral-memory";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  idleReplies,
  PLAN_APPROVED,
  memoryReviewReply,
  CHILD_CLOSED,
  childClosedReply,
} from "./helpers/behavioral-programs";
import { acceptAndMergeResult, approvePlan } from "./helpers/behavioral-review";
import { required, releaseObservedCommit } from "./helpers/behavioral-result-cases";
import {
  assertScriptedTurns,
  observeAgentCommit,
  waitForAcceptedResult,
} from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import {
  attachGoalDocuments,
  CHILD_DOCUMENT,
  COMBINED_DOCUMENT,
  expectGoalDocumentTip,
  expectLibraryUnchanged,
  expectReadBody,
  goalDocumentBag,
  goalDocumentScenario,
  ORIGINAL_DOCUMENT,
  OTHER_CHILD_DOCUMENT,
} from "./helpers/behavioral-goal-documents";

// Covers GOAL-09.

const CHILD_REVIEW = /A goal child settled into review\./;
// Direct repair inputs begin with this phrase.
const CONFLICT = /^Your staged memory changes need repair before acceptance\./;
const REACH = "Reach the goal with the repaired retry guidance.";
const CURRENT_ONE = "Use bounded retries with two attempts.";
const CURRENT_TWO = "Use bounded retries with four attempts.";
const CHILD_COMBINED = "Use three bounded retries while preserving two-attempt compatibility.";
const ROOT_COMBINED =
  "Use three bounded retries with two-attempt compatibility and four-attempt recovery.";
const RESULT_REF = "unc://[^\\s]+/result/\\d+-\\d+";

test("GOAL-09 Memory conflicts in a goal", async ({ page }, info) => {
  test.setTimeout(420_000);
  let slug = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = withCaseMemory(goalScenario(unique, provider));
        slug = scenario.slug;
        return scenario;
      },
    },
    async (fixture) => {
      const { client, projectId } = fixture.seeded;
      const memory = await caseMemory(fixture);
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const create = fixture.gate("goal-09-create");
      const created = fixture.gate("goal-09-created");
      const acceptOne = fixture.gate("goal-09-accept-one");
      const acceptTwo = fixture.gate("goal-09-accept-two");
      const childRepair = fixture.gate("goal-09-child-repair");
      const commitOne = fixture.gate("goal-09-commit-one");
      const commitTwo = fixture.gate("goal-09-commit-two");
      const rootRepair = fixture.gate("goal-09-root-repair");
      const provider = required(fixture.provider, "GitLab");
      const mergeScript = (number: number) =>
        `bash "$UNC_AGENT_DIR/scratch/goal-09-merge-${String(number)}.sh"`;
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              fillsTaskDetails({
                title: "Repair reusable retry guidance",
                content: "Coordinate a reviewed retry implementation and reusable guidance.",
              }),
              submitsPlan("# Goal plan\n\nDeliver verified retry behavior."),
            )
            .on(
              PLAN_APPROVED,
              awaitsRelease(create, { busy: true, timeoutMs: 120_000 }),
              callsTool("create_child", {
                user_managed: false,
                title: "Retry implementation D",
                assignment: "Implement three bounded retries and record reusable guidance.",
                workflow: "Standard",
                require_plan_approval: false,
              }),
              awaitsRelease(created, { busy: true, timeoutMs: 120_000 }),
              responds("Child D started."),
            )
            .on(
              CHILD_REVIEW,
              awaitsRelease(acceptOne, { busy: true, timeoutMs: 120_000 }),
              runsCommands(mergeScript(1)),
              accepts({ refPattern: RESULT_REF }),
              responds("First child acceptance attempted."),
            )
            .on(
              CHILD_REVIEW,
              awaitsRelease(acceptTwo, { busy: true, timeoutMs: 120_000 }),
              runsCommands(mergeScript(2)),
              accepts({ refPattern: RESULT_REF }),
              responds("Repaired child merged. Waiting for acceptance confirmation."),
            )
            .on(
              REACH,
              callsTool("set_task_progress", { pct: 100, note: "Retry guidance is verified." }),
              submitsResult({
                command_id: "goal-09-root-one",
                summary: "Verified retries and reusable guidance.",
              }),
            )
            .on(
              CONFLICT,
              awaitsRelease(rootRepair, { busy: true, timeoutMs: 120_000 }),
              resolvesMemoryConflict({ project: slug, seq: memory.seq, content: ROOT_COMBINED }),
              callsTool("set_task_progress", { pct: 100, note: "Retry guidance is verified." }),
              submitsResult({
                command_id: "goal-09-root-two",
                summary: "Combined retry compatibility and recovery guidance.",
              }),
            )
            .on(GOAL_CHILD_ACCEPTANCE_RETURNED, responds("Waiting for the child to resubmit."))
            .on(
              GOAL_CHILD_ACCEPTANCE_CONFIRMED,
              responds("Repaired child accepted into goal staging."),
            )
            .onEach(GOAL_IDLE_NUDGE, responds("Waiting for reviewed retry delivery.")),
        ).build(),
      );
      let childObserver: ReturnType<typeof observeBehavioralNotifications> | undefined;
      try {
        await fixture.boot();
        await fixture.go();
        await state.waitForPlan();
        await approvePlan(page);
        await fixture.waitForGate(create);
        await configureGoal(fixture, { holdChildStarts: true, childEffort: "off" });
        await fixture.release(create);
        await fixture.waitForGate(created);
        const child = required(
          (
            await client.task.list.query({
              projectId,
              relatedTaskId: fixture.task.id,
            })
          ).find((row) => row.title === "Retry implementation D"),
          "Child D",
        );
        const childState = behavioralState({ seeded: fixture.seeded, task: child });
        childObserver = observeBehavioralNotifications(page, fixture, child);
        const childNotices = childObserver;
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(submitsPlan("# Child plan\n\nImplement and verify three retries."))
              .on(
                PLAN_APPROVED,
                updatesMemories({
                  ref: `memory://${String(memory.seq)}`,
                  content: STAGED_MEMORY,
                  rationale: "Record verified retry behavior",
                }),
                editsFiles({ "src/retries.ts": "export const retries = 3;\n" }),
                commits("Implement bounded retries", ["src/retries.ts"]),
                awaitsRelease(commitOne, { timeoutMs: 120_000 }),
                submitsResult({
                  command_id: "goal-09-child-one",
                  summary: "Three bounded retries.",
                }),
              )
              .on(
                CONFLICT,
                awaitsRelease(childRepair, { busy: true, timeoutMs: 120_000 }),
                resolvesMemoryConflict({ project: slug, seq: memory.seq, content: CHILD_COMBINED }),
                editsFiles({
                  "src/retries.ts":
                    "export const retries = 3;\nexport const compatibleRetries = 2;\n",
                }),
                commits("Preserve retry compatibility", ["src/retries.ts"]),
                awaitsRelease(commitTwo, { timeoutMs: 120_000 }),
                submitsResult({
                  command_id: "goal-09-child-two",
                  summary: "Three retries with compatibility.",
                }),
              ),
          ).build(),
          child,
        );
        await fixture.release(created);
        await configureGoal(fixture, { holdChildStarts: false });
        await fixture.waitForGate(commitOne);
        await observeAgentCommit(fixture, "coordinator", child);
        await fixture.release(commitOne);
        await childState.waitForAttempts(1);
        await fixture.waitForGate(acceptOne);
        expect((await memoryChanges(fixture, child)).changes).toContainEqual(
          expect.objectContaining({ status: "pending", content: STAGED_MEMORY }),
        );
        expect(await client.memory.get.query({ projectId, id: memory.id })).toMatchObject({
          content: SHARED_MEMORY,
        });
        await client.memory.update.mutate({ projectId, id: memory.id, content: CURRENT_ONE });
        const writeMerge = async (number: number) => {
          const result = required(
            (await childState.results()).currentResult?.attempts.at(-1),
            "Child attempt",
          );
          const frozen = required(
            result.items.find((item) => item.type === "goal_child_snapshot")?.snapshot?.headSha,
            "Snapshot",
          );
          // The projection's exact frozen SHA is also the observed coordinator artifact.
          const committed = await observeAgentCommit(fixture, "coordinator", child);
          expect(frozen).toBe(committed.sha);
          const goalie = required(
            (await state.agents()).agents.find((row) => row.wireName === "coordinator"),
            "Goalie",
          );
          const root = join(fixture.reposDir, "agents", String(goalie.id), "scratch");
          await mkdir(root, { recursive: true });
          await writeFile(
            join(root, `goal-09-merge-${String(number)}.sh`),
            goalMergeCommand(committed.sha),
          );
        };
        await test.step("GOAL-09-Child-Conflict-Wakes-Child", async () => {
          await writeMerge(1);
          await fixture.release(acceptOne);
          await fixture.waitForGate(childRepair);
          const notice = await childNotices.waitForPrompt("coordinator", CONFLICT);
          const returned = await observer.waitForPrompt(
            "coordinator",
            GOAL_CHILD_ACCEPTANCE_RETURNED,
          );
          expect(returned.promptText).toContain(`memory://${String(memory.seq)}`);
          expect(notice.promptText).toContain(`memory://${String(memory.seq)}`);
          expect(notice.promptText).toContain("content:");
          expect(notice.promptText).toContain(
            `$UNC_AGENT_DIR/${slug}/mem/${String(memory.seq)}.md`,
          );
          expect(await childNotices.prompts("coordinator", CONFLICT)).toHaveLength(1);
          expect((await childState.results()).currentResult?.attempts[0]?.state).toBe(
            "changes_requested",
          );
          expect((await memoryChanges(fixture, child)).changes).toContainEqual(
            expect.objectContaining({ status: "conflict" }),
          );
          expect(await client.memory.get.query({ projectId, id: memory.id })).toMatchObject({
            content: CURRENT_ONE,
          });
          await fixture.release(childRepair);
          await fixture.waitForGate(commitTwo);
          await observeAgentCommit(fixture, "coordinator", child);
          await fixture.release(commitTwo);
          await childState.waitForAttempts(2);
          await fixture.waitForGate(acceptTwo);
          await writeMerge(2);
          await fixture.release(acceptTwo);
          await waitForAcceptedResult(fixture, child);
          await observeAgentCommit(fixture);
          expect((await memoryChanges(fixture)).changes).toContainEqual(
            expect.objectContaining({ status: "pending", content: CHILD_COMBINED }),
          );
        });
        await client.memory.update.mutate({ projectId, id: memory.id, content: CURRENT_TWO });
        await client.task.sendCoordinatorInput.mutate({
          ...state.owner,
          text: REACH,
          commandId: crypto.randomUUID(),
        });
        await state.waitForAttempts(1);
        // Accept and merge needs the exact Result's designated pull request.
        const waitForDesignation = () =>
          expect
            .poll(
              async () => (await state.results()).currentResult?.attempts.at(-1)?.publication.state,
              { timeout: 60_000 },
            )
            .toBe("designated");
        await test.step("GOAL-09-Root-Conflict-Reassess", async () => {
          await waitForDesignation();
          await acceptAndMergeResult(page);
          await fixture.waitForGate(rootRepair);
          const notice = await observer.waitForPrompt("coordinator", CONFLICT);
          expect(notice.promptText).toContain("Call set_task_progress(100)");
          expect(notice.promptText).toContain("before submit_result");
          expect(await observer.prompts("coordinator", CONFLICT)).toHaveLength(1);
          expect(
            provider.requests.filter(
              (request) =>
                request.method === "PUT" && /\/merge_requests\/\d+\/merge$/.test(request.path),
            ),
          ).toHaveLength(0);
          expect((await state.results()).currentResult?.attempts[0]?.state).toBe(
            "changes_requested",
          );
          expect((await state.task())?.taskState.phase).toBe("execute");
        });
        await test.step("GOAL-09-Applied", async () => {
          await fixture.release(rootRepair);
          await state.waitForAttempts(2);
          await waitForDesignation();
          await acceptAndMergeResult(page);
          await waitForAcceptedResult(fixture);
          expect(await client.memory.get.query({ projectId, id: memory.id })).toMatchObject({
            content: ROOT_COMBINED,
          });
          expect((await memoryChanges(fixture)).changes).toContainEqual(
            expect.objectContaining({
              status: "applied",
              appliedBaseContent: CURRENT_TWO,
              appliedContent: ROOT_COMBINED,
            }),
          );
          expect(
            await client.memory.changelog.query({ projectId, seq: memory.seq }),
          ).toContainEqual(
            expect.objectContaining({
              status: "applied",
              diff: expect.objectContaining({
                content: expect.objectContaining({ new: ROOT_COMBINED }),
              }),
            }),
          );
          await assertScriptedTurns(fixture, ["coordinator"]);
          await assertScriptedTurns(fixture, ["coordinator"], child);
        });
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

test.describe("GOAL-13", () => {
  // Covers GOAL-13.

  interface Bag {
    original: { ref: string; path: string };
    tip: { ref: string; path: string };
    proposal: { result_ref: string };
    rebased: { result_ref: string };
  }
  const REPAIR = /is not based on the current goal tip/;

  test("GOAL-13: A later child rebases onto the accepted goal document tip", async ({
    page,
  }, info) => {
    test.setTimeout(420_000);
    await withBehavioralRuntime(
      page,
      info,
      { fakeGitLab: true, scenario: goalDocumentScenario },
      async (fixture) => {
        const { client, projectId } = fixture.seeded;
        const state = behavioralState(fixture);
        const docs = await attachGoalDocuments(fixture);
        const first = required(docs[0], "Document");
        const gate = (name: string) => fixture.gate(`goal-13-${name}`);
        const create = gate("create"),
          created = gate("created"),
          commitA = gate("commit-a"),
          commitB = gate("commit-b");
        const mergeA = gate("merge-a"),
          mergedA = gate("merged-a"),
          acceptedA = gate("accepted-a");
        const mergeB = gate("merge-b"),
          mergedB = gate("merged-b"),
          refusedB = gate("refused-b");
        const repair = gate("repair"),
          rebased = gate("rebased"),
          mergeRepair = gate("merge-repair"),
          mergedRepair = gate("merged-repair"),
          acceptedB = gate("accepted-b");
        const wait = (name: string) => awaitsRelease(name, { busy: true, timeoutMs: 120_000 });
        const mergeFile = `${fixture.fakeAgentDir}/goal-13-merge.sh`;
        const observer = observeBehavioralNotifications(page, fixture);
        await fixture.program(
          "coordinator",
          script()
            .turn(
              fillsTaskDetails({
                title: "Rebase competing documents",
                content: "Stage compatible child edits without global publication.",
              }),
              submitsPlan("# Goal Plan\nDelegate independent document edits."),
              responds("Goal Plan ready."),
            )
            .on(
              PLAN_APPROVED,
              wait(create),
              callsTool("create_child", {
                user_managed: false,
                title: "A",
                assignment: "Add bounded retries.",
                workflow: "Standard",
                require_plan_approval: false,
              }),
              callsTool("create_child", {
                user_managed: false,
                title: "B",
                assignment: "Add overflow handling.",
                workflow: "Standard",
                require_plan_approval: false,
              }),
              wait(created),
              responds("Children created."),
            )
            .on(
              /A goal child settled into review\./,
              wait(mergeA),
              runsCommands(`sh '${mergeFile}'`),
              wait(mergedA),
              accepts({ refPattern: "unc://[^\\s]+/result/\\d+-\\d+" }),
              wait(acceptedA),
              responds("A accepted."),
            )
            .on(
              /A goal child settled into review\./,
              wait(mergeB),
              runsCommands(`sh '${mergeFile}'`),
              wait(mergedB),
              accepts({
                refPattern: "unc://[^\\s]+/result/\\d+-\\d+",
                expectError: "document proposal base is no longer current",
                saveAs: "conflict",
              }),
              wait(refusedB),
              responds("B must rebase onto A."),
            )
            .on(
              /A goal child settled into review\./,
              wait(mergeRepair),
              runsCommands(`sh '${mergeFile}'`),
              wait(mergedRepair),
              accepts({ refPattern: "unc://[^\\s]+/result/\\d+-\\d+" }),
              wait(acceptedB),
              responds("Combined tip accepted."),
            )
            .onEach(GOAL_IDLE_NUDGE, responds("Waiting for document work."))
            .onEach(/^\[document /, responds("Document change recorded."))
            .onEach(CHILD_CLOSED, childClosedReply())
            .build(),
        );
        try {
          await fixture.boot();
          await fixture.go();
          await state.waitForPlan();
          await approvePlan(page);
          await fixture.waitForGate(create);
          await configureGoal(fixture, { holdChildStarts: true });
          await fixture.release(create);
          await fixture.waitForGate(created);
          const children = await client.task.list.query({
            projectId,
            relatedTaskId: fixture.task.id,
          });
          const a = required(
              children.find((row) => row.title === "A"),
              "A",
            ),
            b = required(
              children.find((row) => row.title === "B"),
              "B",
            );
          const af = { ...fixture, task: a },
            bf = { ...fixture, task: b };
          const bObserver = observeBehavioralNotifications(page, fixture, b);
          for (const [child, body, commitGate] of [
            [a, CHILD_DOCUMENT, commitA],
            [b, OTHER_CHILD_DOCUMENT, commitB],
          ] as const) {
            const program = script()
              .turn(
                submitsPlan(`# ${child.title} Plan\nEdit inherited document.`),
                responds("Child Plan ready."),
              )
              .on(
                PLAN_APPROVED,
                readsDocument(first.original.resultRef, "original"),
                proposesDocument({
                  ref: bagRef("original.ref"),
                  body,
                  rationale: `Record ${child.title}'s change.`,
                  saveAs: "proposal",
                }),
                editsFiles({
                  [`src/goal-document-${child.title}.ts`]: `export const child = '${child.title}';\n`,
                }),
                commits(`test: add ${child.title}'s document change`, [
                  `src/goal-document-${child.title}.ts`,
                ]),
                wait(commitGate),
                submitsResult({
                  command_id: `goal-13-${child.title}-1`,
                  summary: `${child.title} document change.`,
                  include: [bagRef("proposal.result_ref")],
                }),
                responds("Child Result ready."),
              );
            if (child.id === b.id)
              program.on(
                REPAIR,
                wait(repair),
                capturesInputText("current goal tip (unc://[^\\s`]+/proposal/\\d+)", "tipRef"),
                readsDocument(bagRef("tipRef"), "tip"),
                proposesDocument({
                  ref: bagRef("tip.ref"),
                  body: COMBINED_DOCUMENT,
                  rationale: "Preserve both accepted and later changes.",
                  saveAs: "rebased",
                }),
                wait(rebased),
                submitsResult({
                  command_id: "goal-13-B-2",
                  summary: "Combined child changes.",
                  include: [bagRef("rebased.result_ref")],
                }),
                responds("Rebased Result ready."),
              );
            await fixture.program(
              "coordinator",
              program
                .onEach(/^Session ending\./, memoryReviewReply())
                .onEach(/^\[document /, responds("Document change recorded."))
                .build(),
              child,
            );
          }
          let aProposal = "",
            bProposal = "",
            frozenB = "";
          try {
            await test.step("GOAL-13-Same-Base", async () => {
              await fixture.release(created);
              await configureGoal(fixture, { holdChildStarts: false });
              await fixture.waitForGate(commitA);
              await fixture.waitForGate(commitB);
              for (const f of [af, bf]) {
                const bag = await goalDocumentBag<Bag>(f);
                expect(bag.original.ref).toBe(first.original.resultRef);
                await expectReadBody(bag.original, ORIGINAL_DOCUMENT);
              }
              aProposal = (await goalDocumentBag<Bag>(af)).proposal.result_ref;
              bProposal = (await goalDocumentBag<Bag>(bf)).proposal.result_ref;
              const frozenA = await releaseObservedCommit(af, commitA);
              await behavioralState(af).waitForAttempts(1);
              await fixture.waitForGate(mergeA);
              await writeFile(mergeFile, `${goalMergeCommand(frozenA.sha)}\n`);
              frozenB = (await releaseObservedCommit(bf, commitB)).sha;
              await behavioralState(bf).waitForAttempts(1);
              await expectLibraryUnchanged(fixture, docs);
            });
            await test.step("GOAL-13-First-Accept-Stages", async () => {
              await fixture.release(mergeA);
              await releaseObservedCommit(fixture, mergedA);
              await fixture.waitForGate(acceptedA);
              await waitForAcceptedResult(fixture, a);
              await expectGoalDocumentTip(fixture, first.bare, aProposal);
              await expectLibraryUnchanged(fixture, docs);
              await fixture.release(acceptedA);
            });
            await test.step("GOAL-13-Later-Accept-Conflicts", async () => {
              await fixture.waitForGate(mergeB);
              await writeFile(mergeFile, `${goalMergeCommand(frozenB)}\n`);
              await fixture.release(mergeB);
              await releaseObservedCommit(fixture, mergedB);
              await fixture.waitForGate(refusedB);
              await fixture.waitForGate(repair);
              expect((await behavioralState(bf).results()).currentResult?.attempts[0]?.state).toBe(
                "changes_requested",
              );
              const notice = await bObserver.waitForPrompt("coordinator", REPAIR);
              expect(notice.promptText).toContain(`Run \`doc get ${aProposal}\``);
              expect(notice.promptText).toContain(
                "apply your change to the goal tip with `doc update`, then submit the new proposal.",
              );
              await expectGoalDocumentTip(fixture, first.bare, aProposal);
              await expectLibraryUnchanged(fixture, docs);
              await fixture.release(refusedB);
            });
            await test.step("GOAL-13-Rebase-On-Tip", async () => {
              await fixture.release(repair);
              await fixture.waitForGate(rebased);
              const bag = await goalDocumentBag<Bag>(bf);
              expect(bag.tip.ref).toBe(aProposal);
              await expectReadBody(bag.tip, CHILD_DOCUMENT);
              expect(bag.rebased.result_ref).not.toBe(bProposal);
              const diff = await client.document.diff.query({
                projectId,
                taskId: b.id,
                target: { kind: "proposal_diff", proposalRef: bag.rebased.result_ref },
              });
              expect(diff.to.body).toBe(COMBINED_DOCUMENT);
              await expectLibraryUnchanged(fixture, docs);
              await fixture.release(rebased);
              await behavioralState(bf).waitForAttempts(2);
            });
            await test.step("GOAL-13-Rebased-Accept", async () => {
              await fixture.waitForGate(mergeRepair);
              await writeFile(mergeFile, `${goalMergeCommand(frozenB)}\n`);
              await fixture.release(mergeRepair);
              await releaseObservedCommit(fixture, mergedRepair);
              await fixture.waitForGate(acceptedB);
              await waitForAcceptedResult(fixture, b);
              await expectGoalDocumentTip(
                fixture,
                first.bare,
                (await goalDocumentBag<Bag>(bf)).rebased.result_ref,
              );
              expect((await behavioralState(af).task())?.taskState).toMatchObject({
                phase: "closed",
                outcome: "success",
              });
              expect(await state.phase()).toBe("execute");
              await expectLibraryUnchanged(fixture, docs);
              await fixture.release(acceptedB);
            });
            await assertScriptedTurns(fixture, ["coordinator"]);
            await assertScriptedTurns(fixture, ["coordinator"], a);
            await assertScriptedTurns(fixture, ["coordinator"], b);
          } finally {
            bObserver.dispose();
          }
        } finally {
          await fixture.seeded.client.e2e.setRuntimeMaxAgents.mutate({
            projectId: fixture.seeded.projectId,
            runtimeId: fixture.runtimeId,
            maxAgents: null,
          });
          observer.dispose();
          await page.goto("about:blank");
        }
      },
    );
  });
});
