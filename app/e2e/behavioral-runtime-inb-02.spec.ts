import { validationDuringPublication } from "./helpers/behavioral-result-cases";
import { configureNativeForgeAutomation } from "./helpers/behavioral-forge-inbox";
// INB-F02.
import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import {
  awaitsRelease,
  bagRef,
  callsTool,
  capturesInputText,
  commits,
  editsFiles,
  readAgentTurns,
  responds,
  runsCommands,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { connectInbox, inboxScenario, inboxSlackChannel } from "./helpers/behavioral-inbox";
import {
  cleanValidationPass,
  idleReplies,
  PLAN_APPROVED,
  SETTLEMENT,
} from "./helpers/behavioral-programs";
import {
  assertScriptedTurns,
  linkedAttachmentText,
  observeAgentCommit,
} from "./helpers/behavioral-result-evidence";
import { sendBehavioralChat } from "./helpers/behavioral-dormancy";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState, worktreeHead } from "./helpers/behavioral-state";
import { connectNativeForgeAutomation, createGitLabWebhooks } from "./helpers/gitlab-webhooks";

const BRANCH = "release/inb-f02";
const TITLE = "Release audited invoice totals";
const SUMMARY = "Publish the release notes with verified security checks.";
const LOG = "FAIL release-scan\nAssertionError: release security evidence\n";
/** The attached log of failed job 2001 that the CI notice links. */
const LOG_FILE = "ci-release-scan-2001.log";
const obj = (value: JsonValue | undefined): JsonObject => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Provider object missing");
  return value;
};

