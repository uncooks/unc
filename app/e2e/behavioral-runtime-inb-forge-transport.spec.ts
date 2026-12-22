import { behavioralReview } from "./helpers/behavioral-review";
import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import {
  startForgeProducer,
  PRODUCER_CI_LOG,
  PRODUCER_PUBLISH,
  PRODUCER_SUMMARY,
} from "./helpers/behavioral-forge-producer";
import { configureForgeChecks } from "./helpers/behavioral-forge-inbox";
import { inboxScenario } from "./helpers/behavioral-inbox";
import { assertScriptedTurns, linkedAttachmentText } from "./helpers/behavioral-result-evidence";
import { readAgentTurns } from "./helpers/agent-script";

// Producer tier: lifecycle/session/Git commands reach the real Rust runtime.
test.describe("Forge real-runtime producer fences", () => {
  test.describe.configure({ timeout: 600000 });
  for (const mode of [
    "ordinary CI recovery",
    "PR repository versus Result head",
    "frozen push identity",
    "share-result preflight",
  ] as const) {
    test(`github: real producer ${mode}`, async ({ page, request }, info) => {
      let unique = "";
      const report = Promise.withResolvers<string>();
      const resume = Promise.withResolvers<undefined>();
      await withBehavioralRuntime(
        page,
        info,
        {
          fakeGitLab: true,
          providerBridge: true,
          beforePushReport:
            mode === "frozen push identity"
              ? (id) => {
                  report.resolve(id);
                  return resume.promise;
                }
              : undefined,
          bindAgentPrograms: true,
          scenario: (id, provider) => {
            unique = id;
            return inboxScenario(id, provider, true);
          },
        },
        async (runtime) => {
          const producer = await startForgeProducer(
            runtime,
            unique,
            info.project.use.baseURL ?? "",
            request,
            { breakout: mode === "share-result preflight" },
          );
          const { inbox, forge, provider, bridge, state, task, branch, observed } = producer;
          const prArtifact = async () =>
            (await state.artifacts()).artifacts.find((row) => row.type === "pr");
          try {
            if (mode === "frozen push identity") {
              const held = provider.holdNextPush();
              try {
                await inbox.client.task.gitPush.mutate(state.owner);
                await held.entered;
                expect(provider.branchHead(branch)).toBeNull();
                const before = (await forge.inspect()).pushes.find((row) => row.taskId === task.id);
                if (!before) throw new Error("Real in-flight push missing");
                expect(before).toMatchObject({
                  repoUrl: forge.rest.repoUrl,
                  forgeRepoId: "7",
                  defaultBranch: "main",
                  branch,
                });
                expect(before.commandHash).toMatch(/^[0-9a-f]{64}$/);
                await provider.seedBranch("release");
                const owner = {
                  accountId: runtime.seeded.user.accountId,
                  projectId: inbox.projectId,
                };
                await inbox.client.projectRemotes.updateBranch.mutate({
                  ...owner,
                  remoteId: forge.seed.remoteId,
                  version: (await inbox.client.projectRemotes.get.query(owner)).version,
                  defaultBranch: "release",
                });
                expect(
                  (await forge.inspect()).pushes.find((row) => row.id === before.id),
                ).toMatchObject({
                  commandHash: before.commandHash,
                  repoUrl: before.repoUrl,
                  forgeRepoId: before.forgeRepoId,
                  defaultBranch: "main",
                  branch,
                  credentialPrincipal: before.credentialPrincipal,
                });
                // A default edit does not displace a pinned checkout. The real
                // runtime serializes StopAgent behind Git, so hold only this
                // push's report across retirement of its sending generation.
                try {
                  held.release();
                  expect(await report.promise).toBe(before.id);
                  await inbox.client.task.resetConversation.mutate(state.owner);
                } finally {
                  resume.resolve(undefined);
                }
                await expect
                  .poll(() => provider.branchHead(branch), { timeout: 90000 })
                  .toBe(observed.sha);
                await expect
                  .poll(
                    async () =>
                      (await forge.inspect()).pushes.find((row) => row.id === before.id)?.state,
                    { timeout: 60000 },
                  )
                  .toBe("succeeded");
                await expect
                  .poll(
                    async () =>
                      (await forge.inspect()).events.some(
                        (row) => row.taskId === task.id && row.eventType === "SystemPushFailed",
                      ),
                    { timeout: 40000 },
                  )
                  .toBe(true);
                expect(await prArtifact()).toBeUndefined();
                expect((await forge.inspect()).ownership).toEqual([]);
                expect(forge.rest.getPullRequests()).toEqual([]);
                expect((await state.results()).currentResult).toBeNull();
              } finally {
                held.release();
              }
            } else {
              await producer.push();
              if (mode === "PR repository versus Result head") {
                // A provider PR alone cannot route the unaddressed publication comment.
                await expect
                  .poll(
                    async () => ({
                      numbers: forge.rest.getPullRequests(),
                      local: (await prArtifact())?.refData,
                    }),
                    { timeout: 90000 },
                  )
                  .toMatchObject({
                    numbers: [1],
                    local: {
                      headBranch: branch,
                      headSha: observed.sha,
                      repository: { provider: "github", forgeRepoId: "7" },
                    },
                  });
              } else {
                await expect
                  .poll(() => forge.rest.getPullRequests().length, { timeout: 90000 })
                  .toBe(1);
              }
              expect((await forge.inspect()).pushes).toContainEqual(
                expect.objectContaining({
                  taskId: task.id,
                  state: "succeeded",
                  headSha: observed.sha,
                  forgeRepoId: "7",
                }),
              );
              if (mode === "ordinary CI recovery") {
                expect((await state.results()).currentResult).toBeNull();
                forge.rest.setChecks({
                  status: "ok",
                  items: [
                    {
                      kind: "run",
                      id: "201",
                      attempt: 1,
                      name: "tests",
                      status: "in_progress",
                      conclusion: null,
                    },
                  ],
                  settlements: [{ kind: "running", running: ["tests"], statusRevision: 1 }],
                  failedJobs: [],
                });
                const started = forge.pipeline({ sha: observed.sha, branch });
                started.action = "created";
                const check = started.check_run;
                if (!check || typeof check !== "object" || Array.isArray(check))
                  throw new Error("Check body missing");
                check.status = "in_progress";
                check.conclusion = null;
                check.completed_at = null;
                expect((await forge.deliver("check_run", started)).status).toBe(200);
                await expect
                  .poll(async () => (await prArtifact())?.refData.ci_tests, { timeout: 40000 })
                  .toBe("running");
                const pending = async () =>
                  (await forge.inspect()).ci.find(
                    (row) =>
                      row.headSha === observed.sha &&
                      row.inventoryStatus === "pending" &&
                      row.dueAt,
                  );
                await expect.poll(pending, { timeout: 40000 }).toBeDefined();
                const head = await pending();
                if (!head) throw Error("Missing pending CI safety deadline");
                configureForgeChecks(
                  forge,
                  "failure",
                  2,
                  "FAIL tests\nproducer recovery evidence\n",
                );
                const reads = bridge.operations.filter((op) => op === "readCommitChecks").length;
                await inbox.client.e2e.runForgeRouting.mutate({
                  projectId: inbox.projectId,
                  ciRecoveryOnly: true,
                  pendingRead: { taskId: task.id, sha: observed.sha, id: head.id },
                });
                await expect
                  .poll(async () => (await prArtifact())?.refData.ci_tests, { timeout: 60000 })
                  .toBe("failure");
                expect(
                  bridge.operations.filter((op) => op === "readCommitChecks").length,
                ).toBeGreaterThan(reads);
                const completion = await inbox.client.e2e.dispatchTaskEffects.mutate({
                  ...state.owner,
                  kinds: ["webhook_ci_completion"],
                  timeoutMs: 120000,
                });
                expect(completion).toEqual([]);
                const settled = (await forge.inspect()).ci.find(
                  (row) => row.headSha === observed.sha,
                );
                expect(settled).toMatchObject({ lastOutcome: "failed", retryLastError: null });
                expect(settled?.generation).toBeGreaterThan(0);
                await expect
                  .poll(
                    async () => {
                      await forge.route();
                      return bridge.operations.includes("readFailedJobDetails");
                    },
                    { timeout: 40000 },
                  )
                  .toBe(true);
                const evidenceTurns = async () =>
                  (await readAgentTurns(runtime.fakeAgentDir, branch)).filter((turn) =>
                    turn.input.includes(PRODUCER_CI_LOG),
                  );
                await expect
                  .poll(async () => (await evidenceTurns()).length, { timeout: 40000 })
                  .toBe(1);
                // The input links an attachment containing the failure evidence.
                const [evidence] = await evidenceTurns();
                expect(evidence?.input).not.toContain("producer recovery evidence");
                expect(
                  await linkedAttachmentText(evidence?.input ?? "", PRODUCER_CI_LOG),
                ).toContain("producer recovery evidence");
                expect((await state.results()).currentResult).toBeNull();
                expect((await forge.inspect()).reviews).toEqual([]);
              } else {
                const result = await producer.publish();
                const attemptId = result?.attempts.at(-1)?.id;
                if (mode === "PR repository versus Result head") {
                  configureForgeChecks(forge, "success", 1, undefined, observed.sha);
                  const next = await provider.advanceBranch(branch);
                  expect(next).not.toBe(observed.sha);
                  forge.rest.setHead({ sha: next, branch });
                  const changed = forge.pr();
                  changed.action = "synchronize";
                  expect((await forge.deliver("pull_request", changed)).status).toBe(200);
                  configureForgeChecks(
                    forge,
                    "failure",
                    2,
                    "FAIL tests\nproducer recovery evidence\n",
                    next,
                  );
                  expect(
                    (
                      await forge.deliver(
                        "check_run",
                        forge.pipeline({ conclusion: "failure", sha: next, branch }),
                      )
                    ).status,
                  ).toBe(200);
                  await expect
                    .poll(
                      async () => {
                        await forge.route();
                        return (await prArtifact())?.refData.headSha;
                      },
                      { timeout: 60000 },
                    )
                    .toBe(next);
                  await expect
                    .poll(
                      async () => {
                        await forge.route();
                        return (await prArtifact())?.refData.ci_tests;
                      },
                      { timeout: 60000 },
                    )
                    .toBe("failure");
                  expect((await prArtifact())?.refData.repository).toMatchObject({
                    forgeRepoId: "7",
                  });
                  expect(
                    (await state.results()).currentResult?.attempts.at(-1)?.publication.designation
                      ?.submittedHeadSha,
                  ).toBe(observed.sha);
                  await expect
                    .poll(
                      async () => {
                        await forge.route();
                        return (await forge.inspect()).ci.find((row) => row.headSha === next)
                          ?.lastOutcome;
                      },
                      { timeout: 60000 },
                    )
                    .toBe("failed");
                  await expect
                    .poll(
                      async () => {
                        await forge.route();
                        return (await forge.inspect()).ci.find(
                          (row) => row.headSha === observed.sha,
                        )?.lastOutcome;
                      },
                      { timeout: 60000 },
                    )
                    .toBe("passed");
                  expect((await state.results()).currentResult?.attempts.at(-1)).toMatchObject({
                    id: attemptId,
                    state: "submitted",
                  });
                  expect((await state.results()).winningAcceptedResult).toBeNull();
                  expect((await forge.inspect()).reviews).toEqual([]);
                  const before = await prArtifact();
                  forge.rest.setRepositoryId(8);
                  const swapped = forge.pr();
                  swapped.action = "synchronize";
                  expect((await forge.deliver("pull_request", swapped)).status).toBe(200);
                  await expect
                    .poll(
                      async () => {
                        await forge.route();
                        return forge.rest.boundOperations.some(
                          (op) => op.refused && op.expectedRepositoryId === "7",
                        );
                      },
                      { timeout: 40000 },
                    )
                    .toBe(true);
                  expect((await prArtifact())?.refData).toEqual(before?.refData);
                  expect((await forge.inspect()).reviews).toEqual([]);
                  expect((await state.results()).currentResult?.attempts.at(-1)).toMatchObject({
                    id: attemptId,
                    state: "submitted",
                  });
                  const turns = await readAgentTurns(runtime.fakeAgentDir, branch);
                  expect(
                    turns.filter((turn) => turn.input.includes(PRODUCER_PUBLISH)),
                  ).toMatchObject([{ toolCalls: [{ name: "submit_result" }], error: null }]);
                } else {
                  const slack = inbox.slack;
                  await expect
                    .poll(
                      async () => {
                        await slack.cardPass();
                        return (await slack.coreState(task.id)).offers.find(
                          (row) => row.kind === "breakout",
                        )?.id;
                      },
                      { timeout: 40000 },
                    )
                    .toBeTruthy();
                  const offer = (await slack.coreState(task.id)).offers.find(
                    (row) => row.kind === "breakout",
                  );
                  if (!offer) throw new Error("Real breakout offer missing");
                  await slack.pressCore(await slack.control(task.id, offer.id, "breakout.open"));
                  await expect
                    .poll(
                      async () => {
                        await slack.cardPass();
                        return (await slack.coreState(task.id)).channels.find((row) => row.side)
                          ?.status;
                      },
                      { timeout: 40000 },
                    )
                    .toBe("active");
                  // Publication itself does not attach the PR; a fresh addressed comment does.
                  expect(
                    (await forge.inspect()).channels.filter((row) => row.provider === "github"),
                  ).toEqual([]);
                  const candidates = await inbox.client.loop.list.query({
                    projectId: inbox.projectId,
                  });
                  await inbox.client.loop.reorder.mutate({
                    projectId: inbox.projectId,
                    orderedLoopIds: [
                      ...candidates
                        .filter((row) => row.action === "follow_up")
                        .map((row) => row.id),
                      ...candidates
                        .filter((row) => row.action !== "follow_up")
                        .map((row) => row.id),
                    ],
                  });
                  const addressed = forge.prComment("@unc Review the producer Result");
                  const comment = addressed.comment;
                  if (!comment || typeof comment !== "object" || Array.isArray(comment))
                    throw new Error("Addressed provider comment missing");
                  comment.id = 9100;
                  expect((await forge.deliver("issue_comment", addressed)).status).toBe(200);
                  await expect
                    .poll(
                      async () =>
                        (await forge.inspect()).channels.filter((row) => row.provider === "github")
                          .length,
                      { timeout: 40000 },
                    )
                    .toBe(1);
                  const source = (await slack.coreState(task.id)).channels.find(
                    (row) => row.side && row.privacy === "private",
                  );
                  const destination = (await forge.inspect()).channels.find(
                    (row) => row.taskId === task.id && row.provider === "github" && row.result,
                  );
                  if (!source || !destination || !attemptId)
                    throw new Error("Genuine share relationships missing");
                  const before = forge.rest.comments.filter((row) =>
                    row.body.includes(PRODUCER_SUMMARY),
                  ).length;
                  const share = (probe?: "unbound" | "system" | "revoked") =>
                    inbox.client.e2e.shareForgeResult.mutate({
                      attemptId,
                      projectId: inbox.projectId,
                      taskId: task.id,
                      sourceId: source.id,
                      destinationId: destination.id,
                      probe,
                    });
                  for (const probe of ["unbound", "system", "revoked"] as const) {
                    await expect(share(probe)).rejects.toMatchObject({
                      message: probe === "revoked" ? "disclosure_revoked" : "unsupported_op",
                      data: { code: "PRECONDITION_FAILED" },
                    });
                  }
                  expect(
                    forge.rest.comments.filter((row) => row.body.includes(PRODUCER_SUMMARY)),
                  ).toHaveLength(before);
                  const sent = await share();
                  await expect
                    .poll(
                      async () => {
                        await forge.route();
                        return (await forge.inspect()).outbox.find((row) => row.id === sent.opId)
                          ?.status;
                      },
                      { timeout: 60000 },
                    )
                    .toBe("sent");
                  expect(
                    forge.rest.comments.filter((row) => row.body.includes(PRODUCER_SUMMARY)),
                  ).toHaveLength(before + 1);
                  expect((await share()).opId).toBe(sent.opId);
                  await forge.route();
                  expect(
                    forge.rest.comments.filter((row) => row.body.includes(PRODUCER_SUMMARY)),
                  ).toHaveLength(before + 1);
                  expect(bridge.operations).toContain("getCommentTarget");
                  expect(bridge.operations).toContain("getPostingIdentity");
                  await behavioralReview({ seeded: runtime.seeded, task }).requestResultChanges(
                    "Replace the producer Result",
                  );
                  const replacement = await state.waitForAttempts(2, 90000);
                  expect(replacement?.currentAttemptId).not.toBe(attemptId);
                  await expect(share()).rejects.toMatchObject({ message: "Stale Result attempt" });
                  await forge.route();
                  expect(
                    forge.rest.comments.some((row) =>
                      row.body.includes("Replacement producer summary"),
                    ),
                  ).toBe(false);
                }
              }
            }
            await assertScriptedTurns(runtime, ["coordinator"], task);
            provider.assertNoErrors();
            bridge.assertNoErrors();
          } catch (error) {
            await writeFile(
              info.outputPath("real-producer-evidence.json"),
              JSON.stringify(
                {
                  forge: await forge.inspect(),
                  operations: bridge.operations,
                  errors: bridge.failureMessages(),
                  requests: forge.rest.requests,
                },
                null,
                2,
              ),
            );
            throw error;
          } finally {
            await forge.close();
          }
        },
      );
    });
  }
});
