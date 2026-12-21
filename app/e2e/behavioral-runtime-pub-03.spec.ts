// Covers PUB-03 and PUB-06.
import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import {
  awaitsRelease,
  commits,
  editsFiles,
  responds,
  runsCommands,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { releaseObservedCommit, required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, waitForAcceptedResult } from "./helpers/behavioral-result-evidence";
import { openResultReview } from "./helpers/behavioral-review";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { createGitLabWebhooks } from "./helpers/gitlab-webhooks";

const FILE = "src/tray/thermostat.ts";
const INITIAL = "export const targetCelsius = 70;\n";
const DRIFT = "export const targetCelsius = 64;\n";
const REPAIRED = "export const targetCelsius = 70;\nexport const minimumCelsius = 64;\n";
const CONFLICT_NOTICE = /MR !1 can't be merged into `main`/;
const MERGEABILITY_PATH =
  /^\/api\/v4\/projects\/(?:1|fixture%2Frepository)\/merge_requests\/1\?with_merge_status_recheck=true$/;

for (const trigger of ["refusal", "base-push"] as const) {
  const caseId = trigger === "refusal" ? "PUB-03" : "PUB-06";
  test(`${caseId} Main drifts into a conflict (${trigger})`, async ({ page }, testInfo) => {
    test.setTimeout(600_000);
    await withBehavioralRuntime(
      page,
      testInfo,
      {
        fakeGitLab: true,
        scenario: (unique, provider) => {
          const scenario = behavioralScenario(unique, provider);
          required(scenario.tasks[0], "Task").requirePlanApproval = false;
          return scenario;
        },
      },
      async (fixture) => {
        const provider = required(fixture.provider, "GitLab provider");
        const state = behavioralState(fixture);
        const observer = observeBehavioralNotifications(page, fixture);
        const hooks = createGitLabWebhooks({
          provider,
          baseURL: required(testInfo.project.use.baseURL, "Playwright base URL"),
        });
        const initialCommit = fixture.gate("pub-03-initial-commit");
        const repair = fixture.gate("pub-03-start-repair");
        const repairCommit = fixture.gate("pub-03-repair-commit");
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(submitsPlan("# Thermostat\n\nRaise the serving target and publish the Result."))
              .on(
                PLAN_APPROVED,
                editsFiles({ [FILE]: INITIAL }),
                commits("Raise the serving target", [FILE]),
                awaitsRelease(initialCommit, { timeoutMs: 120_000 }),
                submitsResult({ command_id: "pub-03-initial", summary: "Raised serving target." }),
              )
              .on(
                CONFLICT_NOTICE,
                awaitsRelease(repair, { timeoutMs: 120_000 }),
                runsCommands(
                  'if git merge --no-commit origin/main; then echo "Expected an overlapping conflict" >&2; exit 1; else test -f "$(git rev-parse --git-path MERGE_HEAD)"; fi',
                ),
                editsFiles({ [FILE]: REPAIRED }),
                commits("Resolve the target conflict against main", [FILE]),
                awaitsRelease(repairCommit, { timeoutMs: 120_000 }),
                submitsResult({
                  command_id: "pub-03-repaired",
                  summary: "Serving target repaired against main, with its minimum preserved.",
                }),
              )
              .onEach(CONFLICT_NOTICE, responds("The main conflict is already being repaired.")),
          ).build(),
        );
        let mergeHeld = false;
        try {
          await fixture.boot({
            afterConnect: async () => {
              await hooks.ensureRegistered(fixture.seeded.client, fixture.seeded.projectId);
            },
          });
          await fixture.go();
          const initial = await releaseObservedCommit(fixture, initialCommit);
          await state.waitForAttempts(1);
          const publicationEffects = await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["result_publish"],
            timeoutMs: 120_000,
          });
          expect(publicationEffects).toEqual([
            expect.objectContaining({ kind: "result_publish", state: "succeeded" }),
          ]);
          await expect
            .poll(async () => (await state.results()).currentResult?.attempts[0]?.publication, {
              timeout: 120_000,
            })
            .toMatchObject({
              state: "designated",
              designation: { submittedHeadSha: initial.sha, pullRequestNumber: 1 },
            });
          const mainBefore = required(provider.branchHead("main"), "Initial main SHA");
          const pushes = async () =>
            (await fixture.seeded.client.e2e.inspectPinnedPublication.query(state.owner)).pushes;
          const settledPushIds = async () => {
            const facts = await pushes();
            return facts.length && facts.every((f) => f.completion === "handed_off")
              ? facts.map((f) => f.id)
              : null;
          };
          const request = {
            ...state.owner,
            sha: initial.sha,
            requestId: String(provider.mergeRequest(1).id),
          };
          const gate = fixture.seeded.client.e2e.gatePinnedRequest;
          const holdPoll = async () => {
            let id: string | null = null;
            await expect
              .poll(
                async () => {
                  id = await gate.mutate(request);
                  return id;
                },
                { timeout: 120_000 },
              )
              .not.toBeNull();
            return required<string>(id, "Periodic MR poll");
          };
          const deliverAndRecheck = async (
            before: string,
            after: string,
            deliveryId: string,
            count: number,
          ) => {
            const previous = (await pushes()).map((f) => f.id);
            expect(previous).toHaveLength(count - 1);
            const delivery = await hooks.deliver(hooks.pushHook({ before, after }));
            await expect.poll(pushes, { timeout: 120_000 }).toMatchObject(
              Array.from({ length: count }, () => ({
                completion: "handed_off",
                requests: [
                  {
                    ...request,
                    number: 1,
                    branch: fixture.branch("coordinator"),
                    base: "main",
                    repoId: "1",
                  },
                ],
              })),
            );
            const fact = required(
              (await pushes()).find((f) => !previous.includes(f.id)),
              "New base push",
            );
            const start = provider.requests.length;
            expect(
              await gate.mutate({ ...request, release: { deliveryId, factId: fact.id } }),
            ).toBe(deliveryId);
            await expect
              .poll(() => provider.requests.slice(start), { timeout: 120_000 })
              .toContainEqual(
                expect.objectContaining({
                  method: "GET",
                  path: expect.stringMatching(MERGEABILITY_PATH),
                  status: 200,
                }),
              );
            return delivery;
          };
          const initialPoll = trigger === "base-push" ? await holdPoll() : null;
          if (trigger === "refusal") {
            // Keep automatic observations clean until the browser command owns the refusal.
            provider.setMergeability(1, {
              mergeable: true,
              mergeStatus: "can_be_merged",
              detailedMergeStatus: "mergeable",
            });
          }
          let drifted = await provider.advanceMain({
            path: FILE,
            content: DRIFT,
            message: "Lower the serving target on main",
          });
          expect(drifted).not.toBe(mainBefore);
          if (trigger === "refusal") {
            mergeHeld = true;
            await fixture.seeded.client.e2e.setResultMergeHold.mutate({
              ...state.owner,
              hold: true,
            });
            // Main's push and MR conflict hooks remain withheld until after the UI refusal.
            await test.step(`${caseId}-Provider-Refuses-Conflict`, async () => {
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
              expect((await state.results()).currentResult?.attempts[0]?.state).toBe("submitted");
              const merging = page.getByTestId("transcript-user-act-result-merging");
              // A merge in flight has no transcript row: the decisions carry it.
              await expect(merging).toHaveCount(0);
              const memberEffects = await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
                ...state.owner,
                kinds: ["result_member_merge"],
                observe: true,
              });
              expect(memberEffects).toHaveLength(1);
              expect(["pending", "leased"]).toContain(memberEffects[0]?.state);
              const mergeCalls = () =>
                provider.requests.filter(
                  (request) =>
                    request.method === "PUT" && request.path.endsWith("/merge_requests/1/merge"),
                );
              expect(mergeCalls()).toHaveLength(0);
              expect(await observer.prompts("coordinator", CONFLICT_NOTICE)).toHaveLength(0);
              provider.setMergeability(1, {
                mergeable: false,
                mergeStatus: "cannot_be_merged",
                detailedMergeStatus: "conflict",
              });
              provider.refuseNextMerge({ status: 405, message: "Branch cannot be merged" });
              await fixture.seeded.client.e2e.setResultMergeHold.mutate({
                ...state.owner,
                hold: false,
              });
              mergeHeld = false;
              await expect.poll(mergeCalls, { timeout: 120_000 }).toEqual([
                expect.objectContaining({
                  status: 405,
                  path: expect.stringContaining("/1/merge"),
                }),
              ]);
              const evidencePath = testInfo.outputPath("pub-03-refusal-evidence.json");
              await writeFile(
                evidencePath,
                JSON.stringify({ memberEffects, mergeCalls: mergeCalls() }, null, 2),
              );
              await testInfo.attach("pub-03-refusal-evidence", {
                path: evidencePath,
                contentType: "application/json",
              });
              await observer.waitForPrompt("coordinator", CONFLICT_NOTICE);
              await fixture.waitForGate(repair);
              await state.waitForPhase("execute");
              const failed = page.getByTestId("transcript-user-act-result-merge-failed");
              await expect(failed).toContainText("Merge failed");
              await expect(failed).toContainText(
                "GitLab refused the merge: the pull request has conflicts with `main`",
              );
              const result = required((await state.results()).currentResult, "Rejected Result");
              expect(result.attempts[0]?.state).toBe("changes_requested");
              expect(result.mergePending).toBe(false);
              expect(provider.branchHead("main")).toBe(drifted);
              expect(provider.mergeRequestState(1)).toBe("opened");
              expect(
                provider.requests.filter(
                  (request) =>
                    request.method === "PUT" && request.path.endsWith("/merge_requests/1/merge"),
                ),
              ).toEqual([
                expect.objectContaining({ status: 405, path: expect.stringContaining("/1/merge") }),
              ]);
              expect(await observer.prompts("coordinator", CONFLICT_NOTICE)).toHaveLength(1);
            });
          } else {
            provider.setMergeability(1, {
              mergeable: false,
              mergeStatus: "cannot_be_merged",
              detailedMergeStatus: "conflict",
            });
            await test.step(`${caseId}-Automatic-Conflict`, async () => {
              await deliverAndRecheck(
                mainBefore,
                drifted,
                required(initialPoll, "Initial poll"),
                1,
              );
              await observer.waitForPrompt("coordinator", CONFLICT_NOTICE);
              await fixture.waitForGate(repair);
              await state.waitForPhase("execute");
              expect((await state.results()).currentResult?.attempts[0]?.state).toBe(
                "changes_requested",
              );
              expect(
                provider.requests.filter(
                  (request) =>
                    request.method === "PUT" && request.path.endsWith("/merge_requests/1/merge"),
                ),
              ).toHaveLength(0);
            });
          }
          await test.step(`${caseId}-Main-Drift-Replay`, async () => {
            let before = mainBefore;
            if (trigger === "base-push") {
              await expect.poll(settledPushIds, { timeout: 120_000 }).not.toBeNull();
              const pushIds = required(await settledPushIds(), "Settled main push occurrences");
              const episode = (await state.artifacts()).artifacts.find(
                (artifact) => artifact.type === "pr",
              )?.refData.mergeabilityEpisode;
              expect(episode).toBeDefined();
              // Identical push facts are deduplicated even with a new delivery UUID.
              await hooks.deliver(hooks.pushHook({ before: mainBefore, after: drifted }));
              await expect.poll(settledPushIds, { timeout: 120_000 }).toEqual(pushIds);
              expect(
                (await state.artifacts()).artifacts.find((artifact) => artifact.type === "pr")
                  ?.refData.mergeabilityEpisode,
              ).toEqual(episode);
              before = drifted;
              drifted = await provider.advanceMain({
                path: "base-push-note.txt",
                content: "Main advanced again while the thermostat conflict awaits repair.\n",
                message: "Record another main update without changing the thermostat",
              });
              expect(drifted).not.toBe(before);
            }
            const delivery = await deliverAndRecheck(
              before,
              drifted,
              await holdPoll(),
              trigger === "base-push" ? 2 : 1,
            );
            const notice = await observer.waitForPrompt("coordinator", CONFLICT_NOTICE);
            expect(notice.promptText).toContain(
              "The latest `origin/main` has already been fetched into your worktree.",
            );
            await fixture.waitForGate(repair);
            await state.waitForPhase("execute");
            expect((await state.results()).currentResult?.attempts[0]?.state).toBe(
              "changes_requested",
            );
            await expect
              .poll(
                async () =>
                  (await state.artifacts()).artifacts.find((artifact) => artifact.type === "pr")
                    ?.refData.merge_conflict,
                { timeout: 120_000 },
              )
              .toBe("true");
            await hooks.replay(delivery);
            expect(await observer.prompts("coordinator", CONFLICT_NOTICE)).toHaveLength(1);
            expect(provider.branchHead("main")).toBe(drifted);
          });
          let repairedSha = "";
          await test.step(`${caseId}-Repair-Against-Main`, async () => {
            await fixture.release(repair);
            const repaired = await releaseObservedCommit(fixture, repairCommit);
            repairedSha = repaired.sha;
            expect(repairedSha).not.toBe(initial.sha);
            await state.waitForAttempts(2);
            await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
              ...state.owner,
              kinds: ["result_publish"],
              timeoutMs: 120_000,
            });
            await expect
              .poll(
                async () => (await state.results()).currentResult?.attempts.at(-1)?.publication,
                {
                  timeout: 120_000,
                },
              )
              .toMatchObject({
                state: "designated",
                designation: { submittedHeadSha: repairedSha, pullRequestNumber: 1 },
              });
            expect(provider.branchHead(fixture.branch("coordinator"))).toBe(repairedSha);
            expect(
              provider.requests.filter(
                (request) => request.method === "POST" && request.path.endsWith("/merge_requests"),
              ),
            ).toHaveLength(1);
            await test.step(`${caseId}-Stale-Conflict-After-Republish`, async () => {
              for (let read = 0; read < 3; read += 1) {
                const start = provider.requests.length;
                await hooks.deliver(hooks.mergeRequestHook(1, "conflict"));
                await expect
                  .poll(
                    () =>
                      provider.requests
                        .slice(start)
                        .filter(
                          (request) =>
                            request.method === "GET" &&
                            MERGEABILITY_PATH.test(request.path) &&
                            request.status === 200,
                        ).length,
                    { timeout: 120_000 },
                  )
                  .toBeGreaterThan(0);
                await expect
                  .poll(
                    async () =>
                      (await state.artifacts()).artifacts.find((artifact) => artifact.type === "pr")
                        ?.refData.merge_conflict,
                    { timeout: 120_000 },
                  )
                  .toBe("false");
                expect((await state.results()).currentResult?.attempts.at(-1)?.state).toBe(
                  "submitted",
                );
                expect(await observer.prompts("coordinator", CONFLICT_NOTICE)).toHaveLength(1);
              }
            });
            provider.setMergeability(1, {
              mergeable: true,
              mergeStatus: "can_be_merged",
              detailedMergeStatus: "mergeable",
            });
            const resolved = hooks.mergeRequestHook(1, "resolved");
            expect(resolved.body.object_attributes).toMatchObject({
              last_commit: { id: repairedSha },
            });
            await hooks.deliver(resolved);
            await expect
              .poll(
                async () =>
                  (await state.artifacts()).artifacts.find((artifact) => artifact.type === "pr")
                    ?.refData.merge_conflict,
                { timeout: 120_000 },
              )
              .toBe("false");
          });
          await test.step(`${caseId}-Merge-Repaired-Head`, async () => {
            await page.reload();
            await openResultReview(page);
            await expect(page.getByTestId("result-attempt-switcher")).toHaveText(/Attempt 2 of 2/);
            await page
              .getByTestId("result-panel")
              .getByTestId("result-accept-and-merge-primary")
              .click();
            const accepted = await waitForAcceptedResult(fixture);
            expect(accepted?.attempts.at(-1)?.publication).toMatchObject({
              state: "designated",
              designation: { submittedHeadSha: repairedSha },
            });
            expect(provider.mergeRequestState(1)).toBe("merged");
            expect(provider.branchContainsCommit("main", repairedSha)).toBe(true);
            expect(provider.branchHead("main")).not.toBe(drifted);
            expect(
              provider.requests.filter(
                (request) =>
                  request.method === "PUT" && request.path.endsWith("/merge_requests/1/merge"),
              ),
            ).toHaveLength(trigger === "refusal" ? 2 : 1);
          });
          expect(await observer.prompts("coordinator", CONFLICT_NOTICE)).toHaveLength(1);
          await assertScriptedTurns(fixture, ["coordinator"]);
        } finally {
          try {
            if (mergeHeld)
              await fixture.seeded.client.e2e.setResultMergeHold.mutate({
                ...state.owner,
                hold: false,
              });
          } finally {
            observer.dispose();
          }
        }
      },
    );
  });
}
