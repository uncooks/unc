// INB-F07.
import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import {
  awaitsRelease,
  bagRef,
  callsTool,
  commits,
  editsFiles,
  readAgentTurns,
  responds,
  runsCommands,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { connectForgeInbox, configureForgeChecks } from "./helpers/behavioral-forge-inbox";
import { inboxScenario, inboxSlackChannel, webhookLoop } from "./helpers/behavioral-inbox";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { assertScriptedTurns, observeAgentCommit } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const obj = (value: JsonValue | undefined): JsonObject => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Provider object missing");
  return value;
};
const DISCOVERY = "Automatically published audit PR";
const OFFLINE =
  "Please keep the account audit trail.\n\nThis second paragraph is part of the same authored review.";
const SUMMARY = "Record the audit trail on the ordinary task's actual pushed branch.";
const PLAN = "# Plan\n\nImplement the account audit trail and verify its remote checks.";

test("INB-F07 Ordinary publication leaves its PR unattached until addressed, retains frozen offline replies and recovers authoritative CI", async ({
  page,
  request,
}, info) => {
  test.setTimeout(600000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      providerBridge: true,
      bindAgentPrograms: true,
      scenario: (id, provider) => {
        unique = id;
        return inboxScenario(id, provider, true);
      },
    },
    async (fixture) => {
      const { inbox, forge, provider, bridge } = await connectForgeInbox(
        fixture,
        unique,
        info.project.use.baseURL ?? "",
      );
      const { client, projectId, slack } = inbox;
      let diagnosticState: ReturnType<typeof behavioralState> | undefined;
      let admittedTaskId: string | null = null;
      try {
        configureForgeChecks(forge, "success", 1);
        const loop = await webhookLoop(inbox, {
          name: "Ordinary audit task",
          sample: { audit: "record account change" },
          config: {
            title: "Record account audit",
            brief: "Audit record account change",
            content: "Implement an auditable account update.",
            product: "code",
            channels: [inboxSlackChannel(slack)],
          },
        });
        expect(
          (await loop.post(request, "ordinary-audit", { audit: "record account change" })).status(),
        ).toBe(202);
        const task = await inbox.task(loop.id);
        admittedTaskId = task.id;
        const state = behavioralState({ seeded: fixture.seeded, task });
        diagnosticState = state;
        expect((await inbox.flow(loop.id)).tasks[0]?.codeTarget).toBeNull();
        const turns = () =>
          readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task));
        const committed = fixture.gate("inb-f07-commit");
        const publish = fixture.gate("inb-f07-publish");
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool("read", { ref: inbox.taskRef(task) }, { saveAs: "assignment" }),
                runsCommands(
                  `grep -Fq 'record account change' "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(task.number)}/brief.md"`,
                ),
                submitsPlan(PLAN),
              )
              .on(
                PLAN_APPROVED,
                editsFiles({
                  "src/account-audit.ts":
                    "export const auditAccount = (id: string) => ({ id, audited: true });\n",
                }),
                commits("feat: record account audit", ["src/account-audit.ts"]),
                awaitsRelease(committed, { timeoutMs: 120000 }),
                responds("Audit commit awaits remote discovery."),
              )
              .on(
                DISCOVERY,
                callsTool("list_channels", {}, { saveAs: "discovered" }),
                callsTool("post_to_channel", {
                  channel: bagRef("discovered.channels.0.id"),
                  text: "Audit PR belongs to this task.",
                }),
                callsTool("post_to_channel", {
                  channel: bagRef("discovered.channels.1.id"),
                  text: "Audit PR belongs to this task.",
                }),
                responds("Consumed the actual PR discovery."),
              )
              .on(OFFLINE, responds("Consumed the complete offline review using the frozen claim."))
              .on(/^continue$/, responds("Resumed the interrupted audit turn."))
              .on(
                /CI check .* failed\./,
                responds("Observed authoritative current-head CI failure before any Result."),
              )
              .on(
                // The CI notice links the failed job's attached log.
                "ci-tests-201.log",
                responds("Consumed the attached provider-fetched failure log."),
              )
              .on(/^$/, responds("Observed the PR lifecycle update with no authored body."))
              .on(PLAN, responds("Observed the PR lifecycle with its original authored Plan."))
              .on(
                SUMMARY,
                responds("Observed the provider PR lifecycle with its actual published body."),
              )
              .on("ci: passed", responds("Observed successful current-head audit checks."))
              .on(
                "Publish the audit Result now",
                awaitsRelease(publish, { timeoutMs: 120000 }),
                submitsResult({ command_id: "inb-f07-result", summary: SUMMARY }),
                responds("Audit Result published through repository preflight."),
              ),
          ).build(),
          task,
        );
        await inbox.unpause();
        await fixture.waitForGate(committed);
        const observed = await observeAgentCommit(fixture, "coordinator", task);
        await client.task.gitPush.mutate(state.owner);
        await expect
          .poll(() => provider.branchHead(fixture.branch("coordinator", task)), { timeout: 90000 })
          .toBe(observed.sha);
        await fixture.release(committed);
        await test.step("INB-F07-Automatic-publication", async () => {
          await expect.poll(() => forge.rest.getPullRequests().length, { timeout: 90000 }).toBe(1);
          const push = forge.push();
          push.ref = "refs/heads/" + fixture.branch("coordinator", task);
          push.after = observed.sha;
          expect((await forge.deliver("push", push)).status).toBe(200);
          await forge.route();
          const own = await forge.inspect();
          expect(own.tasks).toHaveLength(1);
          expect(
            (await forge.inspect()).channels.filter((row) => row.provider === "github"),
          ).toEqual([]);
          expect(forge.rest.comments).toEqual([]);
          const pr = forge.pr();
          pr.action = "opened";
          const delivered = await forge.deliver("pull_request", pr);
          expect(delivered.status).toBe(200);
          await forge.route();
          expect(
            (await forge.inspect()).channels.filter((row) => row.provider === "github"),
          ).toEqual([]);
          expect((await turns()).filter((turn) => turn.input.includes(DISCOVERY))).toEqual([]);
          const candidates = await client.loop.list.query({ projectId: projectId });
          await client.loop.reorder.mutate({
            projectId: projectId,
            orderedLoopIds: [
              ...candidates.filter((row) => row.action === "follow_up").map((row) => row.id),
              ...candidates.filter((row) => row.action !== "follow_up").map((row) => row.id),
            ],
          });
          const addressed = forge.prComment("@unc " + DISCOVERY);
          obj(addressed.comment).id = 9000;
          expect((await forge.deliver("issue_comment", addressed)).status).toBe(200);
          await expect
            .poll(
              async () => (await turns()).filter((turn) => turn.input.includes(DISCOVERY)).length,
              { timeout: 60000 },
            )
            .toBe(1);
          const view = await forge.inspect();
          expect(view.tasks).toHaveLength(1);
          // route() wakes workers; the addressed delivery follows the push and PR echo.
          const echo = view.inbox.find(
            (row) => row.eventType === "github.push" && obj(row.payload).headSha === observed.sha,
          );
          expect(echo).toBeDefined();
          expect(view.deliveries.find((row) => row.inboxId === echo?.id)).toMatchObject({
            reason: "self_activity",
            decision: "ignored",
          });
          expect(view.channels.filter((row) => row.provider === "github")).toEqual([
            expect.objectContaining({
              kind: "pr_comment",
              targetNumber: 1,
              status: "active",
              result: true,
            }),
          ]);
          const followed = view.deliveries.find(
            (row) => row.taskId === task.id && row.decision === "followup",
          );
          expect(followed?.loopId).toBeTruthy();
          expect(
            (await client.loop.listEvents.query({ loopId: followed?.loopId ?? "" })).events.some(
              (row) => row.taskId === task.id && row.decision === "followup",
            ),
          ).toBe(true);
          await expect
            .poll(
              async () => {
                // Finish the initial head observation before disconnecting
                // the only reader for the offline-reply exercise.
                const ci = (await forge.inspect()).ci.find((row) => row.headSha === observed.sha);
                return (
                  ci?.lastOutcome === "passed" &&
                  ci.coveredDemandRevision === ci.demandRevision &&
                  forge.rest.comments.some((row) =>
                    row.body.includes("Audit PR belongs to this task."),
                  )
                );
              },
              { timeout: 40000 },
            )
            .toBe(true);
        });
        await test.step("INB-F07-Comments — frozen profile, offline delivery and exact replay", async () => {
          const loops = await client.loop.list.query({ projectId });
          for (const row of loops.filter((row) => row.subscription?.provider === "github"))
            await client.loop.setEnabled.mutate({ loopId: row.id, enabled: false });
          const submit = async (text: string, id: number, number = 1) => {
            const payload = forge.prComment(text, number);
            obj(payload.comment).id = id;
            expect((await forge.deliver("issue_comment", payload)).status).toBe(200);
            return async () => {
              const view = await forge.inspect();
              const source = view.inbox.find((row) => obj(row.payload).body === text);
              const delivery = view.deliveries.find((row) => row.inboxId === source?.id);
              return { delivery, mail: view.inputs.find((row) => row.deliveryId === delivery?.id) };
            };
          };
          const unmatched = await submit("@unc implement another review", 9010, 2);
          await expect
            .poll(unmatched, { timeout: 40000 })
            .toMatchObject({ delivery: { status: "settled", decision: "ignored", taskId: null } });
          const gate = (action: "hold" | "rotate" | "release", claimId?: string) =>
            client.e2e.gateForgeMail.mutate({ ...state.owner, action, claimId });
          await gate("hold");
          const stale = await submit("Review with stale claim", 9011);
          const queued = {
            mail: { taskId: task.id, drainedAt: null, claimId: expect.any(String) },
          };
          await expect.poll(stale, { timeout: 40000 }).toMatchObject(queued);
          const claimId = (await stale()).mail?.claimId;
          if (!claimId) throw Error("Queued continuation claim missing");
          await gate("rotate", claimId);
          await fixture.shutdownRuntime();
          await fixture.restartRuntime();
          await gate("release");
          await expect.poll(stale, { timeout: 60000 }).toMatchObject({
            delivery: { status: "settled", decision: "refused", reason: "owner_changed" },
          });
          await gate("hold");
          const revoked = await submit("Review after writer removal", 9012);
          await expect.poll(revoked, { timeout: 40000 }).toMatchObject(queued);
          await fixture.shutdownRuntime();
          forge.rest.setPermission(String(forge.writerId), 10);
          await fixture.restartRuntime();
          await gate("release");
          await expect.poll(revoked, { timeout: 60000 }).toMatchObject({
            delivery: { status: "settled", decision: "refused", reason: "context_only" },
          });
          expect(
            (await turns()).some((turn) =>
              /Review with stale claim|Review after writer removal/.test(turn.input),
            ),
          ).toBe(false);
          forge.rest.setPermission(String(forge.writerId), 40);
          await fixture.shutdownRuntime();
          const comment = forge.prComment(OFFLINE);
          const delivered = await forge.deliver("issue_comment", comment);
          expect(delivered.status).toBe(200);
          expect(
            (await forge.deliver("issue_comment", comment, delivered.deliveryId)).requestBody,
          ).toBe(delivered.requestBody);
          await expect
            .poll(
              async () =>
                (await forge.inspect()).inbox.some(
                  (row) =>
                    row.eventType === "github.comment.created" && obj(row.payload).body === OFFLINE,
                ),
              { timeout: 40000 },
            )
            .toBe(true);
          expect((await turns()).some((turn) => turn.input.includes(OFFLINE))).toBe(false);
          await fixture.restartRuntime();
          await expect
            .poll(
              async () => (await turns()).filter((turn) => turn.input.includes(OFFLINE)).length,
              { timeout: 90000 },
            )
            .toBe(1);
          expect((await forge.inspect()).tasks).toHaveLength(1);
          expect(
            (await forge.inspect()).channels.filter((row) => row.provider === "github"),
          ).toHaveLength(1);
        });
        await test.step("INB-F07-CI — ordinary task recovery independent of disabled loops", async () => {
          expect((await state.results()).currentResult).toBeNull();
          configureForgeChecks(forge, "failure", 2);
          const ci = forge.pipeline({
            conclusion: "failure",
            sha: observed.sha,
            branch: fixture.branch("coordinator", task),
          });
          const delivered = await forge.deliver("check_run", ci);
          expect(delivered.status).toBe(200);
          await forge.route();
          await expect
            .poll(
              async () => {
                await forge.route();
                return (await forge.inspect()).ci.find((row) => row.headSha === observed.sha)
                  ?.lastOutcome;
              },
              { timeout: 60000 },
            )
            .toBe("failed");
          await expect
            .poll(
              async () =>
                (await state.artifacts()).artifacts.find((row) => row.type === "pr")?.refData
                  .ci_tests,
              { timeout: 40000 },
            )
            .toBe("failure");
          expect((await state.results()).currentResult).toBeNull();
          expect(bridge.operations).toContain("readCommitChecks");
          expect(bridge.operations).toContain("readFailedJobDetails");
          configureForgeChecks(forge, "success", 3);
          const success = forge.pipeline({
            conclusion: "success",
            sha: observed.sha,
            branch: fixture.branch("coordinator", task),
            id: 202,
          });
          expect((await forge.deliver("check_run", success)).status).toBe(200);
          await expect
            .poll(
              async () => {
                await forge.route();
                return (await forge.inspect()).ci.find((row) => row.headSha === observed.sha)
                  ?.lastOutcome;
              },
              { timeout: 60000 },
            )
            .toBe("passed");
        });
        await test.step("INB-F07-CI — checked Result reporting and exact merge", async () => {
          const comment = forge.prComment("Publish the audit Result now");
          obj(comment.comment).id = 9003;
          expect((await forge.deliver("issue_comment", comment)).status).toBe(200);
          await fixture.waitForGate(publish);
          await fixture.release(publish);
          await state.waitForAttempts(1, 90000);
          await expect
            .poll(
              async () => (await state.results()).currentResult?.attempts.at(-1)?.publication.state,
              { timeout: 120000 },
            )
            .toBe("designated");
          expect(
            (await state.results()).currentResult?.attempts.at(-1)?.publication.designation
              ?.submittedHeadSha,
          ).toBe(observed.sha);
          forge.rest.setPullRequestState({ state: "merged", mergeCommitSha: observed.sha });
          const merged = forge.pr();
          expect((await forge.deliver("pull_request", merged)).status).toBe(200);
          await state.waitForPhase("closed", 90000);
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
          await test.step("INB-F07-CI — follow-up Result audience", async () => {
            await expect
              .poll(() => forge.rest.comments.filter((row) => row.body.includes(SUMMARY)).length, {
                timeout: 60000,
              })
              .toBe(1);
          });
          await assertScriptedTurns(fixture, ["coordinator"], task);
          provider.assertNoErrors();
          bridge.assertNoErrors();
        });
      } catch (error) {
        await writeFile(
          info.outputPath("INB-F07-evidence.json"),
          JSON.stringify(
            {
              slack: diagnosticState ? await slack.cardState(diagnosticState.owner.taskId) : null,
              results: await diagnosticState?.results(),
              forge: await forge.inspect(),
              slackCards: admittedTaskId ? await slack.cardState(admittedTaskId) : null,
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
