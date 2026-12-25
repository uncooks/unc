// Covers PUB-05.
import { stat } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { expectRemovedPaths, settleAgentDataRemovals } from "./helpers/behavioral-dormancy";
import {
  awaitsRelease,
  commits,
  editsFiles,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import {
  assertScriptedTurns,
  observeAgentCommit,
  waitForAcceptedResult,
} from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { createGitLabWebhooks } from "./helpers/gitlab-webhooks";
import { renderedAbandonActionCredentials } from "./helpers/task-action";

test("PUB-05", async ({ page }, testInfo) => {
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
      const baseURL = testInfo.project.use.baseURL;
      if (!provider || !baseURL) throw new Error("GitLab provider and baseURL are required");
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const hooks = createGitLabWebhooks({ provider, baseURL });
      const committed = fixture.gate("pub-05-commit-observed");
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# Refill limit\n\nAdd a refill limit and publish the Result."))
            .on(
              PLAN_APPROVED,
              editsFiles({ "src/refill-limit.ts": "export const refillLimit = 3;\n" }),
              commits("test: add refill limit", ["src/refill-limit.ts"]),
              awaitsRelease(committed, { timeoutMs: 120_000 }),
              submitsResult({
                command_id: "pub-05-result",
                summary: "Limit refill requests to three per serving.",
              }),
            ),
        ).build(),
      );
      // Concurrent commits can publish out of order and the older frame is then
      // skipped (the client refetches the gap), so completion is read from the
      // task entity and frames only prove that no later version changes its phase.
      // Gap frames and committed-write frames repeat unchanged fields, so a
      // later frame can carry the same phase without changing it.
      const phasesAfter = (version: number) =>
        observer.signals.flatMap((signal) =>
          signal?.type === "TaskEntityChanged" &&
          signal.taskId === fixture.task.id &&
          signal.toVersion > version &&
          signal.entity?.phase !== undefined
            ? [signal.entity.phase]
            : [],
        );
      try {
        await fixture.boot();
        await hooks.ensureRegistered(fixture.seeded.client, fixture.seeded.projectId);
        await fixture.go();
        await fixture.waitForGate(committed);
        const observed = await observeAgentCommit(fixture);
        const worktree = observed.agent.worktreePath;
        if (!worktree) throw new Error("Coordinator worktree missing");
        await fixture.release(committed);
        const result = await state.waitForAttempts(1);
        const attempt = result?.attempts[0];
        if (!result || !attempt) throw new Error("Published Result missing");
        await expect
          .poll(async () => (await state.results()).currentResult?.attempts[0]?.publication, {
            timeout: 120_000,
          })
          .toMatchObject({
            state: "designated",
            designation: {
              provider: "gitlab",
              headBranch: fixture.branch("coordinator"),
              submittedHeadSha: observed.sha,
              pullRequestUrl: `${provider.repoUrl}/-/merge_requests/1`,
            },
          });
        const publication = await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
          ...state.owner,
          kinds: ["result_publish"],
          timeoutMs: 120_000,
        });
        expect(publication).toHaveLength(1);
        expect(publication[0]).toMatchObject({ state: "succeeded" });
        expect(provider.branchHead(fixture.branch("coordinator"))).toBe(observed.sha);
        await page.reload();
        await expect(page.getByTestId("sidebar-result-open")).toBeVisible({ timeout: 20_000 });
        await expect(page.getByTestId("sidebar-result-findings")).not.toHaveAccessibleName(
          /^Accepted/,
        );
        // Archive must be the first to see the merge, so the periodic poll stays parked.
        await state.holdRequestPoll({
          sha: observed.sha,
          requestId: String(provider.mergeRequest(1).id),
        });
        const merged = await provider.mergeOnProvider(1);
        const withheldHook = hooks.mergeRequestHook(1);
        expect(provider.branchHead("main")).toBe(merged.sha);
        expect((await state.task())?.taskState.phase).toBe("assess");

        await test.step("PUB-05-Archive-Status-Unavailable", async () => {
          provider.failStatusReads();
          await expect(
            fixture.seeded.client.task.updateStatus.mutate({
              projectId: fixture.seeded.projectId,
              id: fixture.task.id,
              ...(await renderedAbandonActionCredentials(
                fixture.seeded.client,
                fixture.seeded.projectId,
                fixture.task.id,
              )),
            }),
          ).rejects.toThrow(
            "The forge did not respond after repeated retries. Check the forge's status, then retry. GitLab said (HTTP 503): Status reads held",
          );
          expect(provider.faultRequests).toContainEqual(
            expect.objectContaining({ fault: "fail-status-read", status: 503 }),
          );
          expect((await state.task())?.taskState).toMatchObject({
            phase: "assess",
            outcome: null,
          });
          expect((await state.results()).currentResult?.attempts[0]?.state).toBe("submitted");
          expect((await stat(worktree)).isDirectory()).toBe(true);
          const { remaining } = await fixture.seeded.client.e2e.settleTaskAgentDataRemovals.mutate({
            ...state.owner,
            observe: true,
          });
          expect(remaining).toEqual([]);
          expect(phasesAfter(0)).not.toContain("closed");
        });

        let acceptedReviewIds: string[] = [];
        let completedVersion = 0;
        let finishedAt: Date | null = null;
        await test.step("PUB-05-Archive-Discovers-Merge", async () => {
          provider.restoreStatusReads();
          const archive = page.getByRole("button", { name: "Archive", exact: true });
          await expect(archive).toBeEnabled({ timeout: 20_000 });
          await archive.click();
          const dialog = page.getByRole("alertdialog", { name: "Archive task?" });
          await expect(dialog).toBeVisible();
          await dialog.getByRole("button", { name: "Archive task", exact: true }).click();
          const accepted = await waitForAcceptedResult(fixture);
          expect((await state.task())?.taskState).toMatchObject({
            phase: "closed",
            outcome: "success",
            closure: { outcome: "success", cause: "pr_merged" },
          });
          expect(accepted?.id).toBe(result.id);
          expect(accepted?.attempts).toHaveLength(1);
          expect(accepted?.attempts[0]?.id).toBe(attempt.id);
          const reviews =
            accepted?.attempts[0]?.reviews.filter(
              (review) => review.decision === "accept" || review.decision === "provider_merge",
            ) ?? [];
          expect(reviews).toHaveLength(1);
          expect(reviews[0]).toMatchObject({
            decision: "provider_merge",
            acceptedHeadSha: observed.sha,
            mergeSha: merged.sha,
          });
          acceptedReviewIds = reviews.map((review) => review.id);
          const evidence = await fixture.seeded.client.e2e.inspectForge.query({
            projectId: state.owner.projectId,
          });
          const acceptingReview = evidence.reviews.find((review) =>
            acceptedReviewIds.includes(review.id),
          );
          const receipt = evidence.receipts.find(
            (row) => row.id === acceptingReview?.providerEventReceiptId,
          );
          expect(receipt?.deliveryId).toMatch(/^provider-status:archive:/);
          const completed = await fixture.seeded.client.task.entity.query({
            projectId: fixture.seeded.projectId,
            id: fixture.task.id,
          });
          expect(completed?.phase).toBe("closed");
          completedVersion = completed?.version ?? 0;
          finishedAt = (await state.task())?.taskState.finishedAt ?? null;
          expect(finishedAt).not.toBeNull();
          await settleAgentDataRemovals(fixture);
          await expectRemovedPaths([worktree]);
        });

        await test.step("PUB-05-Late-Merge-Delivery", async () => {
          await hooks.deliver(withheldHook);
          const effects = await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["provider_merge_reconcile"],
            timeoutMs: 60_000,
          });
          expect(effects.length).toBeGreaterThan(0);
          expect(effects.every((effect) => effect.state === "succeeded")).toBe(true);
          await page.reload();
          const accepted = await waitForAcceptedResult(fixture);
          expect(accepted?.id).toBe(result.id);
          expect(
            accepted?.attempts
              .flatMap((item) => item.reviews)
              .filter(
                (review) => review.decision === "accept" || review.decision === "provider_merge",
              )
              .map((review) => review.id),
          ).toEqual(acceptedReviewIds);
          expect((await state.task())?.taskState).toMatchObject({
            phase: "closed",
            outcome: "success",
          });
          expect(phasesAfter(completedVersion).filter((phase) => phase !== "closed")).toEqual([]);
          expect((await state.task())?.taskState.finishedAt).toEqual(finishedAt);
          expect(
            provider.requests.filter(
              (request) => request.method === "PUT" && request.path.endsWith("/merge"),
            ),
          ).toEqual([]);
        });
        await assertScriptedTurns(fixture, ["coordinator"]);
      } finally {
        observer.dispose();
      }
    },
  );
});
