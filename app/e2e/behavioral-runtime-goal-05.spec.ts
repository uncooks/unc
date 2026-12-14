import { stat, writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  bagRef,
  callsTool,
  commits,
  crashes,
  editsFiles,
  fillsTaskDetails,
  readAgentSession,
  readAgentTurns,
  responds,
  script,
  submitsPlan,
  submitsResult,
  waitForAgentAudit,
  accepts,
  capturesInputText,
  proposesDocument,
  readsDocument,
  runsCommands,
} from "./helpers/agent-script";
import { settleTaskEffects, sendBehavioralChat } from "./helpers/behavioral-dormancy";
import {
  ageGoalIdleNudge,
  configureGoal,
  GOAL_IDLE_NUDGE,
  goalScenario,
  goalMergeCommand,
} from "./helpers/behavioral-goal";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  idleReplies,
  PLAN_APPROVED,
  memoryReviewReply,
  CHILD_CLOSED,
  childClosedReply,
} from "./helpers/behavioral-programs";
import {
  acceptAndMergeResult,
  approvePlan,
  acceptResult,
  waitForSyncedResultTranscript,
} from "./helpers/behavioral-review";
import { releaseObservedCommit, required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, waitForAcceptedResult } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime, type BehavioralTask } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import {
  attachGoalDocuments,
  CHILD_DOCUMENT,
  expectGoalDocumentTip,
  expectLibraryUnchanged,
  expectReadBody,
  goalDocumentBag,
  goalDocumentScenario,
  ORIGINAL_DOCUMENT,
  REPAIRED_DOCUMENT,
  USER_DOCUMENT,
} from "./helpers/behavioral-goal-documents";

// Covers GOAL-05.

const CHILD_TITLE = "Probe the recovery boundary";
const LEFTOVER_TITLE = "Audit the recovery checklist";
const DESCENDANT_NOTICE = /^A goal descendant created a backlog task\./;
const CRASH_NOTICE = /^failed unc:\/\/\S+\/task\/\d+\n/;
const LEFTOVER_NUDGE = /There is 1 task under this goal still waiting to be triaged/;
const GOAL_FILE = "src/goal-recovery.ts";

