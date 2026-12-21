// INB-F05.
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
import { connectForge } from "./helpers/behavioral-forge";
import { configureForgeChecks } from "./helpers/behavioral-forge-inbox";
import { connectInbox, inboxScenario } from "./helpers/behavioral-inbox";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { assertScriptedTurns, observeAgentCommit } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";

const object = (value: JsonValue | undefined): JsonObject => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected provider object");
  return value;
};
const ISSUE = "An empty invoice must produce a zero total without dropping its audit marker.";
const PRESTART =
  "Preserve the audit marker as well as the empty invoice.\n\nEvidence: [invoice trace](https://example.invalid/invoice.txt)";
const REVIEW =
  "The issue review confirms the empty invoice and its audit marker.\n\nDo not discard either paragraph.";
const REOPEN = "@unc please verify the zero-total audit marker after deployment.";
const SUMMARY = "Return zero for an empty invoice and retain its audit marker.";
const PATH = "src/invoice-total.ts";

test("INB-F05 Labeled issue drives a real GitHub fix publication, attached PR and exact merge acceptance", async ({
  page,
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
      const inbox = await connectInbox(fixture, unique, { disconnected: true });
      const { client, projectId, slack } = inbox;
      const provider = fixture.provider;
      const bridge = fixture.providerBridge;
      if (!provider || !bridge) throw new Error("Real-runtime Forge backing missing");
      const forge = await connectForge(client, info.project.use.baseURL ?? "", {
        projectId,
        workflowId: inbox.workflowId,
        provider: "github",
        auth: "pat",
        unique,
        separateProviderRuntime: true,
        executionRuntime: {
          runtimeId: fixture.runtimeId,
          providerBridge: bridge,
          backingRepoUrl: provider.repoUrl,
          readBranchHead: provider.branchHead,
        },
      });
      try {
        forge.rest.reserveIssueNumber(1);
        configureForgeChecks(forge, "success", 1);
        const loops = await client.loop.list.query({ projectId });
        const labelLoop = loops.find(
          (row) => row.name === "Issue labeled unc" && row.subscription?.provider === "github",
        );
        if (!labelLoop) throw new Error("Default issue-label seed missing");
        const connection = (
          await client.loop.listConnections.query({
            projectId,
            authorityKind: "github_repository",
          })
        ).find((row) => row.key === forge.automationInput.connectionKey);
        if (!connection) throw new Error("Missing pinned GitHub connection");
        await client.loop.publish.mutate({
          loopId: labelLoop.id,
          action: "create",
          name: labelLoop.name,
          runAsUserId: inbox.runAsUserId,
          workflowId: inbox.workflowId,
          runtimeId: slack.runtimeId,
          trigger: {
            provider: "github",
            eventTypes: ["github.issue.updated"],
            authorityConfig: connection.authorityConfig,
            filter: { subject: { action: "labeled", label: "unc" } },
          },
          config: {
            title: "{payload.title}",
            brief: "{payload.body}",
            content: "{payload.body}",
            product: "code",
            channels: [{ triggerOrigin: true, result: true }],
            followups: {
              repeats: { enabled: false, message: "" },
              replies: { enabled: true, message: "{event.text}" },
            },
            afterClose: { mode: "reopen", ttlDays: 7 },
          },
        });
        const frozenRevision = (await client.loop.get.query({ loopId: labelLoop.id })).revision?.id;
        const flow = () => inbox.flow(labelLoop.id);
        const task = await test.step("INB-F05-Label", async () => {
          const opened = forge.issue(ISSUE);
          const ignored = await forge.deliver("issues", opened);
          expect(ignored.status).toBe(200);
          await expect
            .poll(
              async () =>
                (await forge.inspect()).deliveries.find((row) => row.status === "settled")
                  ?.decision,
              { timeout: 40000 },
            )
            .toBe("ignored");
          expect((await forge.inspect()).tasks).toEqual([]);
          const labeled = {
            ...opened,
            action: "labeled",
            label: { name: "unc" },
            issue: {
              ...object(opened.issue),
              labels: [{ name: "unc" }],
              updated_at: new Date().toISOString(),
            },
          };
          const admitted = await forge.deliver("issues", labeled);
          expect(admitted.status).toBe(200);
          expect(admitted.deliveryId).not.toBe(ignored.deliveryId);
          const task = await inbox.task(labelLoop.id);
          const replay = await forge.deliver("issues", labeled, admitted.deliveryId);
          expect(replay.requestBody).toBe(admitted.requestBody);
          expect((await flow()).tasks).toHaveLength(1);
          expect((await flow()).tasks[0]).toMatchObject({
            createdBy: inbox.runAsUserId,
            source: "github",
            loopRevisionId: frozenRevision,
          });
          const events = (await client.loop.listEvents.query({ loopId: labelLoop.id })).events;
          expect(events.some((row) => row.decision === "created" && row.taskId === task.id)).toBe(
            true,
          );
          expect((await forge.inspect()).deliveries.some((row) => row.decision === "ignored")).toBe(
            true,
          );
          return task;
        });
        const owner = { projectId, taskId: task.id };
        const state = behavioralState({ seeded: fixture.seeded, task });
        const turns = () =>
          readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task));
        await test.step("INB-F05-Comment — paused before first start and exact replay", async () => {
          const comment = forge.comment(PRESTART);
          const delivered = await forge.deliver("issue_comment", comment);
          expect(delivered.status).toBe(200);
          const replay = await forge.deliver("issue_comment", comment, delivered.deliveryId);
          expect(replay.requestBody).toBe(delivered.requestBody);
          await expect.poll(async () => (await flow()).mailbox.length, { timeout: 40000 }).toBe(1);
          expect((await state.agents()).agents).toEqual([]);
        });
        // The pre-start comment drains to the coordinator asynchronously after first
        // start. Hold the plan until it is queued, so the plan verdict (whose turn
        // blocks on the publish gate) is queued behind it, not ahead of it.
        const assigned = fixture.gate("inb-f05-assigned");
        const commit = fixture.gate("inb-f05-commit");
        const publish = fixture.gate("inb-f05-publish");
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool("read", { ref: inbox.taskRef(task) }, { saveAs: "assignment" }),
                runsCommands(
                  `grep -Fq '${ISSUE}' "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(task.number)}/content.md"`,
                ),
                awaitsRelease(assigned, { timeoutMs: 120000 }),
                submitsPlan("# Plan\n\nFix empty invoice totals and publish the audited commit."),
              )
              .on(
                PLAN_APPROVED,
                editsFiles({
                  [PATH]:
                    "export const invoiceTotal = (items: number[]) => items.reduce((sum, item) => sum + item, 0);\n",
                }),
                commits("fix: retain zero total for empty invoice", [PATH]),
                awaitsRelease(commit, { timeoutMs: 120000 }),
                awaitsRelease(publish, { timeoutMs: 120000 }),
                submitsResult({ command_id: "inb-f05-result", summary: SUMMARY }),
                responds("The issue fix is awaiting its exact repository merge."),
              )
              .on(
                PRESTART,
                responds("Consumed the complete pre-start issue evidence after assignment."),
              )
              .on(
                "Invoice fix discovered",
                callsTool("list_channels", {}, { saveAs: "attached" }),
                callsTool("post_to_channel", {
                  channel: bagRef("attached.channels.0.id"),
                  text: "Invoice fix is published at the observed commit.",
                }),
                callsTool("post_to_channel", {
                  channel: bagRef("attached.channels.1.id"),
                  text: "Invoice fix is published at the observed commit.",
                }),
                responds("Reported explicitly to the issue and attached PR."),
              )
              .on(REVIEW, responds("Consumed every authored issue-review paragraph once."))
              .on(/^$/, responds("Observed the PR lifecycle update with no authored body."))
              .on(
                SUMMARY,
                responds("Observed the provider PR lifecycle with its actual published body."),
              )
              .on("ci: passed", responds("Observed the successful checks at the published head."))
              .on(
                REOPEN,
                responds("Reopened the original issue task inside its frozen success TTL."),
              ),
          ).build(),
          task,
        );
        await test.step("INB-F05-PR", async () => {
          await inbox.unpause();
          await fixture.waitForGate(assigned);
          await expect
            .poll(
              async () =>
                (await flow()).mailbox.filter((row) => row.taskId === task.id && !row.drained)
                  .length,
              { timeout: 40000 },
            )
            .toBe(0);
          await fixture.release(assigned);
          await fixture.waitForGate(commit);
          const observed = await observeAgentCommit(fixture, "coordinator", task);
          await fixture.release(commit);
          await fixture.waitForGate(publish);
          await expect
            .poll(
              async () => (await turns()).filter((turn) => turn.input.includes(PRESTART)).length,
              { timeout: 40000 },
            )
            .toBe(1);
          expect((await turns())[0]?.input).toContain(inbox.taskRef(task));
          expect(
            JSON.stringify(
              (await turns())[0]?.toolCalls.find((call) => call.name === "read")?.result,
            ),
          ).toContain("Forge fixture issue");
          expect(
            (await forge.inspect()).tasks.find((row) => row.id === task.id)?.content,
          ).toContain(ISSUE);
          expect(
            (await turns()).findIndex((turn) => turn.input.includes(PRESTART)),
          ).toBeGreaterThan(0);
          await fixture.release(publish);
          await state.waitForAttempts(1, 90000);
          await expect
            .poll(
              async () => (await state.results()).currentResult?.attempts.at(-1)?.publication.state,
              { timeout: 120000 },
            )
            .toBe("designated");
          const designation = (await state.results()).currentResult?.attempts.at(-1)?.publication
            .designation;
          expect(designation?.submittedHeadSha).toBe(observed.sha);
          expect(provider.branchHead(fixture.branch("coordinator", task))).toBe(observed.sha);
          expect(forge.rest.getPullRequests()).toEqual([2]);
          expect(forge.rest.getPullRequest(2).headSha).toBe(observed.sha);
          expect(
            (await forge.inspect()).channels.filter((row) => row.taskId === task.id),
          ).toHaveLength(1);
          expect(forge.rest.comments.filter((row) => row.targetKind === "pr")).toEqual([]);
          const candidates = await client.loop.list.query({ projectId: projectId });
          await client.loop.reorder.mutate({
            projectId: projectId,
            orderedLoopIds: [
              ...candidates.filter((row) => row.action === "follow_up").map((row) => row.id),
              ...candidates.filter((row) => row.action !== "follow_up").map((row) => row.id),
            ],
          });
          const discovery = forge.prComment("@unc Invoice fix discovered", 2);
          object(discovery.comment).id = 9000;
          expect((await forge.deliver("issue_comment", discovery)).status).toBe(200);
          await expect
            .poll(
              async () =>
                (await forge.inspect()).channels.filter((row) => row.taskId === task.id).length,
              { timeout: 40000 },
            )
            .toBe(2);
          expect((await forge.inspect()).tasks).toHaveLength(1);
          await expect
            .poll(
              async () =>
                (await turns()).filter((turn) => turn.input.includes("Invoice fix discovered"))
                  .length,
              { timeout: 60000 },
            )
            .toBe(1);
          await expect
            .poll(
              () =>
                forge.rest.comments.filter((comment) =>
                  comment.body.includes("Invoice fix is published at the observed commit."),
                ).length,
              { timeout: 60000 },
            )
            .toBe(2);
          expect(
            new Set(
              forge.rest.comments
                .filter((comment) =>
                  comment.body.includes("Invoice fix is published at the observed commit."),
                )
                .map((comment) => comment.targetKind),
            ),
          ).toEqual(new Set(["issue", "pr"]));
          expect((await client.task.snapshot.query(owner))?.taskState.phase).not.toBe("closed");
        });
        await test.step("INB-F05-Comment — complete live comment and duplicate delivery", async () => {
          const review = forge.comment(REVIEW);
          object(review.comment).id = 9001;
          const delivered = await forge.deliver("issue_comment", review);
          const replay = await forge.deliver("issue_comment", review, delivered.deliveryId);
          expect(replay.requestBody).toBe(delivered.requestBody);
          await expect
            .poll(
              async () => (await turns()).filter((turn) => turn.input.includes(REVIEW)).length,
              { timeout: 60000 },
            )
            .toBe(1);
          expect((await forge.inspect()).tasks).toHaveLength(1);
        });
        await test.step("INB-F05-Merge", async () => {
          const audience = await forge.inspect();
          expect(audience.channels.find((row) => row.kind === "issue_comment")).toMatchObject({
            logicalKey: audience.tasks[0]?.integrationOriginChannelKey,
            targetNumber: 1,
            result: true,
            status: "active",
          });
          const sha = forge.rest.getPullRequest(2).headSha;
          forge.rest.setPullRequestState({ state: "merged", mergeCommitSha: sha });
          const merged = forge.pr(2);
          const delivery = await forge.deliver("pull_request", merged);
          expect(delivery.status).toBe(200);
          expect(
            (await forge.deliver("pull_request", merged, delivery.deliveryId)).requestBody,
          ).toBe(delivery.requestBody);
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
              () =>
                forge.rest.comments.filter(
                  (comment) => comment.targetKind === "issue" && comment.body.includes(SUMMARY),
                ).length,
              { timeout: 60000 },
            )
            .toBe(1);
          const reopen = forge.comment(REOPEN);
          object(reopen.comment).id = 9002;
          expect((await forge.deliver("issue_comment", reopen)).status).toBe(200);
          await expect
            .poll(
              async () => (await turns()).filter((turn) => turn.input.includes(REOPEN)).length,
              { timeout: 60000 },
            )
            .toBe(1);
          expect((await forge.inspect()).tasks).toHaveLength(1);
          expect((await state.task())?.taskState.cycle).toBe(2);
          await assertScriptedTurns(fixture, ["coordinator"], task);
          provider.assertNoErrors();
          bridge.assertNoErrors();
        });
      } catch (error) {
        await writeFile(
          info.outputPath("INB-F05-evidence.json"),
          JSON.stringify(
            {
              state: await forge.inspect(),
              requests: forge.rest.requests,
              operations: bridge.operations,
              errors: bridge.failureMessages(),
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
