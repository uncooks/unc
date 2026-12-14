// Covers PUB-04.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  commits,
  editsFiles,
  responds,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { required } from "./helpers/behavioral-result-cases";
import { openResultReview } from "./helpers/behavioral-review";
import {
  assertScriptedTurns,
  observeAgentCommit,
  waitForAcceptedResult,
} from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

test("PUB-04: A UI merge loses its response", async ({ page }, testInfo) => {
  test.setTimeout(600_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        const task = scenario.tasks[0];
        if (!task) throw new Error("Default task missing");
        task.requirePlanApproval = false;
        task.validationEffort = "off";
        return scenario;
      },
    },
    async (fixture) => {
      const provider = fixture.provider;
      if (!provider) throw new Error("GitLab provider missing");
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const commitGate = fixture.gate("pub-04-commit");
      const { client } = fixture.seeded;
      const mergeCalls = () =>
        provider.requests.filter(
          (request) => request.method === "PUT" && request.path.endsWith("/merge_requests/1/merge"),
        );
      const observeMergeEffects = () =>
        client.e2e.dispatchTaskEffects.mutate({
          ...state.owner,
          kinds: ["result_member_merge"],
          observe: true,
        });
      const expectUnaccepted = async () => {
        const results = await state.results();
        expect(results.currentResult?.attempts.at(-1)?.state).toBe("submitted");
        expect(results.winningAcceptedResult).toBeNull();
        expect(await state.phase()).not.toBe("closed");
        await expect(page.getByTestId("sidebar-result-findings")).not.toHaveAccessibleName(
          /^Accepted/,
        );
        await openResultReview(page);
        await expect(page.getByRole("dialog", { name: "Result" })).not.toContainText("Accepted");
        // The merge is pending: the decisions hold their place, inert, and the
        // Accept and merge button that started it carries its progress.
        const panel = page.getByTestId("result-panel");
        await expect(panel.getByTestId("result-decisions")).toBeVisible();
        const merge = panel.getByTestId("result-accept-and-merge-primary");
        await expect(merge).toBeDisabled();
        await expect(panel.getByTestId("result-request-changes-toggle")).toBeDisabled();
        await expect(panel.getByTestId("result-accept-and-merge-chevron")).toBeDisabled();
        await expect(merge.getByRole("status", { name: "Loading" })).toHaveCount(1);
        await expect(page.getByTestId("transcript-user-act-result-accepted")).toHaveCount(0);
        await expect(page.getByTestId("transcript-user-act-result-merged")).toHaveCount(0);
        await page.keyboard.press("Escape");
      };
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              submitsPlan(
                "# Merge the published Result\n\nImplement the refill guard and submit it for review.",
              ),
            )
            .on(
              PLAN_APPROVED,
              editsFiles({ "src/refill-guard.ts": "export const refillGuardMs = 500;\n" }),
              commits("test: implement refill guard", ["src/refill-guard.ts"]),
              awaitsRelease(commitGate, { timeoutMs: 120_000 }),
              submitsResult({
                command_id: "pub-04-result",
                summary: "Refill guard is ready for review.",
              }),
              responds("Waiting for the owner's merge decision."),
            ),
        ).build(),
      );
      try {
        await fixture.boot();
        await fixture.go();
        await observer.waitForPrompt("coordinator", PLAN_APPROVED);
        await fixture.waitForGate(commitGate);
        const committed = await observeAgentCommit(fixture);
        await fixture.release(commitGate);
        await state.waitForAttempts(1);
        await expect
          .poll(async () => (await state.results()).currentResult?.attempts[0]?.publication, {
            timeout: 120_000,
          })
          .toMatchObject({
            state: "designated",
            designation: {
              provider: "gitlab",
              headBranch: fixture.branch("coordinator"),
              submittedHeadSha: committed.sha,
              pullRequestUrl: `${provider.repoUrl}/-/merge_requests/1`,
            },
          });
        const publicationEffects = await client.e2e.dispatchTaskEffects.mutate({
          ...state.owner,
          kinds: ["result_publish"],
          timeoutMs: 60_000,
        });
        expect(publicationEffects).toHaveLength(1);
        expect(publicationEffects[0]).toMatchObject({ kind: "result_publish", state: "succeeded" });
        const result = (await state.results()).currentResult;
        const attempt = result?.attempts[0];
        if (!result || !attempt) throw new Error("Published Result missing");
        expect(provider.branchHead(fixture.branch("coordinator"))).toBe(committed.sha);
        const mainBefore = provider.branchHead("main");
        const merging = page.getByTestId("transcript-user-act-result-merging");
        let commandId: string;

        await test.step("PUB-04-Merge-Pending", async () => {
          await client.e2e.setResultMergeHold.mutate({ ...state.owner, hold: true });
          await openResultReview(page);
          await page
            .getByTestId("result-panel")
            .getByTestId("result-accept-and-merge-primary")
            .click();
          await expect
            .poll(async () => (await state.results()).currentResult?.mergePending, {
              timeout: 120_000,
            })
            .toBe(true);
          expect((await state.results()).currentResult?.mergeIssue).toBeNull();
          // A merge in flight has no transcript row: the decisions carry it.
          await expect(merging).toHaveCount(0);
          const effects = await observeMergeEffects();
          expect(effects).toHaveLength(1);
          expect(["pending", "leased"]).toContain(effects[0]?.state);
          expect(mergeCalls()).toHaveLength(0);
          expect(provider.branchHead("main")).toBe(mainBefore);
          await expectUnaccepted();
        });

        await test.step("PUB-04-Outcome-Unknown", async () => {
          provider.dropNextMergeResponse();
          await client.e2e.setResultMergeHold.mutate({ ...state.owner, hold: false });
          await expect
            .poll(async () => (await state.results()).currentResult?.mergeIssue, {
              timeout: 60_000,
            })
            .toMatchObject({ kind: "unresolved" });
          const current = (await state.results()).currentResult;
          expect(current?.mergePending).toBe(true);
          commandId = required(current?.mergeIssue?.commandId, "Merge command identity");
          // Only an unknown outcome brings the merging row back, to say so.
          await expect(merging).toHaveCount(1);
          await expect(merging).toHaveAttribute("data-command-id", commandId);
          await expect(merging).toHaveAttribute("data-result-id", result.id);
          await expect(merging).toHaveAttribute("data-attempt-id", attempt.id);
          await expect(merging).toContainText("outcome unknown");
          expect(provider.mergeRequestState(1)).toBe("merged");
          expect(provider.branchHead("main")).toBe(provider.mergeRequest(1).merge_commit_sha);
          expect(provider.branchHead("main")).not.toBe(mainBefore);
          expect(mergeCalls()).toHaveLength(1);
          expect(mergeCalls()[0]).toMatchObject({ status: 0, fault: "drop-merge-response" });
          // The status hold stays armed across background retries.
          await expect
            .poll(
              () =>
                provider.faultRequests.filter((request) => request.fault === "hidden-merged-status")
                  .length,
              { timeout: 60_000 },
            )
            .toBeGreaterThan(0);
          const effects = await observeMergeEffects();
          expect(effects).toHaveLength(1);
          expect(["pending", "leased"]).toContain(effects[0]?.state);
          await expectUnaccepted();
        });

        await test.step("PUB-04-Reconcile-Merged-Status", async () => {
          provider.revealMergedStatus();
          await client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["result_member_merge", "provider_merge_reconcile"],
            timeoutMs: 120_000,
          });
          const accepted = await waitForAcceptedResult(fixture);
          expect(accepted?.id).toBe(result.id);
          expect(accepted?.attempts.at(-1)?.id).toBe(attempt.id);
          expect((await state.task())?.taskState.outcome).toBe("success");
          expect(accepted?.mergePending).toBe(false);
          expect(accepted?.mergeIssue).toBeNull();
          const effects = await observeMergeEffects();
          expect(effects).toHaveLength(1);
          expect(effects[0]).toMatchObject({ kind: "result_member_merge", state: "succeeded" });
          expect(mergeCalls()).toHaveLength(1);
          expect(mergeCalls()[0]?.body).toEqual({ sha: committed.sha });
          await expect(merging).toHaveCount(0);
          const merged = page.getByTestId("transcript-user-act-result-merged");
          await expect(merged).toHaveCount(1);
          await expect(merged).toHaveAttribute("data-command-id", commandId);
        });
        await assertScriptedTurns(fixture, ["coordinator"]);
      } finally {
        provider.revealMergedStatus();
        await client.e2e.setResultMergeHold.mutate({ ...state.owner, hold: false });
        observer.dispose();
      }
    },
  );
});