test("GOAL-05: A child crashes, leftovers are triaged and the goal is reached", async ({
  page,
}, info) => {
  test.setTimeout(600_000);
  let projectSlug = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = goalScenario(unique, provider);
        projectSlug = scenario.slug;
        return scenario;
      },
    },
    async (fixture) => {
      const { client, projectId } = fixture.seeded;
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const prepare = fixture.gate("goal-05-prepare-child");
      const commit = fixture.gate("goal-05-goal-commit");
      const created = fixture.gate("goal-05-child-created");
      const backlog = fixture.gate("goal-05-backlog-created");
      const crash = fixture.gate("goal-05-crash-child");
      const retire = fixture.gate("goal-05-retire-child");
      const retired = fixture.gate("goal-05-child-retired");
      const nudge = fixture.gate("goal-05-leftover-nudge");
      const blocked = fixture.gate("goal-05-completion-blocked");
      const promoted = fixture.gate("goal-05-leftover-promoted");
      const partial = fixture.gate("goal-05-partial-progress");
      const reached = fixture.gate("goal-05-reached");
      const leftoverRef = `unc://${projectSlug}/task/${String(fixture.task.number + 2)}`;
      const refusal = `cannot mark the goal reached - pending under this goal: ${leftoverRef}`;
      const stateFor = (task: BehavioralTask) => behavioralState({ ...fixture, task });
      const goalieBag = async () =>
        (
          await readAgentSession<{ child: { id: string } }>(
            fixture.fakeAgentDir,
            fixture.branch("coordinator"),
          )
        ).bag;
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              fillsTaskDetails({
                title: "Recover a failed probe and triage its follow-up",
                content:
                  "Run a recovery probe, retire a failed child and hand its checklist to the backlog.",
              }),
              submitsPlan(
                "# Goal Plan\n\nRun the recovery probe and triage its checklist before completion.\n",
              ),
              responds("The recovery goal Plan is ready."),
            )
            .on(
              PLAN_APPROVED,
              awaitsRelease(prepare, { timeoutMs: 120_000 }),
              editsFiles({ [GOAL_FILE]: "export const recoveryBoundary = 'observed';\n" }),
              commits("test: record the goal recovery boundary", [GOAL_FILE]),
              awaitsRelease(commit, { timeoutMs: 120_000 }),
              callsTool(
                "create_child",
                {
                  user_managed: false,
                  title: CHILD_TITLE,
                  assignment: "Probe recovery and record any checklist work as a backlog task.",
                  workflow: "Standard",
                  require_plan_approval: false,
                },
                { saveAs: "child" },
              ),
              awaitsRelease(created, { timeoutMs: 120_000 }),
              responds("The recovery probe is started."),
            )
            .on(DESCENDANT_NOTICE, responds("The probe's checklist needs triage."))
            .on(
              CRASH_NOTICE,
              awaitsRelease(retire, { timeoutMs: 120_000 }),
              callsTool("cancel_child", { ref: bagRef("child.id") }),
              awaitsRelease(retired, { timeoutMs: 120_000 }),
              responds("The failed probe is retired. Reviewing its leftover checklist."),
            )
            .on(
              LEFTOVER_NUDGE,
              awaitsRelease(nudge, { timeoutMs: 120_000 }),
              callsTool(
                "set_task_progress",
                { pct: 100, note: "The recovery probe is finished." },
                { expectError: refusal },
              ),
              awaitsRelease(blocked, { timeoutMs: 120_000 }),
              callsTool("promote_task_to_backlog", {
                task_id: leftoverRef,
                reason: "The checklist is independent follow-up work for the user's backlog.",
              }),
              awaitsRelease(promoted, { timeoutMs: 120_000 }),
              callsTool("set_task_progress", {
                pct: 60,
                note: "Probe retired and checklist triaged.",
              }),
              awaitsRelease(partial, { timeoutMs: 120_000 }),
              callsTool("set_task_progress", { pct: 100, note: "The recovery goal is reached." }),
              awaitsRelease(reached, { timeoutMs: 120_000 }),
              submitsResult({
                command_id: "goal-05-result",
                summary:
                  "Recorded recovery evidence, retired the failed probe and promoted its checklist.",
              }),
              responds("Recovery goal Result submitted."),
            )
            .onEach(
              GOAL_IDLE_NUDGE,
              responds("Waiting for the recovery probe or its triage notice."),
            ),
        ).build(),
      );
      let leftover: BehavioralTask | undefined;
      let childWorktree = "";
      try {
        await fixture.boot();
        await fixture.go();
        await state.waitForPlan();
        await approvePlan(page);
        await state.waitForPhase("execute");
        await fixture.waitForGate(prepare);
        await configureGoal(fixture, { holdChildStarts: true, childEffort: "off" });
        await fixture.release(prepare);
        const committed = await releaseObservedCommit(fixture, commit);
        await fixture.waitForGate(created);
        const child = required(
          (
            await client.task.list.query({
              projectId,
              relatedTaskId: fixture.task.id,
            })
          ).find((row) => row.title === CHILD_TITLE),
          "Probe child",
        );
        const childRef = (await goalieBag()).child.id;
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool("read", { ref: childRef }),
                submitsPlan(
                  "# Probe Plan\n\nProbe the recovery boundary and record its checklist.\n",
                ),
                responds("The probe Plan is ready."),
              )
              .on(
                PLAN_APPROVED,
                callsTool(
                  "create_task",
                  {
                    slug: "recovery-checklist",
                    title: LEFTOVER_TITLE,
                    content: "Audit the recovery checklist in a separate follow-up task.",
                    workflow: "Standard",
                  },
                  { saveAs: "leftover" },
                ),
                awaitsRelease(backlog, { timeoutMs: 120_000 }),
                crashes({ gate: crash, exitCode: 23 }),
              ),
          ).build(),
          child,
        );
        await fixture.release(created);
        await configureGoal(fixture, { holdChildStarts: false, childEffort: "off" });
        const childState = stateFor(child);
        const childFixture = { ...fixture, task: child };
        await test.step("GOAL-05-Descendant-Triage-Notice", async () => {
          await fixture.waitForGate(backlog);
          leftover = required(
            (
              await client.task.list.query({
                projectId,
                relatedTaskId: child.id,
              })
            ).find((row) => row.title === LEFTOVER_TITLE),
            "Leftover checklist",
          );
          expect(leftover.number).toBe(fixture.task.number + 2);
          const notice = await observer.waitForPrompt("coordinator", DESCENDANT_NOTICE);
          expect(notice.promptText).toContain(`creator: #${String(child.number)} (${CHILD_TITLE})`);
          expect(notice.promptText).toContain(`creator task id: ${child.id}`);
          expect(notice.promptText).toContain(
            `created task: #${String(leftover.number)} (${LEFTOVER_TITLE})`,
          );
          expect(notice.promptText).toContain(`created task id: ${leftover.id}`);
          await observer.waitForTurn("coordinator", DESCENDANT_NOTICE);
          expect((await stateFor(leftover).task())?.taskState.phase).toBe("setup");
          const agent = required(
            (await childState.agents()).agents.find((row) => row.wireName === "coordinator"),
            "Probe coordinator",
          );
          childWorktree = agent.worktreePath;
          expect((await stat(childWorktree)).isDirectory()).toBe(true);
          await fixture.release(backlog);
          await fixture.waitForGate(crash);
        });
        const pending = required(leftover, "Leftover checklist");
        const leftoverState = stateFor(pending);
        await test.step("GOAL-05-Crash-Notice", async () => {
          await fixture.release(crash);
          await waitForAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator", child), {
            method: "PROCESS",
            path: "/process/exit",
          });
          await childState.waitForPhase("closed");
          expect((await childState.task())?.taskState.outcome).toBe("error");
          expect((await state.task())?.taskState.phase).toBe("execute");
          const notice = await observer.waitForPrompt("coordinator", CRASH_NOTICE);
          expect(notice.promptText).toMatch(
            new RegExp(`^failed unc://\\S+/task/${String(child.number)}\\n`),
          );
          expect(notice.promptText).toContain("recover its branch and worktree");
          await fixture.waitForGate(retire);
          await settleTaskEffects(childFixture, ["db_repair"]);
          expect(await observer.prompts("coordinator", CRASH_NOTICE)).toHaveLength(1);
          expect(
            (await observer.cards()).filter((card) => card.title === "Goal child failed"),
          ).toEqual([]);
          expect(
            observer.signals
              .flatMap((signal) => (signal?.type === "notificationsChanged" ? signal.cards : []))
              .filter((card) => card.title === "Goal child failed"),
          ).toEqual([]);
        });
        await test.step("GOAL-05-Retire-Failed", async () => {
          await fixture.release(retire);
          await fixture.waitForGate(retired);
          const snapshot = required(await childState.task(), "Retired child");
          expect(snapshot.taskState).toMatchObject({ phase: "closed", outcome: "error" });
          expect(snapshot.task.errorArchived).toBe(true);
          await expect
            .poll(async () => {
              try {
                await stat(childWorktree);
                return true;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
                throw error;
              }
            })
            .toBe(false);
          await ageGoalIdleNudge(fixture);
          await fixture.release(retired);
        });
        await test.step("GOAL-05-Idle-Nudge", async () => {
          await fixture.waitForGate(nudge);
          expect(
            (await observer.waitForPrompt("coordinator", LEFTOVER_NUDGE)).promptText,
          ).toContain("There is 1 task under this goal still waiting to be triaged");
          expect((await state.task())?.taskState.phase).toBe("execute");
        });
        await test.step("GOAL-05-Blocked-Completion", async () => {
          await fixture.release(nudge);
          await fixture.waitForGate(blocked);
          // Reaching this gate requires the expected MCP refusal.
          expect((await state.task())?.taskState.phase).toBe("execute");
          expect((await state.results()).currentResult).toBeNull();
          expect((await leftoverState.task())?.taskState.phase).toBe("setup");
        });
        await test.step("GOAL-05-Promote", async () => {
          await fixture.release(blocked);
          await fixture.waitForGate(promoted);
          const task = required(await leftoverState.task(), "Promoted checklist").task;
          expect(task.goalTaskId).toBeNull();
          expect(task.relatedTaskId).toBe(fixture.task.id);
          expect(task.promotedToBacklogAt).not.toBeNull();
          expect(task.phase).toBe("setup");
        });
        await test.step("GOAL-05-Partial-Progress", async () => {
          await fixture.release(promoted);
          await fixture.waitForGate(partial);
          const snapshot = required(await state.task(), "Partial goal");
          expect(snapshot.task.progressPct).toBe(60);
          expect(snapshot.taskState.phase).toBe("execute");
          expect((await state.results()).currentResult).toBeNull();
        });
        await test.step("GOAL-05-Reached", async () => {
          await fixture.release(partial);
          await fixture.waitForGate(reached);
          const snapshot = required(await state.task(), "Reached goal");
          expect(snapshot.task.progressPct).toBe(100);
          expect(snapshot.taskState).toMatchObject({ phase: "assess", assessMode: "deliverable" });
        });
        await test.step("GOAL-05-Promoted-Survives-Completion", async () => {
          await fixture.release(reached);
          await state.waitForAttempts(1);
          await observer.waitForTurn("coordinator", LEFTOVER_NUDGE);
          const refusalCall = (
            await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))
          )
            .flatMap((turn) => turn.toolCalls)
            .find((call) => call.expectedError === refusal);
          expect(required(refusalCall, "Blocked completion call").error).toContain(refusal);
          await settleTaskEffects(fixture, ["goal_reached_publish", "result_publish"]);
          await expect
            .poll(
              async () => (await state.results()).currentResult?.attempts[0]?.publication.state,
              { timeout: 60_000 },
            )
            .toBe("designated");
          // The card swaps its publication-failure block for Accept and merge
          // once it renders the designated pull request. The shorter card moves
          // its header in the bottom-pinned transcript, so wait for that swap
          // before clicking the header.
          const card = page.getByTestId("result-card");
          await expect(card.getByTestId("result-accept-and-merge-primary")).toBeVisible();
          await card.getByRole("button", { name: "Open Result review", exact: true }).click();
          await expect(page.getByTestId("result-panel")).toBeVisible();
          await acceptAndMergeResult(page);
          await waitForAcceptedResult(fixture);
          expect((await state.task())?.taskState).toMatchObject({
            phase: "closed",
            outcome: "success",
          });
          await settleTaskEffects(fixture, ["goal_cascade"]);
          expect((await leftoverState.task())?.taskState).toMatchObject({
            phase: "setup",
            outcome: null,
          });
          expect((await leftoverState.agents()).agents).toHaveLength(0);
          expect(
            required(fixture.provider, "GitLab").branchContainsCommit("main", committed.sha),
          ).toBe(true);
          expect(await observer.prompts("coordinator", CRASH_NOTICE)).toHaveLength(1);
          await assertScriptedTurns(fixture, ["coordinator"]);
          await assertScriptedTurns(fixture, ["coordinator"], child);
        });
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

