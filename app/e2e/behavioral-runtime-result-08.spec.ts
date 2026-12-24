// Covers RES-08 and RES-09.
import { stat } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  callsTool,
  commits,
  editsFiles,
  readAgentTurns,
  responds,
  script,
  submitsPlan,
  submitsResult,
  updatesMemories,
} from "./helpers/agent-script";
import {
  expectRemovedPaths,
  sendBehavioralChat,
  settleAgentDataRemovals,
  settleTaskEffects,
  waitForMemoryReviewCompletion,
} from "./helpers/behavioral-dormancy";
import {
  caseMemory,
  memoryChanges,
  memoryClient,
  SHARED_MEMORY,
  STAGED_MEMORY,
  withCaseMemory,
} from "./helpers/behavioral-memory";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { required } from "./helpers/behavioral-result-cases";
import {
  assertScriptedTurns,
  observeAgentCommit,
  waitForAcceptedResult,
} from "./helpers/behavioral-result-evidence";
import { acceptAndMergeResult } from "./helpers/behavioral-review";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { renderedAbandonActionCredentials } from "./helpers/task-action";

const CREATED = "Preserve bounded retry deadlines across process restarts.";

test("RES-08 Cancelling discards staged memory", async ({ page }, info) => {
  test.setTimeout(180_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = withCaseMemory(behavioralScenario(unique, provider));
        const task = required(scenario.tasks[0], "Task");
        task.requirePlanApproval = false;
        task.validationEffort = "off";
        return scenario;
      },
    },
    async (fixture) => {
      const memory = await caseMemory(fixture);
      const state = behavioralState(fixture);
      const staged = fixture.gate("res-08-staged");
      const create = {
        kind: "runtime-note",
        description: "Reusable restart deadlines",
        content: CREATED,
      };
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# Retry deadlines\n\nDocument reusable restart behavior."))
            .on(
              PLAN_APPROVED,
              callsTool("save_memory", create, {
                expectError: "First memory write paused for reflection",
              }),
              callsTool("save_memory", create),
              updatesMemories({
                ref: `memory://${String(memory.seq)}`,
                content: STAGED_MEMORY,
                rationale: "Retain reusable retry guidance",
              }),
              awaitsRelease(staged, { busy: true, timeoutMs: 120_000 }),
              responds("Reusable guidance staged."),
            ),
        ).build(),
      );
      await fixture.boot();
      await fixture.go();
      await fixture.waitForGate(staged);
      const agentClient = await memoryClient(fixture);
      const before = (await memoryChanges(fixture)).changes.filter(
        (entry) => entry.source === "stage",
      );
      expect(before.map((head) => head.op).sort()).toEqual(["create", "update"]);
      expect(before.every((head) => head.status === "pending")).toBe(true);
      expect(
        await fixture.seeded.client.memory.get.query({
          projectId: fixture.seeded.projectId,
          id: memory.id,
        }),
      ).toMatchObject({ content: SHARED_MEMORY });
      const listed = await fixture.seeded.client.memory.list.query({
        projectId: fixture.seeded.projectId,
        query: "restart deadlines",
      });
      const createdHead = required(
        before.find((head) => head.op === "create"),
        "Created head",
      );
      expect(listed.items.map((row) => row.seq)).not.toContain(createdHead.seq);
      await test.step("RES-08-Discarded", async () => {
        await fixture.seeded.client.task.updateStatus.mutate({
          projectId: fixture.seeded.projectId,
          id: fixture.task.id,
          ...(await renderedAbandonActionCredentials(
            fixture.seeded.client,
            fixture.seeded.projectId,
            fixture.task.id,
          )),
        });
        await state.waitForPhase("closed");
        await expect
          .poll(
            async () =>
              (await memoryChanges(fixture)).changes
                .filter((entry) => entry.source === "stage")
                .map((head) => head.status),
            {
              timeout: 40_000,
            },
          )
          .toEqual(["discarded", "discarded"]);
        expect(
          (await memoryChanges(fixture)).changes
            .filter((entry) => entry.source === "stage")
            .map((head) => head.content)
            .sort(),
        ).toEqual(before.map((head) => head.content).sort());
        await expect(
          page.locator('[data-testid^="sidebar-memory-"][data-memory-status="discarded"]'),
        ).toHaveCount(2);
        await page
          .locator('[data-testid^="sidebar-memory-"][data-memory-status="discarded"]')
          .first()
          .click();
        await expect(
          page.getByTestId("memory-change-drawer").getByTestId("memory-change-diff"),
        ).toBeVisible();
        await expect(
          page.getByTestId(`sidebar-memory-${String(createdHead.seq)}`).locator(".line-through"),
        ).toBeVisible();
        expect(
          await fixture.seeded.client.memory.get.query({
            projectId: fixture.seeded.projectId,
            id: memory.id,
          }),
        ).toMatchObject({ content: SHARED_MEMORY });
        expect(
          (
            await fixture.seeded.client.memory.list.query({ projectId: fixture.seeded.projectId })
          ).items.map((row) => row.seq),
        ).not.toContain(createdHead.seq);
        await expect(
          agentClient.callToolText("update_memory", {
            id: memory.seq,
            content: "A late proposal must not publish.",
            rationale: "Attempt a late update",
          }),
        ).rejects.toThrow(/cancelled|archived|no longer|execution|stale/i);
        await assertScriptedTurns(fixture, ["coordinator"]);
      });
    },
  );
});