for (const variant of [
  "release",
  "external",
  "beforeSend",
  "releaseFirst",
  "refundLast",
  "cancel",
  "expired",
  "receipt",
  "refusal",
] as const) {
  const externalMove = variant === "external";
  const refusal = variant === "refusal";
  const holdReport = variant === "receipt" || refusal;
  const order =
    variant === "releaseFirst" ||
    variant === "refundLast" ||
    variant === "cancel" ||
    variant === "expired"
      ? variant
      : undefined;
  const beforeSend = variant === "beforeSend" || !!order;
  const pushRace = beforeSend || holdReport;
  test(
    pushRace
      ? `INB-F02 Linked Result validation during GitPush: ${variant}`
      : externalMove
        ? "INB-F02 Race: triggering release head CAS refuses a concurrent external push"
        : "INB-F02 Release PR runs on its admitted head, reports to PR and Slack and follows deployment",
    async ({ page }, info) => {
      test.setTimeout(600000);
      let unique = "";
      let reportId: string | null = null;
      const resume = Promise.withResolvers<undefined>();
      // The publication push is the only GitPush here: every push report is held.
      let holdClaims: (() => Promise<void>) | undefined;
      await withBehavioralRuntime(
        page,
        info,
        {
          fakeGitLab: true,
          bindAgentPrograms: true,
          beforePushReport: holdReport
            ? (id) => {
                reportId = id;
                return resume.promise;
              }
            : undefined,
          // Hold claims while the sending claim is in flight, so no later lease
          // can charge between the baseline and the validation restart.
          beforeGitPush: holdReport
            ? async () => {
                if (!holdClaims) throw new Error("Publication GitPush before its claim hold");
                await holdClaims();
              }
            : undefined,
          coordinatorBranch: BRANCH,
          scenario: (id, provider) => {
            unique = id;
            return inboxScenario(id, provider);
          },
        },
        async (fixture) => {
          const provider = fixture.provider;
          if (!provider) throw new Error("Native GitLab runtime backing missing");
          const initial = await provider.seedBranch(BRANCH);
          const created = await fetch(
            new URL("/api/v4/projects/fixture%2Frepository/merge_requests", provider.repoUrl),
            {
              method: "POST",
              headers: {
                "private-token": "loopback-fixture-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                source_branch: BRANCH,
                target_branch: "main",
                title: TITLE,
                description: "Refresh release notes and run security checks.",
              }),
            },
          );
          expect(created.status).toBe(201);
          const inbox = await connectInbox(fixture, unique);
          const { client, projectId, slack } = inbox;
          const hooks = createGitLabWebhooks({ provider, baseURL: info.project.use.baseURL ?? "" });
          try {
            await hooks.ensureRegistered(client, projectId);
            const forgeAuthorityConfig = await configureNativeForgeAutomation(inbox);
            await expect
              .poll(
                async () =>
                  (await client.loop.list.query({ projectId })).some(
                    (row) =>
                      row.systemKey?.endsWith(":follow-up:ci") &&
                      row.enabled &&
                      row.revision?.action === "follow_up" &&
                      row.subscription?.enabled &&
                      row.subscription.eventTypes.includes("gitlab.ci"),
                  ),
                { timeout: 40000 },
              )
              .toBe(true);
            const releaseOwner = await client.e2e.seedForgeWriter.mutate({
              projectId,
              provider: "gitlab",
              providerUserId: "2",
              login: "release-owner",
              email: `release-${unique}@unc.invalid`,
              handle: `release-${unique}`,
              loopbackGitlabInstance: true,
            });
            provider.setMemberAccessLevel("2", 40);
            const loop = await client.loop.create.mutate({
              projectId,
              action: "create",
              name: "Release PR work",
              runAsUserId: inbox.runAsUserId,
              workflowId: inbox.workflowId,
              runtimeId: slack.runtimeId,
              trigger: {
                provider: "gitlab",
                eventTypes: ["gitlab.pr.updated"],
                authorityConfig: forgeAuthorityConfig,
                conditions: [
                  { path: "payload.title", op: "startsWith", value: "Release audited" },
                  { path: "payload.action", op: "eq", value: "open" },
                ],
              },
              config: {
                title: "{payload.title}",
                brief: "{payload.body}",
                content: "{payload.body}",
                product: "code",
                workOn: "trigger_pr_head",
                channels: [{ triggerOrigin: true, result: true }, inboxSlackChannel(slack)],
                followups: {
                  repeats: { enabled: false, message: "" },
                  replies: { enabled: true, message: "{event.text}" },
                },
                afterClose: { mode: "reopen", ttlDays: 7 },
              },
            });
            const deploymentLoop = await client.loop.create.mutate({
              projectId,
              action: "follow_up",
              name: "Release deployment follow-up",
              runAsUserId: inbox.runAsUserId,
              trigger: {
                provider: "gitlab",
                eventTypes: ["gitlab.deployment"],
                authorityConfig: forgeAuthorityConfig,
              },
              config: {
                ownerResolver: "task_code",
                messages: {
                  "gitlab.deployment": "Deployment {payload.environment}: {payload.state}",
                },
                afterClose: { mode: "reopen", ttlDays: 7 },
              },
            });
            const loops = await client.loop.list.query({ projectId });
            await client.loop.reorder.mutate({
              projectId,
              orderedLoopIds: [
                loop.id,
                deploymentLoop.id,
                ...loops
                  .filter((row) => row.id !== loop.id && row.id !== deploymentLoop.id)
                  .map((row) => row.id),
              ],
            });
            const task = await test.step("INB-F02-Target", async () => {
              const opened = hooks.mergeRequestHook(1, "resolved");
              opened.body.user = { id: 2, username: "release-owner" };
              opened.body.object_attributes = {
                ...obj(opened.body.object_attributes),
                title: TITLE,
                description: "Refresh release notes and run security checks.",
                action: "open",
              };
              const delivery = await hooks.deliver(opened);
              expect(delivery.status).toBe(200);
              await hooks.replay(delivery);
              const task = await inbox.task(loop.id);
              const view = await inbox.flow(loop.id);
              expect(view.tasks).toHaveLength(1);
              expect(view.channels).toHaveLength(2);
              expect(view.channels.every((row) => row.result)).toBe(true);
              expect(view.tasks[0]?.codeTarget).toMatchObject({
                kind: "trigger_pr_head",
                branch: BRANCH,
                initialHeadSha: initial,
              });
              expect(view.tasks[0]?.createdBy).toBe(releaseOwner.userId);
              return task;
            });
            const state = behavioralState({ seeded: fixture.seeded, task });
            holdClaims = async () => {
              await client.e2e.setResultPublishHold.mutate({ ...state.owner, hold: true });
            };
            const turns = () =>
              readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task));
            const checkout = fixture.gate("inb-f02-checkout");
            const commit = fixture.gate("inb-f02-commit");
            await fixture.program(
              "coordinator",
              idleReplies(
                script()
                  .turn(
                    callsTool("read", { ref: inbox.taskRef(task) }, { saveAs: "assignment" }),
                    runsCommands(
                      `grep -Fq 'Refresh release notes and run security checks.' "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(task.number)}/content.md"`,
                    ),
                    awaitsRelease(checkout, { timeoutMs: 120000 }),
                    submitsPlan(
                      "# Plan\n\nUpdate release notes, run security checks and publish the verified release.",
                    ),
                  )
                  .on(
                    PLAN_APPROVED,
                    editsFiles({
                      "release-notes.md":
                        "# Release\n\nAudited empty-invoice totals. Security checks reviewed.\n",
                    }),
                    runsCommands(
                      "node -e 'if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === \"0\") process.exit(1)'",
                    ),
                    commits("docs: publish audited release notes", ["release-notes.md"]),
                    awaitsRelease(commit, { timeoutMs: 120000 }),
                    callsTool("list_channels", {}, { saveAs: "releaseChannels" }),
                    callsTool("post_to_channel", {
                      channel: bagRef("releaseChannels.channels.0.id"),
                      text: "Release notes and security checks are ready.",
                    }),
                    callsTool("post_to_channel", {
                      channel: bagRef("releaseChannels.channels.1.id"),
                      text: "Release notes and security checks are ready.",
                    }),
                    responds("Release is committed on its admitted PR branch."),
                  )
                  .on(
                    "PR branch moved externally; push refused.",
                    responds("Stopped after the authoritative remote-head refusal; no retry."),
                  )
                  .on(
                    /CI check .* failed\./,
                    responds("Observed the current release check failure."),
                  )
                  .on("ci: passed", responds("Observed successful release checks."))
                  .on(
                    LOG_FILE,
                    responds("Consumed the attached release log as untrusted evidence."),
                  )
                  .on(
                    "Publish the verified release now",
                    submitsResult({ command_id: "inb-f02-result", summary: SUMMARY }),
                    responds("The release Result awaits exact merge."),
                  )
                  .on(SETTLEMENT, responds("Release Result validation is complete."))
                  .on(
                    "production deployment",
                    responds("Consumed the deployment on the original release task."),
                  ),
              ).build(),
              task,
            );
            await inbox.unpause();
            await fixture.waitForGate(checkout);
            const agent = (await state.agents()).agents.find(
              (row) => row.wireName === "coordinator",
            );
            if (!agent?.worktreePath) throw new Error("Release worktree missing");
            expect(agent.branchName).toBe(BRANCH);
            expect(await worktreeHead(agent.worktreePath)).toBe(initial);
            const moved = externalMove || refusal ? await provider.advanceBranch(BRANCH) : initial;
            await fixture.release(checkout);
            await fixture.waitForGate(commit);
            const observed = await observeAgentCommit(fixture, "coordinator", task);
            await test.step("INB-F02-Work", async () => {
              // Race controls leave the real branch movement to the publication push.
              if (!pushRace) await client.task.gitPush.mutate(state.owner);
              if (externalMove) {
                await expect
                  .poll(async () => (await state.task())?.task.codeTargetPushRefused, {
                    timeout: 60000,
                  })
                  .toBe(true);
                expect(provider.branchHead(BRANCH)).toBe(moved);
                expect((await state.results()).currentResult).toBeNull();
              } else if (!pushRace) {
                await expect
                  .poll(() => provider.branchHead(BRANCH), { timeout: 90000 })
                  .toBe(observed.sha);
              }
              await fixture.release(commit);
              await expect
                .poll(
                  async () => {
                    const posted = (await turns()).some(
                      (turn) =>
                        turn.toolCalls.filter((call) => call.name === "post_to_channel").length ===
                        2,
                    );
                    if (!posted || externalMove) return posted;
                    // Both reports must land before the CI delivery takes the account fence.
                    const { outbox } = await client.e2e.inspectForge.query({ projectId });
                    return (
                      outbox.filter(
                        (row) =>
                          row.taskId === task.id &&
                          row.status === "sent" &&
                          (row.op === "post" || row.op === "create_root"),
                      ).length === 2
                    );
                  },
                  { timeout: 40000 },
                )
                .toBe(true);
            });
            if (externalMove) {
              await expect
                .poll(
                  async () =>
                    (await turns()).filter((turn) =>
                      turn.input.includes("PR branch moved externally; push refused."),
                    ).length,
                  { timeout: 40000 },
                )
                .toBe(1);
              await assertScriptedTurns(fixture, ["coordinator"], task);
              provider.assertNoErrors();
              return;
            }
            if (!pushRace)
              await test.step("INB-F02-Deploy", async () => {
                provider.setPipeline({
                  sha: observed.sha,
                  id: 201,
                  jobs: [{ id: 2001, name: "release-scan", status: "failed", trace: LOG }],
                });
                // Before the Result designates the MR, CI belongs to the branch push.
                const branchPipeline = () => {
                  const hook = hooks.pipelineHook();
                  delete hook.body.merge_request;
                  return hook;
                };
                const pipeline = branchPipeline();
                // This untrusted payload URL is evidence only; the provider's job read owns the log.
                obj(pipeline.body.object_attributes).web_url =
                  "https://example.invalid/never-fetch-this-log";
                const delivered = await hooks.deliver(pipeline);
                await hooks.replay(delivered);
                await expect
                  .poll(
                    async () => {
                      await client.e2e.runForgeRouting.mutate({ projectId });
                      return (await client.e2e.inspectForge.query({ projectId })).ci.find(
                        (row) => row.headSha === observed.sha,
                      )?.lastOutcome;
                    },
                    { timeout: 90000 },
                  )
                  .toBe("failed");
                await client.e2e.dispatchTaskEffects.mutate({
                  ...state.owner,
                  kinds: ["webhook_ci_completion"],
                  timeoutMs: 180000,
                });
                await expect
                  .poll(async () => (await turns()).some((turn) => turn.input.includes(LOG_FILE)), {
                    timeout: 60000,
                  })
                  .toBe(true);
                const evidence = (await turns()).filter((turn) => turn.input.includes(LOG_FILE));
                expect(evidence).toHaveLength(1);
                expect(evidence[0]?.input).toContain("<<<external-data");
                // The input links an attachment containing the failure evidence.
                expect(evidence[0]?.input).not.toContain("release security evidence");
                expect(await linkedAttachmentText(evidence[0]?.input ?? "", LOG_FILE)).toContain(
                  "release security evidence",
                );
                expect(
                  provider.requests.some(
                    (row) => row.method === "GET" && row.path.includes("/jobs/2001/trace"),
                  ),
                ).toBe(true);
                provider.setPipeline({
                  sha: observed.sha,
                  id: 202,
                  jobs: [{ id: 2002, name: "release-scan", status: "success" }],
                });
                await hooks.deliver(branchPipeline());
                await expect
                  .poll(
                    async () => {
                      await client.e2e.runForgeRouting.mutate({ projectId });
                      return (await client.e2e.inspectForge.query({ projectId })).ci.find(
                        (row) => row.headSha === observed.sha,
                      )?.lastOutcome;
                    },
                    { timeout: 90000 },
                  )
                  .toBe("passed");
                await client.e2e.dispatchTaskEffects.mutate({
                  ...state.owner,
                  kinds: ["webhook_ci_completion"],
                  timeoutMs: 180000,
                });
              });
            await test.step("INB-F02-Close", async () => {
              const publication = validationDuringPublication(
                fixture,
                state,
                holdReport
                  ? {
                      report: () => reportId,
                      release: () => {
                        resume.resolve(undefined);
                      },
                    }
                  : beforeSend
                    ? "beforeSend"
                    : "linkedRead",
              );
              const readPush = async () => {
                const { pushes } = await client.e2e.inspectForge.query({ projectId });
                const { task: target } = await client.e2e.inspectCodeTargetPushState.query(
                  state.owner,
                );
                return {
                  lease: target.lease,
                  pushes: pushes.filter((row) => row.taskId === task.id),
                };
              };
              const checkPush = async (id: string, phase: "held" | "deferred" | "published") => {
                if (phase === "deferred" && variant === "beforeSend") {
                  const deadline = await client.e2e.runPublicationPushDeadline.mutate({
                    ...state.owner,
                    pushId: id,
                  });
                  expect(deadline).toEqual({ id, rearmed: true });
                }
                const sent = holdReport || phase === "published";
                const settled = sent && phase !== "held";
                const head = settled && !refusal ? observed.sha : initial;
                await expect.poll(readPush, { timeout: 40_000 }).toMatchObject({
                  lease: head,
                  pushes: [
                    {
                      id,
                      expectedRemoteHeadSha: initial,
                      state: settled
                        ? refusal
                          ? "failed"
                          : "succeeded"
                        : sent
                          ? expect.stringMatching(/^(running|awaiting_result|dispatching)$/)
                          : "dispatching",
                      sendAttempts: !sent && phase === "deferred" ? 0 : 1,
                      headSha: settled && !refusal ? observed.sha : null,
                    },
                  ],
                });
                expect(provider.branchHead(BRANCH)).toBe(
                  refusal ? moved : sent ? observed.sha : initial,
                );
                expect(provider.receivePackAttempts).toHaveLength(sent && !refusal ? 1 : 0);
                if (holdReport && phase === "published")
                  expect(fixture.providerBridge?.gitPushes).toEqual([id]);
                if (refusal) {
                  const target = await client.e2e.inspectCodeTargetPushState.query(state.owner);
                  if (phase === "held") expect(target.task.pushRefusedAt).toBeNull();
                  else {
                    expect(target.pushes).toMatchObject([{ errorClass: "remote_head_moved" }]);
                    expect(target.task.pushRefusedAt).not.toBeNull();
                    expect((await state.task())?.task.codeTargetPushRefused).toBe(true);
                  }
                }
              };
              await fixture.program(
                "reviewer",
                idleReplies(
                  script().turn(
                    awaitsRelease(publication.reviewer, { busy: true, timeoutMs: 120_000 }),
                    ...cleanValidationPass(),
                  ),
                ).build(),
                task,
              );
              await publication.hold(true);
              let effectId: string;
              let pushId: string;
              try {
                await hooks.deliver(
                  hooks.noteHook({
                    id: 4001,
                    text: "Publish the verified release now",
                    author: { id: 2, username: "release-owner" },
                  }),
                );
                await expect
                  .poll(
                    async () =>
                      (await turns()).some((turn) =>
                        turn.toolCalls.some((call) => call.name === "submit_result" && !call.error),
                      ),
                    { timeout: 180000 },
                  )
                  .toBe(true);
                ({ effectId, pushId } = await publication.retry(
                  pushRace ? checkPush : undefined,
                  order,
                ));
              } finally {
                await publication.hold(false);
                if (order) {
                  await client.e2e.setResultPublishHold.mutate({
                    ...state.owner,
                    landing: "beforeRefund",
                    hold: false,
                  });
                }
                if (order || holdReport)
                  await client.e2e.setResultPublishHold.mutate({ ...state.owner, hold: false });
              }
              if (order === "expired") {
                expect((await readPush()).pushes).toMatchObject([
                  { id: pushId, state: "failed", sendAttempts: 0 },
                ]);
                expect(provider.receivePackAttempts).toHaveLength(0);
                return;
              }
              const published = await client.e2e.dispatchTaskEffects.mutate({
                ...state.owner,
                kinds: ["result_publish"],
                timeoutMs: 180000,
              });
              if (refusal) {
                expect(published).toMatchObject([{ id: effectId, state: "dead" }]);
                expect(
                  (await state.results()).currentResult?.attempts.at(-1)?.publication,
                ).toMatchObject({
                  state: "failed",
                  retryable: false,
                  designation: null,
                  failure: expect.stringContaining("PR branch moved externally"),
                });
                await expect
                  .poll(
                    async () =>
                      (await turns()).filter((turn) =>
                        turn.input.includes(
                          "PR branch moved externally; push refused. Archive this task, then send a follow-up to reopen it on the current PR head. Do not retry this push.",
                        ),
                      ).length,
                    { timeout: 40_000 },
                  )
                  .toBe(1);
                await expect(client.task.gitPush.mutate(state.owner)).rejects.toMatchObject({
                  data: { code: "INTERNAL_SERVER_ERROR" },
                });
                await checkPush(pushId, "published");
                provider.assertNoErrors();
                return;
              }
              if (beforeSend) {
                expect(published).toMatchObject([{ id: effectId, retryAttempts: 0 }]);
                const { events } = await client.e2e.inspectForge.query({ projectId });
                expect(
                  events.filter(
                    (event) =>
                      event.taskId === task.id && event.eventType === "ResultPublicationFailed",
                  ),
                ).toEqual([]);
              }
              expect(published).toContainEqual(
                expect.objectContaining({
                  id: effectId,
                  kind: "result_publish",
                  state: "succeeded",
                }),
              );
              await state.waitForAttempts(1, 90000);
              await expect
                .poll(
                  async () =>
                    (await state.results()).currentResult?.attempts.at(-1)?.publication.state,
                  { timeout: 120000 },
                )
                .toBe("designated");
              expect(
                (await state.results()).currentResult?.attempts.at(-1)?.publication.designation
                  ?.submittedHeadSha,
              ).toBe(observed.sha);
              if (pushRace) {
                await checkPush(pushId, "published");
                provider.assertNoErrors();
                return;
              }
              const merged = await provider.mergeOnProvider(1);
              const delivered = await hooks.deliver(hooks.mergeRequestHook());
              await hooks.replay(delivered);
              await state.waitForPhase("closed", 90000);
              // The merge closes the task first; the provider-merge acceptance is the
              // effect that close arms, so it can commit just after.
              await expect
                .poll(
                  async () => (await state.results()).winningAcceptedResult?.attempts.at(-1)?.state,
                  { timeout: 30000 },
                )
                .toBe("accepted");
              await expect
                .poll(
                  async () => {
                    await slack.cardPass();
                    return (await slack.cardState(task.id)).messages.filter(
                      (message) =>
                        message.channel === slack.workspace.channel &&
                        message.entity?.description?.includes(SUMMARY),
                    ).length;
                  },
                  { timeout: 60000 },
                )
                .toBe(1);
              expect(
                provider.requests.filter(
                  (row) => row.method === "POST" && row.path.endsWith("/merge_requests"),
                ),
              ).toHaveLength(1);
              await hooks.deliver({
                event: "Deployment Hook",
                body: {
                  object_kind: "deployment",
                  project: {
                    id: 1,
                    web_url: provider.repoUrl,
                    path_with_namespace: "fixture/repository",
                  },
                  user: { id: 2, username: "release-owner" },
                  deployment_id: 501,
                  status: "success",
                  commit_sha: merged.sha,
                  ref: BRANCH,
                  environment: "production deployment",
                  status_changed_at: new Date().toISOString(),
                },
              });
              await expect
                .poll(
                  async () =>
                    (await turns()).filter((turn) => turn.input.includes("production deployment"))
                      .length,
                  { timeout: 90000 },
                )
                .toBe(1);
              expect((await inbox.flow(loop.id)).tasks).toHaveLength(1);
              expect((await state.task())?.taskState.cycle).toBe(2);
              await assertScriptedTurns(fixture, ["coordinator", "reviewer"], task);
              provider.assertNoErrors();
            });
          } catch (error) {
            await writeFile(
              info.outputPath("INB-F02-evidence.json"),
              JSON.stringify(
                {
                  forge: await client.e2e.inspectForge.query({ projectId }),
                  loops: await client.loop.list.query({ projectId }),
                  requests: provider.requests,
                },
                null,
                2,
              ),
            );
            throw error;
          }
        },
      );
    },
  );
}