test.describe("GOAL-14", () => {
  // Covers GOAL-14.

  interface Read {
    ref: string;
    path: string;
  }
  interface Bag {
    first: { result_ref: string };
    second: { result_ref: string };
    repaired: { result_ref: string };
    global: Read;
    tip: Read;
    bare: Read;
    bareAfterRepair: Read;
  }
  const REPAIR = /Goal document publication needs repair\./;

  test("GOAL-14: Goal acceptance publishes every private document head after drift repair", async ({
    page,
  }, info) => {
    test.setTimeout(480_000);
    await withBehavioralRuntime(
      page,
      info,
      { fakeGitLab: true, scenario: goalDocumentScenario },
      async (fixture) => {
        const { client, projectId } = fixture.seeded;
        const state = behavioralState(fixture),
          provider = required(fixture.provider, "GitLab");
        const docs = await attachGoalDocuments(fixture),
          first = required(docs[0], "First"),
          second = required(docs[1], "Second");
        const gate = (name: string) => fixture.gate(`goal-14-${name}`);
        const create = gate("create"),
          created = gate("created"),
          commit = gate("commit"),
          review = gate("review");
        const merged = gate("merged"),
          accepted = gate("accepted"),
          repair = gate("repair"),
          repaired = gate("repaired");
        const wait = (name: string) => awaitsRelease(name, { busy: true, timeoutMs: 120_000 });
        const mergeFile = `${fixture.fakeAgentDir}/goal-14-merge.sh`;
        const observer = observeBehavioralNotifications(page, fixture);
        await fixture.program(
          "coordinator",
          script()
            .turn(
              fillsTaskDetails({
                title: "Publish staged goal documents",
                content:
                  "Publish child changes only with goal acceptance, preserving global drift.",
              }),
              submitsPlan("# Goal Plan\nDelegate contract changes and publish together."),
              responds("Goal Plan ready."),
            )
            .on(
              PLAN_APPROVED,
              wait(create),
              callsTool("create_child", {
                user_managed: false,
                title: "Document child",
                assignment: "Update both inherited contracts.",
                workflow: "Standard",
                require_plan_approval: false,
              }),
              wait(created),
              responds("Child created."),
            )
            .on(
              /A goal child settled into review\./,
              wait(review),
              runsCommands(`sh '${mergeFile}'`),
              wait(merged),
              accepts({ refPattern: "unc://[^\\s]+/result/\\d+-\\d+" }),
              wait(accepted),
              responds("Both documents staged."),
            )
            .on(
              "goal-14-publish",
              callsTool("set_task_progress", { pct: 100, note: "Child work is staged." }),
              submitsResult({
                command_id: "goal-14-root-1",
                summary: "Repository Result with staged goal documents.",
              }),
              responds("Goal Result ready."),
            )
            .on(
              REPAIR,
              wait(repair),
              capturesInputText("current global revision is (unc://[^\\s;]+)", "globalRef"),
              capturesInputText("staged goal tip is (unc://[^\\s]+)\\.", "tipRef"),
              readsDocument(bagRef("globalRef"), "global"),
              readsDocument(bagRef("tipRef"), "tip"),
              readsDocument(first.bare, "bare"),
              proposesDocument({
                ref: bagRef("global.ref"),
                body: REPAIRED_DOCUMENT,
                rationale: "Preserve the user's timeout with the child's retries.",
                saveAs: "repaired",
              }),
              readsDocument(first.bare, "bareAfterRepair"),
              wait(repaired),
              callsTool("set_task_progress", { pct: 100, note: "Global drift preserved." }),
              submitsResult({
                command_id: "goal-14-root-2",
                summary: "Repaired documents with the confirmed repository merge.",
                include: [bagRef("repaired.result_ref")],
              }),
              responds("Repaired goal Result ready."),
            )
            .onEach(GOAL_IDLE_NUDGE, responds("Waiting for document acceptance."))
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
          const child = required(
            (
              await client.task.list.query({
                projectId,
                relatedTaskId: fixture.task.id,
              })
            ).find((row) => row.title === "Document child"),
            "Child",
          );
          const cf = { ...fixture, task: child };
          await fixture.program(
            "coordinator",
            script()
              .turn(
                submitsPlan("# Child Plan\nUpdate both contracts."),
                responds("Child Plan ready."),
              )
              .on(
                PLAN_APPROVED,
                readsDocument(first.original.resultRef, "source"),
                proposesDocument({
                  ref: bagRef("source.ref"),
                  body: CHILD_DOCUMENT,
                  rationale: "Record bounded retries.",
                  saveAs: "first",
                }),
                readsDocument(second.original.resultRef, "source"),
                proposesDocument({
                  ref: bagRef("source.ref"),
                  body: CHILD_DOCUMENT,
                  rationale: "Record deployment retries.",
                  saveAs: "second",
                }),
                editsFiles({ "src/goal-publish.ts": "export const retries = 3;\n" }),
                commits("test: implement goal publication", ["src/goal-publish.ts"]),
                wait(commit),
                submitsResult({
                  command_id: "goal-14-child",
                  summary: "Two contract changes.",
                  include: [bagRef("first.result_ref"), bagRef("second.result_ref")],
                }),
                responds("Child Result ready."),
              )
              .onEach(/^Session ending\./, memoryReviewReply())
              .onEach(/^\[document /, responds("Document change recorded."))
              .build(),
            child,
          );
          await fixture.release(created);
          await configureGoal(fixture, { holdChildStarts: false });
          const frozen = await releaseObservedCommit(cf, commit);
          await fixture.waitForGate(review);
          await writeFile(mergeFile, `${goalMergeCommand(frozen.sha)}\n`);
          await fixture.release(review);
          await releaseObservedCommit(fixture, merged);
          await fixture.waitForGate(accepted);
          await waitForAcceptedResult(fixture, child);
          const childBag = await goalDocumentBag<Bag>(cf);
          await fixture.release(accepted);
          let firstResultId = "";
          let currentGlobalRef = "",
            mergeRequests = 0,
            mainAfterMerge: string | null = null;
          await test.step("GOAL-14-Repository-Only-Result", async () => {
            await sendBehavioralChat(fixture, "goal-14-publish");
            firstResultId = required((await state.waitForAttempts(1))?.id, "Initial goal Result");
            expect(
              (await state.results()).currentResult?.attempts[0]?.items
                .filter((item) => item.role === "primary")
                .map((item) => item.type),
            ).toEqual(["repository_snapshot"]);
            await expectGoalDocumentTip(fixture, first.bare, childBag.first.result_ref);
            await expectGoalDocumentTip(fixture, second.bare, childBag.second.result_ref);
            await expectLibraryUnchanged(fixture, docs);
            await settleTaskEffects(fixture, ["goal_reached_publish", "result_publish"]);
            await expect
              .poll(
                async () => (await state.results()).currentResult?.attempts[0]?.publication.state,
              )
              .toBe("designated");
          });
          await test.step("GOAL-14-Global-Drift", async () => {
            const changed = await client.document.update.mutate({
              projectId,
              documentId: first.documentId,
              version: first.original.version,
              title: first.original.title,
              kind: first.original.kind,
              body: USER_DOCUMENT,
              rationale: "Add the user's timeout before goal acceptance.",
            });
            currentGlobalRef = first.bare + `-${changed.version}`;
            expect(currentGlobalRef).not.toBe(childBag.first.result_ref);
            await expectGoalDocumentTip(fixture, first.bare, childBag.first.result_ref);
            expect(
              (await client.document.get.query({ projectId, documentId: second.documentId })).body,
            ).toBe(ORIGINAL_DOCUMENT);
          });
          await test.step("GOAL-14-Accept-Requests-Repair", async () => {
            await page.reload();
            await acceptAndMergeResult(page);
            await fixture.waitForGate(repair);
            await state.waitForPhase("execute");
            expect((await state.results()).currentResult).toBeNull();
            const notice = await observer.waitForPrompt("coordinator", REPAIR);
            expect(notice.promptText).toContain(`doc get ${currentGlobalRef}`);
            expect(notice.promptText).toContain(childBag.first.result_ref);
            expect(
              await client.document.get.query({ projectId, documentId: first.documentId }),
            ).toMatchObject({ body: USER_DOCUMENT, version: first.original.version + 1 });
            expect(
              await client.document.get.query({ projectId, documentId: second.documentId }),
            ).toMatchObject({ body: ORIGINAL_DOCUMENT, version: second.original.version });
            mainAfterMerge = provider.branchHead("main");
            mergeRequests = provider.requests.filter(
              (row) => row.method === "PUT" && row.path.endsWith("/merge"),
            ).length;
            expect(provider.mergeRequestState(1)).toBe("merged");
            expect(mergeRequests).toBe(1);
            expect(await state.phase()).not.toBe("closed");
          });
          await test.step("GOAL-14-Exact-Global-Rebase", async () => {
            await fixture.release(repair);
            await fixture.waitForGate(repaired);
            const bag = await goalDocumentBag<Bag>(fixture);
            expect(bag.global.ref).toBe(currentGlobalRef);
            await expectReadBody(bag.global, USER_DOCUMENT);
            expect(bag.tip.ref).toBe(childBag.first.result_ref);
            await expectReadBody(bag.tip, CHILD_DOCUMENT);
            expect(bag.bareAfterRepair.ref).toBe(childBag.first.result_ref);
            await expectReadBody(bag.bareAfterRepair, CHILD_DOCUMENT);
            expect(bag.bare.ref).toBe(childBag.first.result_ref);
            await expectReadBody(bag.bare, CHILD_DOCUMENT);
            const diff = await client.document.diff.query({
              projectId,
              taskId: fixture.task.id,
              target: { kind: "proposal_diff", proposalRef: bag.repaired.result_ref },
            });
            expect(diff.to.body).toBe(REPAIRED_DOCUMENT);
            await fixture.release(repaired);
            const fresh = await state.waitForAttempts(1);
            expect(fresh?.id).not.toBe(firstResultId);
            expect(fresh?.attempts).toHaveLength(1);
          });
          await test.step("GOAL-14-Publish-All-Heads", async () => {
            const attempt = required(
              (await state.results()).currentResult?.attempts.at(-1),
              "Repaired Result attempt",
            );
            expect(attempt.items.filter((item) => item.type === "document_proposal")).toHaveLength(
              1,
            );
            expect(
              attempt.items.some((item) => item.displayMetadata.ref === childBag.second.result_ref),
            ).toBe(false);
            await page.reload();
            await waitForSyncedResultTranscript(page);
            // The reload can restore the drawer on the Result that requested
            // changes, so accept the repaired attempt by its ref.
            await acceptResult(page, { ref: attempt.ref, summary: attempt.summary });
            await expect
              .poll(
                async () => {
                  const phase = await state.phase();
                  if (phase === "closed") {
                    expect(
                      (await client.document.get.query({ projectId, documentId: first.documentId }))
                        .body,
                    ).toBe(REPAIRED_DOCUMENT);
                    expect(
                      (
                        await client.document.get.query({
                          projectId,
                          documentId: second.documentId,
                        })
                      ).body,
                    ).toBe(CHILD_DOCUMENT);
                  }
                  return phase;
                },
                { timeout: 40_000 },
              )
              .toBe("closed");
            await waitForAcceptedResult(fixture);
            await settleTaskEffects(fixture, ["result_document_apply"]);
            expect(
              await client.document.get.query({ projectId, documentId: first.documentId }),
            ).toMatchObject({ body: REPAIRED_DOCUMENT, version: first.original.version + 2 });
            expect(
              await client.document.get.query({ projectId, documentId: second.documentId }),
            ).toMatchObject({ body: CHILD_DOCUMENT, version: second.original.version + 1 });
            const childAgent = required(
              (await behavioralState(cf).agents()).agents.find(
                (row) => row.wireName === "coordinator",
              ),
              "Child author",
            );
            const revisions = await client.document.revisions.query({
              projectId,
              documentId: second.documentId,
            });
            expect(revisions[0]?.rationale).toContain("Proposal author: coordinator; source task:");
            expect(revisions[0]?.rationale).toContain(child.title);
            expect(revisions[0]).toMatchObject({
              actorAgentId: childAgent.id,
              actingTaskId: fixture.task.id,
            });
            expect((await state.task())?.taskState).toMatchObject({
              phase: "closed",
              outcome: "success",
            });
          });
          await test.step("GOAL-14-No-Second-Merge", async () => {
            const before = await Promise.all(
              docs.map(({ documentId }) =>
                client.document.revisions.query({ projectId, documentId }),
              ),
            );
            await settleTaskEffects(fixture, ["result_document_apply", "result_member_merge"]);
            const after = await Promise.all(
              docs.map(({ documentId }) =>
                client.document.revisions.query({ projectId, documentId }),
              ),
            );
            expect(after).toEqual(before);
            expect(provider.branchHead("main")).toBe(mainAfterMerge);
            expect(
              provider.requests.filter(
                (row) => row.method === "PUT" && row.path.endsWith("/merge"),
              ),
            ).toHaveLength(mergeRequests);
          });
          await assertScriptedTurns(fixture, ["coordinator"]);
          await assertScriptedTurns(fixture, ["coordinator"], child);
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
