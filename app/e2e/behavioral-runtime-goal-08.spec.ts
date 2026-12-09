import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  callsTool,
  fillsTaskDetails,
  finishesAssignment,
  readAgentSession,
  responds,
  script,
  submitsPlan,
  accepts,
  bagRef,
  commits,
  editsFiles,
  proposesDocument,
  readsDocument,
  runsCommands,
  submitsResult,
} from "./helpers/agent-script";
import {
  configureGoal,
  GOAL_IDLE_NUDGE,
  goalScenario,
  goalMergeCommand,
} from "./helpers/behavioral-goal";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  idleReplies,
  memoryReviewReply,
  PLAN_APPROVED,
  CHILD_CLOSED,
  childClosedReply,
} from "./helpers/behavioral-programs";
import { approvePlan } from "./helpers/behavioral-review";
import { required, releaseObservedCommit } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, waitForAcceptedResult } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { writeFile } from "node:fs/promises";
import { sendBehavioralChat, settleTaskEffects } from "./helpers/behavioral-dormancy";
import {
  attachGoalDocuments,
  CHILD_DOCUMENT,
  expectGoalDocumentTip,
  expectLibraryUnchanged,
  expectReadBody,
  goalDocumentBag,
  goalDocumentScenario,
  ORIGINAL_DOCUMENT,
} from "./helpers/behavioral-goal-documents";
import { renderedAbandonActionCredentials } from "./helpers/task-action";

// Covers GOAL-08.