test("RES-09 Archive closes a reopened task on its accepted Result", async ({ page }, info) => {
  test.setTimeout(300_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        const task = required(scenario.tasks[0], "Task");
        task.requirePlanApproval = false;
        task.validationEffort = "off";
        return scenario;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const firstCommit = fixture.gate("res-09-first-commit");
      const reopenMarker = "RES-09-follow-up-user-message";
      const { client, projectId } = fixture.seeded;
      const owner = state.owner;
      const coordinator = async () =>
        required(
          (await state.agents()).agents.find((row) => row.wireName === "coordinator"),
          "Coordinator",
        );
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# Reopen and close\n\nCommit the change and submit a Result."))
            .on(
              PLAN_APPROVED,
              editsFiles({ "src/res09.ts": "export const revision = 1;\n" }),
              commits("test: RES-09 result", ["src/res09.ts"]),
              awaitsRelease(firstCommit, { timeoutMs: 120_000 }),
              submitsResult({
                command_id: "res-09-first-result",
                summary: "Initial change ready.",
              }),
            )
            .on(
              new RegExp(reopenMarker),
              responds("Noted; the accepted change already covers it."),
            ),
        ).build(),
      );
      await fixture.boot();
      await fixture.go();
      await fixture.waitForGate(firstCommit);
      await observeAgentCommit(fixture);
      await fixture.release(firstCommit);
      await state.waitForAttempts(1);
      await waitForMemoryReviewCompletion(fixture);
      await settleTaskEffects(fixture, ["result_publish"]);
      const initial = await coordinator();
      await acceptAndMergeResult(page);
      const accepted = required(await waitForAcceptedResult(fixture), "Accepted Result");
      const acceptedAttemptId = required(accepted.attempts.at(-1), "Accepted attempt").id;
      await settleAgentDataRemovals(fixture);
      await expectRemovedPaths([initial.worktreePath]);
      await expect
        .poll(async () => (await state.agents()).agents.every((agent) => agent.pid === null))
        .toBe(true);
      const archive = page.getByRole("button", { name: "Archive", exact: true });

      await test.step("RES-09-Reopen", async () => {
        await sendBehavioralChat(fixture, reopenMarker);
        await state.waitForPhase("execute");
        expect((await state.task())?.task).toMatchObject({ cycle: 2, followup: true });
        await expect
          .poll(
            async () =>
              (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).some(
                (turn) => turn.input.includes(reopenMarker) && turn.error === null,
              ),
            { timeout: 40_000 },
          )
          .toBe(true);
        const reopened = await coordinator();
        expect(reopened.sessionId).toBe(initial.sessionId);
        expect((await stat(reopened.worktreePath)).isDirectory()).toBe(true);
        expect((await state.results()).currentResult).toBeNull();
      });

      await test.step("RES-09-Archive-Choices", async () => {
        await expect(archive).toBeEnabled({ timeout: 20_000 });
        await archive.click();
        const dialog = page.getByRole("alertdialog");
        await expect(dialog.getByTestId("sidebar-archive-close")).toBeEnabled();
        await expect(dialog.getByTestId("sidebar-archive-cancel")).toBeEnabled();
        await page.screenshot({ path: info.outputPath("res-09-archive-choices.png") });
        await dialog.getByRole("button", { name: "Nevermind", exact: true }).click();
        await expect(dialog).toHaveCount(0);
        expect((await state.task())?.taskState).toMatchObject({ phase: "execute", cycle: 2 });
      });

      await test.step("RES-09-Close", async () => {
        const followup = await coordinator();
        const mergesBefore = await client.e2e.dispatchTaskEffects.mutate({
          ...owner,
          kinds: ["result_member_merge", "result_publish", "provider_merge_reconcile"],
          observe: true,
        });
        await archive.click();
        await page.getByRole("alertdialog").getByTestId("sidebar-archive-close").click();
        await state.waitForPhase("closed");
        expect((await state.task())?.taskState).toMatchObject({
          phase: "closed",
          outcome: "success",
          closure: { outcome: "success", cause: "user" },
        });
        const winning = (await state.results()).winningAcceptedResult;
        expect(winning?.id).toBe(accepted.id);
        expect(winning?.attempts.at(-1)).toMatchObject({
          id: acceptedAttemptId,
          state: "accepted",
          summary: "Initial change ready.",
        });
        expect(
          await client.e2e.dispatchTaskEffects.mutate({
            ...owner,
            kinds: ["result_member_merge", "result_publish", "provider_merge_reconcile"],
            observe: true,
          }),
        ).toEqual(mergesBefore);
        await settleAgentDataRemovals(fixture);
        await expectRemovedPaths([followup.worktreePath]);
        await expect
          .poll(async () => (await state.agents()).agents.every((agent) => agent.pid === null))
          .toBe(true);
        expect(
          (
            await client.task.actions.query({ projectId, taskId: fixture.task.id })
          )?.availableActions.map((action) => action.kind),
        ).not.toContain("close_conversation");
        await assertScriptedTurns(fixture, ["coordinator"]);
      });
    },
  );
});
