import {
  withCaseMemory,
  caseMemory,
  memoryChanges,
  SHARED_MEMORY,
  STAGED_MEMORY,
} from "./helpers/behavioral-memory";
// Covers RES-04.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  commits,
  countPromptOccurrences,
  readAgentAudit,
  readAgentPrompts,
  reportsFindings,
  responds,
  script,
  submitsPlan,
  submitsResult,
  updatesMemories,
  editsFiles,
  waitForAgentAudit,
  type AgentAuditRecord,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import {
  CANCELLATION_NOTICE,
  cleanValidationPass,
  idleReplies,
  PLAN_APPROVED,
  SETTLEMENT,
  WORK_IN_PROGRESS_NUDGE,
} from "./helpers/behavioral-programs";
import { acceptResult, actOnFinding, openResultReview } from "./helpers/behavioral-review";
import {
  assertScriptedTurns,
  observeAgentCommit,
  waitForAcceptedResult,
} from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

test("RES-04 Inputs move under review", async ({ page }, testInfo) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = withCaseMemory(behavioralScenario(unique, provider));
        const task = scenario.tasks[0];
        if (!task) throw new Error("Default task missing");
        task.requirePlanApproval = false;
        task.validationEffort = "light";
        scenario.documentKinds = [{ name: "evidence", description: "Result spec evidence" }];
        return scenario;
      },
    },
    async (fixture) => {
      const memory = await caseMemory(fixture);
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const document = await fixture.seeded.client.document.create.mutate({
        projectId: fixture.seeded.projectId,
        placement: "task",
        taskId: fixture.task.id,
        title: "Result input spec",
        kind: "evidence",
        body: "# Spec v1\n\nReview this exact revision.",
        rationale: "Create the task's Result input.",
      });
      const original = await fixture.seeded.client.document.get.query({
        projectId: fixture.seeded.projectId,
        documentId: document.id,
      });
      const newRef = original.resultRef.replace(/-1$/, "-2");
      const rejectReason = "This finding is outside the delivery scope.";
      // The coordinator moved its own branch, so no invalidation notice is sent;
      // the unsubmitted-Result reminder asks for the resubmission once it idles.
      const repoReminder =
        /^Your last Result attempt was invalidated after you submitted it, and you have gone idle without resubmitting\./;
      const repoChangedNotice = /Your submitted Result is invalid because the repository changed/;
      const docInvalidated =
        /Your submitted Result is invalid because an included document has a newer revision/;
      const initialCommit = fixture.gate("res-04-initial-commit");
      const reviewerRepo = fixture.gate("res-04-repo-reviewer");
      const followup = fixture.gate("res-04-followup");
      const busyCommit = fixture.gate("res-04-busy-after-commit");
      const reviewerDoc = fixture.gate("res-04-doc-reviewer");
      const busyDoc = fixture.gate("res-04-busy-after-document-submit");
      const finalReview = fixture.gate("res-04-final-review");
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              submitsPlan(
                "# Frozen inputs\n\nDeliver the repository and the spec, then review their exact frozen inputs.",
              ),
            )
            .on(
              PLAN_APPROVED,
              editsFiles({ "src/result-input.ts": "export const revision = 1;\n" }),
              commits("test: add Result input", ["src/result-input.ts"]),
              awaitsRelease(initialCommit, { timeoutMs: 120_000 }),
              submitsResult({ command_id: "res-04-attempt-1", summary: "Repository Result 1." }),
            )
            .on(
              rejectReason,
              responds("The scope rejection is recorded."),
              awaitsRelease(followup, { busy: true, timeoutMs: 120_000 }),
              editsFiles({ "src/result-input.ts": "export const revision = 2;\n" }),
              commits("test: advance Result input", ["src/result-input.ts"]),
              awaitsRelease(busyCommit, { busy: true, timeoutMs: 120_000 }),
              responds("The follow-up commit is ready."),
            )
            .on(
              repoReminder,
              submitsResult({
                command_id: "res-04-attempt-2",
                summary: "Repository and spec Result 2.",
                include: [original.resultRef],
              }),
              awaitsRelease(busyDoc, { busy: true, timeoutMs: 120_000 }),
              responds("The first spec revision was frozen."),
            )
            .on(
              docInvalidated,
              submitsResult({
                command_id: "res-04-attempt-3",
                summary: "Current repository and spec Result 3.",
                include: [newRef],
              }),
              updatesMemories({
                ref: `memory://${String(memory.seq)}`,
                content: STAGED_MEMORY,
                rationale: "Record reusable review guidance",
              }),
            )
            .onEach(
              CANCELLATION_NOTICE,
              responds("The stale Result round cancellation is recorded."),
            )
            .onEach(SETTLEMENT, responds("The current validation is clean.")),
        ).build(),
      );
      await fixture.program(
        "reviewer",
        idleReplies(script().turn(...cleanValidationPass("The Plan is clean."))).build(),
      );
      // Every fresh Result round runs on its own validator instance.
      await fixture.program(
        "reviewer_2",
        idleReplies(
          script()
            .turn(
              reportsFindings([
                {
                  severity: "MAJOR",
                  title: "Scope exceeds delivery",
                  detail: "The owner should reject this requested expansion.",
                },
              ]),
              awaitsRelease(reviewerRepo, { busy: true, timeoutMs: 120_000 }),
            )
            .on(rejectReason, responds("The user rejected this finding. No repair is needed.")),
        ).build(),
      );
      await fixture.program(
        "reviewer_3",
        idleReplies(
          script().turn(
            reportsFindings([
              {
                severity: "MINOR",
                title: "Spec revision is under review",
                detail: "Hold this pass until the input advances.",
              },
            ]),
            awaitsRelease(reviewerDoc, { busy: true, timeoutMs: 120_000 }),
          ),
        ).build(),
      );
      await fixture.program(
        "reviewer_4",
        idleReplies(
          script()
            .turn(
              awaitsRelease(finalReview, { busy: true, timeoutMs: 120_000 }),
              ...cleanValidationPass("The new spec and repository inputs are clean."),
            )
            .on(/Re-verify memory/, ...cleanValidationPass("The memory change is clean.")),
        ).build(),
      );
      let repoPrompt: AgentAuditRecord;
      let docPrompt: AgentAuditRecord;
      let busyTurnPrompt: AgentAuditRecord;
      let repoValidationId: string;
      let docValidationId: string;
      let repoTodoSeq: number;
      let docTodoSeq: number;
      let finalPass: { id: string; attemptId: string | null };
      try {
        await fixture.boot();
        await fixture.go();
        await fixture.waitForGate(initialCommit);
        await observeAgentCommit(fixture);
        await fixture.release(initialCommit);
        await state.waitForAttempts(1);
        repoPrompt = await observer.waitForPrompt("reviewer_2", /Run a review pass for Result/);
        await test.step("RES-04-Review-Before-Round", async () => {
          // Solo workflow: attempt 1's round opens only after the coordinator's review dream.
          expect(
            countPromptOccurrences(
              await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator")),
              "Session ending. Review memories relevant to this task:",
            ),
          ).toBe(1);
        });
        await fixture.waitForGate(reviewerRepo);
        const firstPass = await state.waitForValidation({ kind: "result", status: "running" });
        repoValidationId = firstPass.id;
        const repoTodo = (await fixture.seeded.client.task.todoSlice.query(state.owner)).todos.find(
          (row) => row.targetAgentId === firstPass.validatorAgentId && !row.completed,
        );
        if (!repoTodo) throw new Error("First validator assignment missing");
        repoTodoSeq = repoTodo.seq;
        await test.step("RES-04-Reject-Finding", async () => {
          const finding = firstPass.findings[0];
          if (!finding) throw new Error("First finding missing");
          await openResultReview(page);
          const request = page.waitForRequest(
            (request) =>
              request.method() === "POST" && request.url().includes("task.actOnValidationFinding"),
          );
          await actOnFinding(page, "Scope exceeds delivery", "reject", rejectReason);
          const commandId = /"commandId":"([^"]+)"/.exec(
            JSON.stringify((await request).postDataJSON()),
          )?.[1];
          if (!commandId) throw new Error("Finding rejection command identity missing");
          await fixture.release(reviewerRepo);
          busyTurnPrompt = await observer.waitForPrompt("coordinator", /The user rejected finding/);
          const reviewerNotice = await observer.waitForPrompt(
            "reviewer_2",
            /The user rejected finding/,
            repoPrompt.sequence,
          );
          for (const notice of [busyTurnPrompt, reviewerNotice]) {
            expect(notice.promptText).toContain(
              `The user rejected finding ${finding.ref}: ${rejectReason}`,
            );
            expect(notice.promptText).toContain(
              "The finding is closed: do not repair it and do not record a finding_decision for it.",
            );
          }
          await fixture.waitForGate(followup);
          const replayInput = {
            ...state.owner,
            findingRef: finding.ref,
            action: "reject" as const,
            text: rejectReason,
            commandId,
          };
          // The reviewer still holds its open validation todo, so the control plane
          // nudges it on every Idle. Those nudges run on their own clock; the replay
          // must add nothing else to either audit.
          const auditWithoutNudges = async (handle: string) =>
            (await readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle))).filter(
              (record) => !WORK_IN_PROGRESS_NUDGE.test(record.promptText ?? ""),
            );
          const before = await Promise.all([
            auditWithoutNudges("coordinator"),
            auditWithoutNudges("reviewer_2"),
          ]);
          await expect(
            fixture.seeded.client.task.actOnValidationFinding.mutate(replayInput),
          ).resolves.toMatchObject({ ok: true, replayed: true });
          expect(await auditWithoutNudges("coordinator")).toEqual(before[0]);
          expect(await auditWithoutNudges("reviewer_2")).toEqual(before[1]);
          await expect
            .poll(
              async () =>
                (await state.validations()).validations.find((row) => row.id === repoValidationId)
                  ?.findings[0],
            )
            .toMatchObject({ decision: "reject", status: "closed" });
          await page.keyboard.press("Escape");
        });
        await test.step("RES-04-Repo-Commit", async () => {
          await fixture.release(followup);
          await fixture.waitForGate(busyCommit);
          await observeAgentCommit(fixture);
          await expect
            .poll(async () => (await state.results()).currentResult?.attempts[0]?.state, {
              timeout: 40_000,
            })
            .toBe("invalidated");
        });
        await test.step("RES-04-Repo-Round-Cancelled", async () => {
          await expect
            .poll(async () =>
              (await state.validations()).validations.find((row) => row.id === repoValidationId),
            )
            .toMatchObject({ status: "cancelled", roundStatus: "cancelled" });
          await expect
            .poll(async () =>
              (await fixture.seeded.client.task.todoSlice.query(state.owner)).todos.find(
                (row) => row.seq === repoTodoSeq,
              ),
            )
            .toMatchObject({ completed: true });
          await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["runtime_stop", "db_repair"],
          });
          await waitForAgentAudit(
            fixture.fakeAgentDir,
            fixture.branch("reviewer_2"),
            {
              pid: repoPrompt.pid,
              afterSequence: repoPrompt.sequence,
              method: "PROCESS",
              path: "/process/exit",
            },
            { timeoutMs: 40_000 },
          );
        });
        await test.step("RES-04-Reminder-When-Idle", async () => {
          expect(await observer.prompts("coordinator", repoReminder)).toHaveLength(0);
          await fixture.release(busyCommit);
          const notice = await observer.waitForPrompt("coordinator", repoReminder);
          expect(
            (await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"))).filter(
              (row) =>
                row.sequence > busyTurnPrompt.sequence &&
                row.sequence < notice.sequence &&
                /^\/session\/[^/]+\/abort$/.test(row.path),
            ),
          ).toEqual([]);
          expect(await observer.prompts("coordinator", repoReminder)).toHaveLength(1);
          expect(await observer.prompts("coordinator", repoChangedNotice)).toHaveLength(0);
        });
        await test.step("RES-04-Resubmit-Admitted", async () => {
          const result = await state.waitForAttempts(2);
          const attempt = result?.attempts.at(-1);
          expect(attempt?.items).toContainEqual(
            expect.objectContaining({
              type: "document_revision",
              displayMetadata: expect.objectContaining({ document: original.resultRef }),
            }),
          );
          docPrompt = await observer.waitForPrompt("reviewer_3", /Run a review pass for Result/);
          await fixture.waitForGate(reviewerDoc);
          const pass = await state.waitForValidation({
            kind: "result",
            status: "running",
            attemptId: attempt?.id,
          });
          docValidationId = pass.id;
          const todo = (await fixture.seeded.client.task.todoSlice.query(state.owner)).todos.find(
            (row) => row.targetAgentId === pass.validatorAgentId && !row.completed,
          );
          if (!todo) throw new Error("Document validator assignment missing");
          docTodoSeq = todo.seq;
          expect(
            (await state.validations()).validations.filter((row) => row.roundStatus === "running"),
          ).toHaveLength(1);
          await fixture.waitForGate(busyDoc);
        });
        await test.step("RES-04-Doc-Advance", async () => {
          await fixture.seeded.client.document.update.mutate({
            projectId: fixture.seeded.projectId,
            documentId: document.id,
            version: original.version,
            title: original.title,
            kind: original.kind,
            body: "# Spec v2\n\nReview the replacement exact revision.",
            rationale: "Advance the included input during validation.",
          });
          await expect
            .poll(async () => (await state.results()).currentResult?.attempts.at(-1)?.state, {
              timeout: 40_000,
            })
            .toBe("invalidated");
          await fixture.release(busyDoc);
          await observer.waitForPrompt("coordinator", docInvalidated);
          expect(await observer.prompts("coordinator", docInvalidated)).toHaveLength(1);
        });
        await test.step("RES-04-Doc-Round-Cancelled", async () => {
          await expect
            .poll(async () =>
              (await state.validations()).validations.find((row) => row.id === docValidationId),
            )
            .toMatchObject({
              status: "cancelled",
              roundStatus: "cancelled",
              findings: [expect.objectContaining({ status: "closed" })],
            });
          await expect
            .poll(async () =>
              (await fixture.seeded.client.task.todoSlice.query(state.owner)).todos.find(
                (row) => row.seq === docTodoSeq,
              ),
            )
            .toMatchObject({ completed: true });
          await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["runtime_stop", "db_repair"],
          });
          await waitForAgentAudit(
            fixture.fakeAgentDir,
            fixture.branch("reviewer_3"),
            {
              pid: docPrompt.pid,
              afterSequence: docPrompt.sequence,
              method: "PROCESS",
              path: "/process/exit",
            },
            { timeoutMs: 40_000 },
          );
          await fixture.release(reviewerDoc);
        });
        await test.step("RES-04-Memory-No-Invalidation", async () => {
          await state.waitForAttempts(3);
          await fixture.waitForGate(finalReview);
          await expect
            .poll(
              async () =>
                (await memoryChanges(fixture)).changes.find((head) => head.seq === memory.seq)
                  ?.status,
            )
            .toBe("pending");
          const attempt = (await state.results()).currentResult?.attempts.at(-1);
          expect(attempt?.state).toBe("submitted");
          expect(attempt?.items.map((item) => item.type)).not.toContain("memory");
          expect(
            (await state.validations()).validations.find((pass) => pass.attemptId === attempt?.id)
              ?.roundStatus,
          ).toBe("running");
          expect(
            await fixture.seeded.client.memory.get.query({
              projectId: fixture.seeded.projectId,
              id: memory.id,
            }),
          ).toMatchObject({ content: SHARED_MEMORY });
        });
        await test.step("RES-04-Doc-Resubmit", async () => {
          const result = await state.waitForAttempts(3);
          const attempt = result?.attempts.at(-1);
          expect(attempt?.items).toContainEqual(
            expect.objectContaining({
              type: "document_revision",
              displayMetadata: expect.objectContaining({ document: newRef }),
            }),
          );
          await fixture.release(finalReview);
          finalPass = await state.waitForValidation({
            kind: "result",
            status: "completed",
            roundStatus: "settled",
            attemptId: attempt?.id,
          });
          await page.reload();
          await openResultReview(page);
          await expect(page.getByTestId("result-attempt-switcher")).toHaveText(/Attempt 3 of 3/);
          await expect(page.getByTestId("result-panel")).toContainText(
            "Current repository and spec Result 3.",
          );
        });
        await test.step("RES-04-Memory-Reverify", async () => {
          // Solo workflow: memory changed after the reviewed pass opened, so the reviewer
          // re-verifies it once that round settles.
          await observer.waitForPrompt(
            "reviewer_4",
            /Re-verify memory[\s\S]*Review memory changes since the last review:[\s\S]*Record reusable review guidance/,
          );
          await state.waitForValidation({
            kind: "result",
            status: "completed",
            roundStatus: "settled",
            attemptId: finalPass.attemptId ?? undefined,
            afterId: finalPass.id,
          });
        });
        await test.step("RES-04-Accept", async () => {
          await acceptResult(page);
          await waitForAcceptedResult(fixture);
        });
        // reviewer_3's only pass is cancelled mid-turn; docPrompt is its evidence.
        await assertScriptedTurns(fixture, ["coordinator", "reviewer", "reviewer_2", "reviewer_4"]);
      } finally {
        observer.dispose();
      }
    },
  );
});
