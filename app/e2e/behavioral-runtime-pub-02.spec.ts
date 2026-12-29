// Covers PUB-02.
import { existsSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { expectRemovedPaths, settleAgentDataRemovals } from "./helpers/behavioral-dormancy";
import {
  awaitsRelease,
  commits,
  editsFiles,
  readAgentAudit,
  script,
  submitsPlan,
  submitsResult,
  waitForAgentAudit,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { releaseObservedCommit, required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, waitForAcceptedResult } from "./helpers/behavioral-result-evidence";
import { openResultReview } from "./helpers/behavioral-review";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { createGitLabWebhooks, type GitLabDelivery } from "./helpers/gitlab-webhooks";

test("PUB-02 A lost create response, then a merge on GitLab", async ({ page }, info) => {
  test.setTimeout(600_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        required(scenario.tasks[0], "Task").requirePlanApproval = false;
        return scenario;
      },
    },
    async (fixture) => {
      const provider = required(fixture.provider, "Fake GitLab");
      const mrUrl = `${provider.repoUrl}/-/merge_requests/1`;
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const hooks = createGitLabWebhooks({
        provider,
        baseURL: required(info.project.use.baseURL, "Playwright baseURL"),
      });
      const commitGate = fixture.gate("pub-02-commit");
      const publicationEffects = (observe = true) =>
        fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
          ...state.owner,
          kinds: ["result_publish"],
          observe,
          timeoutMs: 60_000,
        });
      const mrPosts = () =>
        provider.requests.filter(
          (request) => request.method === "POST" && request.path.endsWith("/merge_requests"),
        );
      const completionEvents = () =>
        fixture.seeded.client.e2e.taskLifecycleEvents.query({
          ...state.owner,
          eventType: "TaskCompleted",
        });
      // Concurrent commits can publish out of order and the older entity frame is
      // then skipped, so the close is read from the card signal as well.
      const observedCompletions = () => [
        ...new Set(
          observer.signals.flatMap((signal) => {
            if (signal?.type !== "TaskEntityChanged" && signal?.type !== "taskCardChanged")
              return [];
            if (signal.taskId !== fixture.task.id) return [];
            const task = signal.type === "taskCardChanged" ? signal.card : signal.entity;
            return task?.phase === "closed" ? [task.finishedAt?.toISOString() ?? null] : [];
          }),
        ),
      ];
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# Plan\n\nCommit the refill guard and publish its Result."))
            .on(
              PLAN_APPROVED,
              editsFiles({ "src/tray/refill-guard.ts": "export const refillDelayMs = 500;\n" }),
              commits("Add the refill guard", ["src/tray/refill-guard.ts"]),
              awaitsRelease(commitGate, { timeoutMs: 120_000 }),
              submitsResult({
                command_id: "pub-02-result",
                summary: "The refill guard is ready for merge.",
              }),
            ),
        ).build(),
      );
      try {
        await fixture.boot({
          afterConnect: async () => {
            await hooks.ensureRegistered(fixture.seeded.client, fixture.seeded.projectId);
          },
        });
        provider.dropNextCreateResponse();
        await fixture.go();
        const commit = await releaseObservedCommit(fixture, commitGate);
        const result = required(await state.waitForAttempts(1), "Submitted Result");
        const attempt = required(result.attempts[0], "Submitted attempt");
        let publicationEffectId = "";
        // A create a busy local lock refused before sending closes its row; the retry opens another.
        const journal = async () =>
          (
            await fixture.seeded.client.e2e.inspectPinnedPublication.query(state.owner)
          ).operations.filter((op) => !op.evidence?.knownUnsent);
        let operationId = "";

        await test.step("PUB-02-Create-Outcome-Unknown", async () => {
          await expect.poll(() => mrPosts().length, { timeout: 120_000 }).toBe(1);
          expect(mrPosts()[0]).toMatchObject({ status: 0, fault: "drop-create-response" });
          expect(provider.mergeRequestState(1)).toBe("opened");
          const effect = required((await publicationEffects())[0], "Publish effect");
          expect(effect.target).toBe(attempt.id);
          publicationEffectId = effect.id;
          // A hidden reconciliation lookup bounds the no-second-create assertion.
          await expect
            .poll(
              () =>
                provider.faultRequests.some((request) => {
                  if (
                    request.fault !== "hidden-mr-status" ||
                    request.method !== "GET" ||
                    request.status !== 200
                  )
                    return false;
                  const params = new URL(request.path, provider.repoUrl).searchParams;
                  return (
                    params.get("source_branch") === fixture.branch("coordinator") &&
                    params.get("per_page") === "25" &&
                    params.get("page") === "1" &&
                    params.get("order_by") === "created_at" &&
                    params.get("sort") === "desc"
                  );
                }),
              { timeout: 120_000 },
            )
            .toBe(true);
          const operations = await journal();
          expect(operations).toHaveLength(1);
          const op = required(operations[0], "Pinned create");
          operationId = op.id;
          const { pushes } = await fixture.seeded.client.e2e.inspectForge.query({
            projectId: state.owner.projectId,
          });
          const landing = required(
            pushes.find(
              (row) =>
                row.taskId === fixture.task.id &&
                row.headSha === commit.sha &&
                row.state === "succeeded",
            ),
            "Result landing",
          );
          expect(op).toMatchObject({
            key: `pinned-pr-v1:possible:${operationId}`,
            sha: commit.sha,
            repoId: "1",
            evidence: {
              firstPushId: landing.id,
              projectId: state.owner.projectId,
              cycle: 1,
              repoUrl: provider.repoUrl,
              headBranch: fixture.branch("coordinator"),
              baseBranch: "main",
            },
          });
          expect(op.evidence?.knownUnsent).not.toBe(true);
          expect(op.evidence?.request).toBeUndefined();
          expect(op.evidence?.completedAt).toBeUndefined();
          expect(mrPosts()[0]?.body).toMatchObject({
            description: expect.stringMatching(`^<!-- unc:pr:${operationId} -->`),
          });
          expect(
            (await state.results()).currentResult?.attempts[0]?.publication.designation,
          ).toBeNull();
          expect((await state.results()).currentResult?.attempts[0]?.publication.state).not.toBe(
            "designated",
          );
          expect((await state.task())?.taskState.phase).not.toBe("closed");
          await page.reload();
          await openResultReview(page);
          await expect(page.getByTestId("sidebar-result-findings")).not.toHaveAccessibleName(
            /^Accepted/,
          );
          await expect(page.getByRole("dialog", { name: "Result" })).not.toContainText("Accepted");
          expect(mrPosts()).toHaveLength(1);
        });

        await test.step("PUB-02-Recover-Created-MR", async () => {
          provider.revealCreatedMergeRequest();
          expect(await publicationEffects(false)).toEqual([
            expect.objectContaining({
              id: publicationEffectId,
              kind: "result_publish",
              state: "succeeded",
            }),
          ]);
          expect((await state.results()).currentResult?.attempts[0]?.publication).toMatchObject({
            state: "designated",
            designation: {
              provider: "gitlab",
              headBranch: fixture.branch("coordinator"),
              submittedHeadSha: commit.sha,
              pullRequestUrl: mrUrl,
              pullRequestNumber: 1,
            },
          });
          expect(await journal()).toMatchObject([
            {
              id: operationId,
              evidence: {
                completedAt: expect.any(String),
                request: { number: 1, id: String(provider.mergeRequest(1).id), url: mrUrl },
              },
            },
          ]);
          expect(provider.branchHead(fixture.branch("coordinator"))).toBe(commit.sha);
          await publicationEffects(false);
          expect(mrPosts()).toHaveLength(1);
          await page.reload();
          await openResultReview(page);
          const repositoryItem = page
            .getByTestId("result-panel")
            .getByTestId("result-item-repository_snapshot");
          await expect(repositoryItem).toContainText("MR #1");
          // The external-link policy gives loopback provider evidence a local task target.
          await expect(repositoryItem).toHaveAttribute(
            "href",
            `/api/go/task/${encodeURIComponent(fixture.task.id)}`,
          );
          await expect(page.getByTestId("sidebar-result-findings")).not.toHaveAccessibleName(
            /^Accepted/,
          );
          await expect(page.getByRole("dialog", { name: "Result" })).not.toContainText("Accepted");
        });

        const owner = required(
          (await state.agents()).agents.find((agent) => agent.id === commit.agentId),
          "Coordinator",
        );
        const ownerPid = required(owner.pid, "Coordinator pid before merge");
        const ownerWorktree = required(owner.worktreePath, "Coordinator worktree before merge");
        const runtimeId = required(owner.runtimeId, "Coordinator runtime before merge");
        expect(ownerWorktree).toBe(commit.worktree);
        expect(existsSync(ownerWorktree)).toBe(true);
        const startsBeforeMerge = (
          await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"))
        ).filter((record) => record.path === "/process/start");
        const providerProcess = required(startsBeforeMerge.at(-1), "Coordinator provider process");
        let delivery: GitLabDelivery | undefined;
        let acceptedReviewIds: string[] = [];
        let finishedAt = "";
        let completionTransitionId = "";

        await test.step("PUB-02-Provider-Merge-Accepts", async () => {
          const merged = await provider.mergeOnProvider(1);
          expect(provider.branchHead("main")).toBe(merged.sha);
          const hook = hooks.mergeRequestHook(1);
          expect(hook.body.object_attributes).toMatchObject({
            id: provider.mergeRequest(1).id,
            iid: 1,
            state: "merged",
            action: "merge",
            source_branch: fixture.branch("coordinator"),
            last_commit: { id: commit.sha },
            merge_commit_sha: merged.sha,
            updated_at: merged.mergedAt,
          });
          expect(hook.body.object_attributes).not.toHaveProperty("merged_at");
          delivery = await hooks.deliver(hook);
          const accepted = required(await waitForAcceptedResult(fixture), "Accepted Result");
          expect(accepted.id).toBe(result.id);
          expect(accepted.attempts).toHaveLength(1);
          expect(accepted.attempts[0]).toMatchObject({
            id: attempt.id,
            state: "accepted",
            reviews: [
              expect.objectContaining({
                decision: "provider_merge",
                ingress: "git_webhook",
                acceptedHeadSha: commit.sha,
                mergeSha: merged.sha,
              }),
            ],
          });
          const snapshot = required(await state.task(), "Closed task");
          expect(snapshot.taskState).toMatchObject({
            phase: "closed",
            outcome: "success",
            closure: { cause: "pr_merged" },
          });
          finishedAt = required(snapshot.taskState.finishedAt, "Completion time").toISOString();
          const completed = await completionEvents();
          expect(completed).toHaveLength(1);
          completionTransitionId = required(completed[0], "Completion event").id;
          acceptedReviewIds = required(accepted.attempts[0], "Accepted attempt").reviews.map(
            (review) => review.id,
          );
          await expect.poll(observedCompletions, { timeout: 120_000 }).toEqual([finishedAt]);
        });

        await test.step("PUB-02-Merge-Replay", async () => {
          await hooks.replay(required(delivery, "Merge delivery"));
          const reconcile = await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["provider_merge_reconcile"],
            timeoutMs: 60_000,
          });
          expect(reconcile).toHaveLength(1);
          expect(reconcile[0]).toMatchObject({
            kind: "provider_merge_reconcile",
            state: "succeeded",
          });
          const accepted = required(
            (await state.results()).winningAcceptedResult,
            "Accepted Result after replay",
          );
          expect(accepted.id).toBe(result.id);
          expect(accepted.attempts[0]?.reviews.map((review) => review.id)).toEqual(
            acceptedReviewIds,
          );
          const closed = required(await state.task(), "Closed task after replay").taskState;
          expect(await completionEvents()).toEqual([{ id: completionTransitionId }]);
          expect(closed.finishedAt?.toISOString()).toBe(finishedAt);
          expect(observedCompletions()).toEqual([finishedAt]);
        });

        await test.step("PUB-02-Terminal-Cleanup", async () => {
          await settleAgentDataRemovals(fixture);
          await waitForAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"), {
            pid: providerProcess.pid,
            method: "PROCESS",
            path: "/process/exit",
            afterSequence: providerProcess.sequence,
          });
          await expect
            .poll(
              async () => (await state.agents()).agents.find((agent) => agent.id === owner.id),
              { timeout: 120_000 },
            )
            .toMatchObject({ pid: null, worktreePath: "", runtimeId, sessionId: owner.sessionId });
          await expectRemovedPaths([ownerWorktree]);
          await expect
            .poll(
              () => {
                try {
                  process.kill(ownerPid, 0);
                  return true;
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
                  throw error;
                }
              },
              { timeout: 120_000 },
            )
            .toBe(false);
          expect(
            (await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"))).filter(
              (record) => record.path === "/process/start",
            ),
          ).toEqual(startsBeforeMerge);
          expect(
            (await state.agents()).agents
              .filter((agent) => agent.wireName === "coordinator")
              .map((agent) => agent.id),
          ).toEqual([owner.id]);
          expect(
            (await fixture.seeded.client.runtime.list.query()).find(
              (runtime) => runtime.id === runtimeId,
            )?.socketConnected,
          ).toBe(true);
          await assertScriptedTurns(fixture, ["coordinator"]);
        });
      } finally {
        observer.dispose();
      }
    },
  );
});