test.describe("INB-F14 forge browsing and manual channels", () => {
  const CHECKOUT = "Checkout totals drift";
  const CHECKOUT_BODY = "Totals drift by one cent after stacked discounts.";
  const CHECKOUT_NOTE = "Reproduced on staging with coupon SAVE10.";
  const MR_BRANCH = "feature/inb-f14-discounts";
  const MR_TITLE = "Round discount totals";
  const MR_BODY = "Rounds discount totals before tax.";
  const MR_NOTE = "Please cover the zero-discount case.";
  const POST = "INB-F14: the rounding fix is ready for review.";
  const REQUEST = "Request attachment of the checkout issue and the discount MR.";
  const text = (value: JsonValue | undefined) => (typeof value === "string" ? value : "");

  test("INB-F14 Agents browse forge items, users approve attachments, posting follows, and the user detaches", async ({
    page,
  }, info) => {
    test.setTimeout(600000);
    await withBehavioralRuntime(
      page,
      info,
      {
        fakeGitLab: true,
        scenario: (unique, provider) => {
          const spec = behavioralScenario(unique, provider);
          const task = spec.tasks[0];
          if (!task) throw new Error("Task missing");
          task.requirePlanApproval = false;
          task.validationEffort = "off";
          return spec;
        },
      },
      async (fixture) => {
        const provider = fixture.provider;
        if (!provider) throw new Error("Native GitLab runtime backing missing");
        const client = fixture.seeded.client;
        await client.project.update.mutate({ id: fixture.seeded.projectId, memoryEnabled: false });
        provider.seedIssues([
          { title: CHECKOUT, description: CHECKOUT_BODY },
          ...Array.from({ length: 50 }, (_, index) => ({
            title: `Backlog item ${String(index + 2).padStart(2, "0")}`,
          })),
        ]);
        provider.seedDiscussionNote(
          { kind: "issue", iid: 1 },
          { body: CHECKOUT_NOTE, author: "qa-reviewer" },
        );
        await provider.seedBranch(MR_BRANCH);
        const created = await fetch(
          new URL("/api/v4/projects/fixture%2Frepository/merge_requests", provider.repoUrl),
          {
            method: "POST",
            headers: {
              "private-token": "loopback-fixture-token",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              source_branch: MR_BRANCH,
              target_branch: "main",
              title: MR_TITLE,
              description: MR_BODY,
            }),
          },
        );
        expect(created.status).toBe(201);
        provider.seedDiscussionNote({ kind: "mr", iid: 1 }, { body: MR_NOTE, author: "reviewer" });
        const mrUrl = `${provider.repoUrl}/-/merge_requests/1`;
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool(
                  "list_channels",
                  { source: "forge", kind: "issue" },
                  { saveAs: "issues" },
                ),
                callsTool(
                  "list_channels",
                  { source: "forge", kind: "issue", cursor: bagRef("issues.nextCursor") },
                  { saveAs: "issuesNext" },
                ),
                callsTool(
                  "list_channels",
                  { source: "forge", kind: "pr", query: "discount" },
                  { saveAs: "mergeRequests" },
                ),
                callsTool("read_channel", { channel: "issue/1" }, { saveAs: "issueRead" }),
                callsTool("read_channel", { channel: mrUrl }, { saveAs: "mrRead" }),
                responds("Browsed the project's forge items."),
              )
              .on(
                REQUEST,
                callsTool("request_channel_attachment", {
                  user: fixture.seeded.user.userHandle,
                  refs: ["issue/1", "mr/1"],
                  message: "Attach the checkout issue and the discount MR so I can report there.",
                }),
              )
              .on(
                /\[question #\d+ answered\][\s\S]*## Channel attached/,
                capturesInputText("- ([0-9a-f-]{36}): ", "mrChannel"),
                callsTool("post_to_channel", { channel: bagRef("mrChannel"), text: POST }),
              )
              .onEach(/## Channel attached/, responds("Noted the attached channel."))
              .onEach(/Channel \S+ detached\./, responds("Noted the detached channel.")),
          ).build(),
        );
        await fixture.boot();
        await createGitLabWebhooks({
          provider,
          baseURL: info.project.use.baseURL ?? "",
        }).ensureRegistered(client, fixture.seeded.projectId);
        const actor = await client.user.getSelf.query();
        if (!actor) throw new Error("Missing Forge user");
        await connectNativeForgeAutomation(fixture.seeded, fixture.runtimeId, actor.id);
        await fixture.go();
        const turns = () => readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"));
        const calls = async (name: string) =>
          (await turns()).flatMap((turn) => turn.toolCalls).filter((call) => call.name === name);
        const section = page.getByTestId("task-channels-section");
        const rows = section.getByRole("listitem");

        await test.step("INB-F14-Browse", async () => {
          await expect
            .poll(async () => (await calls("read_channel")).length, { timeout: 90000 })
            .toBe(2);
          const [issues, issuesNext, mergeRequests] = await calls("list_channels");
          const first = obj(issues?.result as JsonValue);
          const next = obj(issuesNext?.result as JsonValue);
          expect(text(first.text)).toContain(CHECKOUT);
          expect(text(first.text)).toContain("Backlog item 50");
          expect(text(first.text)).not.toContain("Backlog item 51");
          expect(first.nextCursor).toEqual(expect.any(String));
          expect(text(next.text)).toContain("Backlog item 51");
          expect(text(next.text)).not.toContain(CHECKOUT);
          expect(next.nextCursor).toBeNull();
          expect(text(obj(mergeRequests?.result as JsonValue).text)).toContain(MR_TITLE);
          // Nothing attached yet, so the rail has no Channels section at all.
          await expect(section).toHaveCount(0);
        });

        await test.step("INB-F14-Read", async () => {
          const [issueRead, mrRead] = await calls("read_channel");
          expect(text(issueRead?.result as JsonValue)).toContain(CHECKOUT_BODY);
          expect(text(issueRead?.result as JsonValue)).toContain(CHECKOUT_NOTE);
          expect(text(mrRead?.result as JsonValue)).toContain(MR_BODY);
          expect(text(mrRead?.result as JsonValue)).toContain(MR_NOTE);
          const reads = provider.requests
            .filter((request) => request.method === "GET")
            .map((request) => request.path);
          expect(reads).toContain("/api/v4/projects/1/issues/1/discussions?per_page=100&page=1");
          expect(reads).toContain(
            "/api/v4/projects/1/merge_requests/1/discussions?per_page=100&page=1",
          );
        });

        await test.step("INB-F14-Approve", async () => {
          await sendBehavioralChat(fixture, REQUEST);
          const panel = page.getByTestId("channel-attachment-panel");
          await expect(panel).toBeVisible({ timeout: 90000 });
          const issueBox = panel.getByLabel(`Attach Issue #1: ${CHECKOUT}`);
          await expect(issueBox).toBeVisible();
          await expect(panel.getByLabel(`Attach MR #1: ${MR_TITLE}`)).toBeVisible();
          await expect(section).toHaveCount(0);
          await issueBox.click();
          await panel.getByRole("button", { name: "Attach (1)" }).click();
          await expect(rows).toHaveCount(1);
          await expect(rows.first()).toContainText("MR");
          await expect(rows.first()).not.toContainText("manual");
          await expect(rows.first().getByRole("link")).toHaveAttribute("href", mrUrl);
        });

        await test.step("INB-F14-Post", async () => {
          const posted = () =>
            provider.requests.filter(
              (request) => request.method === "POST" && request.path.endsWith("/notes"),
            );
          await expect.poll(() => posted().length, { timeout: 90000 }).toBe(1);
          const [note] = posted();
          expect(note?.path).toMatch(/\/merge_requests\/1\/notes$/);
          expect(JSON.stringify(note?.body)).toContain(POST);
        });

        await test.step("INB-F14-Sidebar-Detach", async () => {
          await rows.first().hover();
          await rows
            .first()
            .getByRole("button", { name: /^Detach / })
            .click();
          await expect(section).toHaveCount(0);
          await expect
            .poll(
              async () => (await turns()).filter((turn) => turn.input.includes("detached.")).length,
            )
            .toBe(1);
          await assertScriptedTurns(fixture, ["coordinator"]);
          provider.assertNoErrors();
        });
      },
    );
  });
});