const CHILD_TITLE = "Build the export pipeline";
const WORKER_TASK = "GOAL-08: check the export fixtures";
const OUTCOME = "The export fixtures are consistent.";
const WORKER = "dev_2";
const FINISHED = /\[assignment #\d+ finished\] by dev_2\b/;
const LONG_IDLE = /^This worker has been idle for a while and the task is still running:/;
const MEMORY_REVIEW = /^Session ending\./;

test("GOAL-08: The goalie stops its idle worker while a child runs", async ({ page }, info) => {
  test.setTimeout(420_000);
  await withBehavioralRuntime(
    page,
    info,
    { fakeGitLab: true, scenario: (unique, provider) => goalScenario(unique, provider) },
    async (fixture) => {
      const { client, projectId } = fixture.seeded;
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const prepare = fixture.gate("goal-08-prepare-child");
      const created = fixture.gate("goal-08-child-created");
      const stop = fixture.gate("goal-08-stop-worker");
      const agent = async (wire: string) =>
        required(
          (await state.agents()).agents.find((row) => row.wireName === wire),
          wire,
        );
      const goalieBag = async () =>
        (
          await readAgentSession<{ gracefulStop: { ok: boolean; retired: boolean } }>(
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
                title: "Ship the export pipeline",
                content: "Build the export pipeline through a child and check its fixtures.",
              }),
              submitsPlan(
                "# Goal Plan\n\nBuild the export pipeline in a child. A Dev worker checks the fixtures.\n",
              ),
              responds("The export goal Plan is ready."),
            )
            .on(
              PLAN_APPROVED,
              awaitsRelease(prepare, { timeoutMs: 120_000 }),
              callsTool("create_child", {
                user_managed: false,
                title: CHILD_TITLE,
                assignment: "Build the export pipeline.",
                workflow: "Standard",
                require_plan_approval: false,
              }),
              awaitsRelease(created, { timeoutMs: 120_000 }),
              callsTool("add_worker", { role: "dev", n: 1, assignments: [WORKER_TASK] }),
              responds("The export child is starting and the worker has the fixture check."),
            )
            .on(FINISHED, responds("The fixture check is done."))
            .on(
              LONG_IDLE,
              awaitsRelease(stop, { timeoutMs: 120_000 }),
              callsTool("stop_agent", { agent_id: WORKER }, { saveAs: "gracefulStop" }),
              responds("The worker is finished and stopping."),
            ),
        ).build(),
      );
      await fixture.program(
        WORKER,
        idleReplies(
          script()
            .on(WORKER_TASK, finishesAssignment({ outcome: OUTCOME }))
            .on(MEMORY_REVIEW, memoryReviewReply()),
        ).build(),
      );
      try {
        await fixture.boot();
        await fixture.go();
        await state.waitForPlan();
        await approvePlan(page);
        await state.waitForPhase("execute");
        await fixture.waitForGate(prepare);
        await configureGoal(fixture, { holdChildStarts: true, childEffort: "off" });
        await fixture.release(prepare);
        await fixture.waitForGate(created);
        const child = required(
          (
            await client.task.list.query({
              projectId,
              relatedTaskId: fixture.task.id,
            })
          ).find((row) => row.title === CHILD_TITLE),
          "Export child",
        );
        const childState = behavioralState({ ...fixture, task: child });
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                submitsPlan("# Export Plan\n\nBuild the export pipeline.\n"),
                responds("The export Plan is ready."),
              )
              .on(PLAN_APPROVED, responds("Building the export pipeline.")),
          ).build(),
          child,
        );
        await configureGoal(fixture, { holdChildStarts: false });
        await fixture.release(created);
        await test.step("GOAL-08-Worker-Finished", async () => {
          const finished = await observer.waitForPrompt("coordinator", FINISHED);
          expect(finished.promptText).toMatch(
            new RegExp(`\\[assignment #\\d+ finished\\] by ${WORKER}: ${OUTCOME}`),
          );
          await observer.waitForTurn("coordinator", FINISHED);
          await expect
            .poll(async () => (await agent(WORKER)).state, { timeout: 40_000 })
            .toBe("idle");
          expect((await agent(WORKER)).pid).not.toBeNull();
        });
        await test.step("GOAL-08-Child-Live", async () => {
          await configureGoal(fixture, { holdChildStarts: false, childEffort: "off" });
          await childState.waitForPhase("execute", 60_000);
          expect(await state.phase()).toBe("execute");
          await expect
            .poll(async () => (await agent("coordinator")).state, { timeout: 40_000 })
            .toBe("idle");
        });
        await test.step("GOAL-08-Long-Idle-Nudge", async () => {
          const worker = await agent(WORKER);
          // The coordinator's `idle` column can lead the runtime's own idle
          // event the nudge requires, so the decision is retried until the
          // runtime's last word catches up. Each retry only ages the worker
          // further. The aged clock is durable, so the scheduler's runtime pass
          // can send the nudge between retries; later calls then hit the
          // cooldown, and the delivered prompt is the evidence instead.
          await expect
            .poll(
              async () =>
                (
                  await client.e2e.ageAndNudgeLongIdleWorker.mutate({
                    ...state.owner,
                    agentId: worker.id,
                    ms: 11 * 60 * 1000,
                  })
                ).fired || (await observer.prompts("coordinator", LONG_IDLE)).length > 0,
              { timeout: 20_000 },
            )
            .toBe(true);
          const reminder = await observer.waitForPrompt("coordinator", LONG_IDLE);
          expect(reminder.promptText).toContain(`- \`${WORKER}\`: idle for`);
          await fixture.waitForGate(stop);
          const again = await client.e2e.ageAndNudgeLongIdleWorker.mutate({
            ...state.owner,
            agentId: worker.id,
            ms: 1,
          });
          expect(again.fired).toBe(false);
          expect(await observer.prompts("coordinator", LONG_IDLE)).toHaveLength(1);
          expect(await observer.prompts("coordinator", GOAL_IDLE_NUDGE)).toHaveLength(0);
        });
        await test.step("GOAL-08-Stop-Worker", async () => {
          await fixture.release(stop);
          await observer.waitForTurn("coordinator", LONG_IDLE);
          expect((await goalieBag()).gracefulStop).toEqual({ ok: true, retired: false });
          await observer.waitForPrompt(WORKER, MEMORY_REVIEW);
          await expect
            .poll(
              async () => ({ state: (await agent(WORKER)).state, pid: (await agent(WORKER)).pid }),
              { timeout: 40_000 },
            )
            .toEqual({ state: "unknown", pid: null });
          expect(await childState.phase()).toBe("execute");
          await assertScriptedTurns(fixture, ["coordinator", WORKER]);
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

test.describe("GOAL-12", () => {
  // Covers GOAL-12.

  interface Read {
    ref: string;
    path: string;
  }
  interface Bag {
    proposal: { result_ref: string };
    first: Read;
    second: Read;
    tip: Read;
    exact: Read;
  }

  test("GOAL-12: Document grants and private tips follow the goal", async ({ page }, info) => {
    test.setTimeout(420_000);
    await withBehavioralRuntime(
      page,
      info,
      {
        fakeGitLab: true,
        scenario: goalDocumentScenario,
      },
      async (fixture) => {
        const { client, projectId } = fixture.seeded;
        const state = behavioralState(fixture);
        const docs = await attachGoalDocuments(fixture);
        const first = required(docs[0], "First document");
        const second = required(docs[1], "Second document");
        const gate = (name: string) => fixture.gate(`goal-12-${name}`);
        const create = gate("create"),
          created = gate("created"),
          accessed = gate("accessed");
        const started = gate("started"),
          commit = gate("commit"),
          review = gate("review");
        const merged = gate("merged"),
          accepted = gate("accepted"),
          rootRead = gate("root-read");
        const childRead = gate("child-read"),
          revoked = gate("revoked");
        const wait = (name: string) => awaitsRelease(name, { busy: true, timeoutMs: 120_000 });
        const mergeFile = `${fixture.fakeAgentDir}/goal-12-merge.sh`;
        await fixture.program(
          "coordinator",
          script()
            .turn(
              fillsTaskDetails({
                title: "Stage inherited documents",
                content: "Delegate document work without publishing it globally.",
              }),
              submitsPlan("# Goal Plan\nDelegate document changes."),
              responds("Goal Plan ready."),
            )
            .on(
              PLAN_APPROVED,
              wait(create),
              callsTool("create_child", {
                user_managed: false,
                title: "A",
                assignment: "Edit inherited documents.",
                workflow: "Standard",
                require_plan_approval: false,
              }),
              callsTool("create_child", {
                user_managed: false,
                title: "B",
                assignment: "Read inherited documents.",
                workflow: "Standard",
                require_plan_approval: false,
              }),
              wait(created),
              responds("Children created."),
            )
            .on(
              /A goal child settled into review\./,
              wait(review),
              runsCommands(`sh '${mergeFile}'`),
              wait(merged),
              accepts({ refPattern: "unc://[^\\s]+/result/\\d+-\\d+" }),
              wait(accepted),
              responds("A staged privately."),
            )
            .on(
              "goal-12-read-tip",
              readsDocument(first.bare, "tip"),
              readsDocument(first.original.resultRef, "exact"),
              callsTool(
                "update_document",
                { ref: first.bare, body: CHILD_DOCUMENT, rationale: "Bare refs must not mutate." },
                { expectError: "exact document revision" },
              ),
              wait(rootRead),
              responds("Private and immutable reads checked."),
            )
            .onEach(GOAL_IDLE_NUDGE, responds("Waiting for document work."))
            .onEach(/^\[document /, responds("Attachment change recorded."))
            .onEach(CHILD_CLOSED, childClosedReply())
            .build(),
        );
        try {
          await fixture.boot();
          await fixture.go();
          await state.waitForPlan();
          await approvePlan(page);
          await fixture.waitForGate(create);
          await configureGoal(fixture, { holdChildStarts: true, childEffort: "off" });
          await fixture.release(create);
          await fixture.waitForGate(created);
          const children = await client.task.list.query({
            projectId,
            relatedTaskId: fixture.task.id,
          });
          const a = required(
            children.find((row) => row.title === "A"),
            "A",
          );
          const b = required(
            children.find((row) => row.title === "B"),
            "B",
          );
          const af = { ...fixture, task: a },
            bf = { ...fixture, task: b };
          await client.document.attach.mutate({
            projectId,
            documentId: first.documentId,
            taskId: a.id,
            revisionId: first.original.revision.id,
            role: "reference",
            agentAccess: "read",
          });
          await fixture.program(
            "coordinator",
            script()
              .turn(
                submitsPlan("# A Plan\nEdit the inherited contract."),
                responds("A Plan ready."),
              )
              .on(
                PLAN_APPROVED,
                readsDocument(first.original.resultRef, "first"),
                readsDocument(second.original.resultRef, "second"),
                proposesDocument({
                  ref: bagRef("first.ref"),
                  body: CHILD_DOCUMENT,
                  rationale: "Record bounded retries.",
                  saveAs: "proposal",
                }),
                wait(accessed),
                editsFiles({ "src/goal-document.ts": "export const retries = 3;\n" }),
                commits("test: add inherited document change", ["src/goal-document.ts"]),
                wait(commit),
                submitsResult({
                  command_id: "goal-12-a",
                  summary: "Document bounded retries.",
                  include: [bagRef("proposal.result_ref")],
                }),
                responds("A Result ready."),
              )
              .onEach(/^Session ending\./, memoryReviewReply())
              .onEach(/^\[document /, responds("Attachment recorded."))
              .build(),
            a,
          );
          await fixture.program(
            "coordinator",
            script()
              .turn(submitsPlan("# B Plan\nRead inherited contracts."), responds("B Plan ready."))
              .on(
                PLAN_APPROVED,
                readsDocument(first.original.resultRef, "first"),
                readsDocument(second.original.resultRef, "second"),
                wait(started),
                responds("Both inherited documents read."),
              )
              .on(
                "goal-12-read-tip",
                readsDocument(first.bare, "tip"),
                readsDocument(first.original.resultRef, "exact"),
                wait(childRead),
                responds("Private tip read."),
              )
              .on(
                "goal-12-revoked",
                readsDocument(first.bare, "first"),
                readsDocument(second.bare, "second"),
                callsTool(
                  "update_document",
                  {
                    ref: first.original.resultRef,
                    body: CHILD_DOCUMENT,
                    rationale: "Try revoked edit grant.",
                  },
                  { expectError: "read-only" },
                ),
                callsTool(
                  "update_document",
                  {
                    ref: second.original.resultRef,
                    body: CHILD_DOCUMENT,
                    rationale: "Try revoked edit grant.",
                  },
                  { expectError: "read-only" },
                ),
                wait(revoked),
                responds("Read access does not restore edit permission."),
              )
              .onEach(/^\[document /, responds("Attachment change recorded."))
              .onEach(/^Session ending\./, memoryReviewReply())
              .build(),
            b,
          );
          let proposalRef = "";
          await test.step("GOAL-12-Inherited-Access", async () => {
            await fixture.release(created);
            await configureGoal(fixture, { holdChildStarts: false });
            await fixture.waitForGate(accessed);
            await fixture.waitForGate(started);
            const abag = await goalDocumentBag<Bag>(af),
              bbag = await goalDocumentBag<Bag>(bf);
            for (const bag of [abag, bbag]) {
              await expectReadBody(bag.first, ORIGINAL_DOCUMENT);
              await expectReadBody(bag.second, ORIGINAL_DOCUMENT);
            }
            expect(
              (await client.task.documentsSlice.query({ projectId, taskId: b.id })).attachments,
            ).toEqual(
              expect.arrayContaining(
                docs.map(({ documentId }) =>
                  expect.objectContaining({ documentId, inherited: true, effectiveAccess: "edit" }),
                ),
              ),
            );
            proposalRef = abag.proposal.result_ref;
            expect(proposalRef).toMatch(/\/proposal\/\d+$/);
            const attachments = (
              await client.task.documentsSlice.query({ projectId, taskId: a.id })
            ).attachments;
            expect(attachments).toContainEqual(
              expect.objectContaining({
                documentId: first.documentId,
                inherited: false,
                agentAccess: "read",
                effectiveAccess: "edit",
              }),
            );
            expect(attachments).toContainEqual(
              expect.objectContaining({
                documentId: second.documentId,
                inherited: true,
                effectiveAccess: "edit",
              }),
            );
            await fixture.release(accessed);
            await fixture.release(started);
          });
          await test.step("GOAL-12-Child-Stages", async () => {
            const frozen = await releaseObservedCommit(af, commit);
            await behavioralState(af).waitForAttempts(1);
            await fixture.waitForGate(review);
            await writeFile(mergeFile, `${goalMergeCommand(frozen.sha)}\n`);
            await fixture.release(review);
            await releaseObservedCommit(fixture, merged);
            await fixture.waitForGate(accepted);
            await waitForAcceptedResult(fixture, a);
            await expectGoalDocumentTip(fixture, first.bare, proposalRef);
            await expectGoalDocumentTip(bf, first.bare, proposalRef);
            await expectLibraryUnchanged(fixture, docs);
            await expect(page.getByTestId(`sidebar-document-${first.bare}`)).toBeVisible();
            await fixture.release(accepted);
          });
          await test.step("GOAL-12-Private-And-Exact-Reads", async () => {
            await sendBehavioralChat(fixture, "goal-12-read-tip");
            await fixture.waitForGate(rootRead);
            await sendBehavioralChat(bf, "goal-12-read-tip");
            await fixture.waitForGate(childRead);
            for (const f of [fixture, bf]) {
              const bag = await goalDocumentBag<Bag>(f);
              expect(bag.tip.ref).toBe(proposalRef);
              await expectReadBody(bag.tip, CHILD_DOCUMENT);
              expect(bag.exact.ref).toBe(first.original.resultRef);
              await expectReadBody(bag.exact, ORIGINAL_DOCUMENT);
            }
            await fixture.release(rootRead);
            await fixture.release(childRead);
          });
          await test.step("GOAL-12-Revoked-Inheritance", async () => {
            for (const { documentId } of docs)
              await client.document.detach.mutate({
                projectId,
                documentId,
                taskId: fixture.task.id,
              });
            expect(
              (await client.task.documentsSlice.query({ projectId, taskId: b.id })).attachments,
            ).toEqual([]);
            expect(
              (await client.task.documentsSlice.query({ projectId, taskId: a.id })).attachments,
            ).toEqual([
              expect.objectContaining({
                documentId: first.documentId,
                inherited: false,
                agentAccess: "read",
                effectiveAccess: "read",
              }),
            ]);
            await sendBehavioralChat(bf, "goal-12-revoked");
            await fixture.waitForGate(revoked);
            const bag = await goalDocumentBag<Bag>(bf);
            await expectReadBody(bag.first, CHILD_DOCUMENT);
            await expectReadBody(bag.second, ORIGINAL_DOCUMENT);
            await fixture.release(revoked);
          });
          await test.step("GOAL-12-Cancel-Discards", async () => {
            await client.task.updateStatus.mutate({
              projectId,
              id: fixture.task.id,
              ...(await renderedAbandonActionCredentials(client, projectId, fixture.task.id)),
            });
            await state.waitForPhase("closed");
            await settleTaskEffects(fixture, ["goal_cascade"]);
            await expect
              .poll(async () =>
                (await client.task.documentsSlice.query(state.owner)).documentSidebar.some(
                  (row) =>
                    row.target.kind === "proposal_diff" && row.target.proposalRef === proposalRef,
                ),
              )
              .toBe(false);
            await expectLibraryUnchanged(fixture, docs);
            for (const { documentId } of docs) {
              const revisions = await client.document.revisions.query({ projectId, documentId });
              expect(revisions).toHaveLength(1);
            }
          });
          await assertScriptedTurns(fixture, ["coordinator"]);
          await assertScriptedTurns(fixture, ["coordinator"], a);
          await assertScriptedTurns(fixture, ["coordinator"], b);
        } finally {
          await client.e2e.setRuntimeMaxAgents.mutate({
            projectId,
            runtimeId: fixture.runtimeId,
            maxAgents: null,
          });
          await page.goto("about:blank");
        }
      },
    );
  });
});
