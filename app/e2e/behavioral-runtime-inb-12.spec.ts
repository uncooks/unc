import { configureNativeForgeAutomation } from "./helpers/behavioral-forge-inbox";
// INB-F12.
import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { formatUserWire } from "@/lib/wire-names";
import {
  awaitsRelease,
  bagRef,
  callsTool,
  commits,
  editsFiles,
  readAgentAudit,
  readAgentTurns,
  responds,
  runsCommands,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { connectForgeInbox, configureForgeChecks } from "./helpers/behavioral-forge-inbox";
import { connectInbox, inboxScenario } from "./helpers/behavioral-inbox";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { assertScriptedTurns, observeAgentCommit } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { createGitLabWebhooks } from "./helpers/gitlab-webhooks";

const obj = (value: JsonValue | undefined): JsonObject => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Provider object missing");
  return value;
};
const IMPLEMENT =
  "> @unc explain the quoted example\n\n```text\n@unc explain the code example\n```\n\n@unc implement Add the audit check.\n\nKeep this final authored paragraph.";
const CONVERSE =
  "> @unc implement the quoted example\n\n`@unc implement code`\n\n@unc explain why the audit check matters.\n\nDo not edit code for this discussion.";
const PRESTART = "Check the account marker as well.\n\nPreserve this complete pre-start comment.";
const REPLY =
  "The discussion needs the full audit rationale.\n\nThis second paragraph is also authored context.";

for (const kind of ["github", "gitlab"] as const) {
  test(`INB-F12 ${kind} seeded implement and conversational commands preserve authored prose and frozen continuations`, async ({
    page,
  }, info) => {
    test.setTimeout(600000);
    let unique = "";
    await withBehavioralRuntime(
      page,
      info,
      {
        fakeGitLab: true,
        providerBridge: kind === "github",
        bindAgentPrograms: true,
        scenario: (id, provider) => {
          unique = id;
          return inboxScenario(id, provider, kind === "github");
        },
      },
      async (fixture) => {
        const github =
          kind === "github"
            ? await connectForgeInbox(fixture, unique, info.project.use.baseURL ?? "")
            : undefined;
        const inbox = github?.inbox ?? (await connectInbox(fixture, unique));
        const provider = fixture.provider;
        if (!provider) throw new Error("Smart-Git backing missing");
        const { client, projectId } = inbox;
        const hooks = createGitLabWebhooks({ provider, baseURL: info.project.use.baseURL ?? "" });
        const writerId = github?.forge.writerId ?? 2;
        let writerUserId = inbox.runAsUserId;
        let sequence = 5000;
        if (github) {
          for (const number of [1, 2, 3, 4, 5]) github.forge.rest.reserveIssueNumber(number);
          configureForgeChecks(github.forge, "success", 1);
        } else {
          await hooks.ensureRegistered(client, projectId);
          const writer = await client.e2e.seedForgeWriter.mutate({
            projectId,
            provider: "gitlab",
            providerUserId: "2",
            login: "command-writer",
            email: `command-${unique}@unc.invalid`,
            handle: `command-${unique}`,
            loopbackGitlabInstance: true,
          });
          writerUserId = writer.userId;
          provider.setMemberAccessLevel("2", 40);
          await configureNativeForgeAutomation(inbox);
          await expect
            .poll(
              async () =>
                (await client.loop.list.query({ projectId })).some(
                  (row) =>
                    row.name === "@unc collab" &&
                    row.subscription?.eventTypes.includes("gitlab.comment.created"),
                ),
              { timeout: 40000 },
            )
            .toBe(true);
          for (const number of [1, 2, 3]) {
            const branch = `human/command-${String(number)}`;
            await provider.seedBranch(branch);
            const created = await fetch(
              new URL("/api/v4/projects/fixture%2Frepository/merge_requests", provider.repoUrl),
              {
                method: "POST",
                headers: {
                  "private-token": "loopback-fixture-token",
                  "content-type": "application/json",
                },
                body: JSON.stringify({
                  source_branch: branch,
                  target_branch: "main",
                  title: `Human command target ${String(number)}`,
                }),
              },
            );
            expect(created.status).toBe(201);
          }
        }
        const writer = (await client.user.list.query()).find((user) => user.id === writerUserId);
        if (!writer) throw new Error("Mapped comment author missing");
        const writerWire = formatUserWire(writer.name);
        const inspect = () => client.e2e.inspectForge.query({ projectId });
        const comment = (
          text: string,
          number: number,
          actorId = writerId,
          bot = false,
        ): JsonObject => {
          sequence++;
          if (github) {
            const body = github.forge.comment(text, actorId);
            obj(body.issue).number = number;
            obj(body.issue).id = 100 + number;
            obj(body.issue).html_url = `${github.forge.rest.repoUrl}/issues/${String(number)}`;
            obj(body.comment).id = sequence;
            if (bot) {
              obj(body.comment).user = { id: actorId, login: "automation[bot]", type: "Bot" };
              body.sender = obj(obj(body.comment).user);
            }
            return body;
          }
          const mr = provider.mergeRequest(number);
          return {
            object_kind: "note",
            project: {
              id: 1,
              web_url: provider.repoUrl,
              path_with_namespace: "fixture/repository",
            },
            user: { id: actorId, username: "command-writer", bot },
            merge_request: { iid: number, title: mr.title },
            object_attributes: {
              id: sequence,
              note: text,
              author_id: actorId,
              noteable_type: "MergeRequest",
              action: "create",
              updated_at: new Date().toISOString(),
            },
          };
        };
        const deliver = async (body: JsonObject) => {
          if (github) {
            const delivered = await github.forge.deliver("issue_comment", body);
            return {
              status: delivered.status,
              replay: async () => {
                const replay = await github.forge.deliver(
                  "issue_comment",
                  body,
                  delivered.deliveryId,
                );
                expect(replay.requestBody).toBe(delivered.requestBody);
              },
            };
          }
          const delivered = await hooks.deliver({ event: "Note Hook", body });
          return {
            status: delivered.status,
            replay: async () => {
              await hooks.replay(delivered);
            },
          };
        };
        try {
          const seeds = await client.loop.list.query({ projectId });
          const commandSeed = (name: string) =>
            seeds.find(
              (row) =>
                row.name === name &&
                row.subscription?.eventTypes.includes(`${kind}.comment.created`),
            );
          const codeLoop = commandSeed("@unc implement");
          const converseLoop = commandSeed("@unc collab");
          if (!codeLoop || !converseLoop) throw new Error("Untouched seeded command loops missing");
          const tasks = await test.step("INB-F12-Intent", async () => {
            const ignored = await deliver(
              comment("> @unc implement quoted only\n\n```text\n@unc implement code only\n```", 3),
            );
            expect(ignored.status).toBe(200);
            await ignored.replay();
            await expect
              .poll(
                async () => (await inspect()).deliveries.some((row) => row.decision === "ignored"),
                { timeout: 40000 },
              )
              .toBe(true);
            expect((await inspect()).tasks).toEqual([]);
            const codeDelivery = await deliver(comment(IMPLEMENT, 1));
            expect(codeDelivery.status).toBe(200);
            await codeDelivery.replay();
            const converseDelivery = await deliver(comment(CONVERSE, 2));
            expect(converseDelivery.status).toBe(200);
            await converseDelivery.replay();
            const code = await inbox.task(codeLoop.id);
            const conversation = await inbox.task(converseLoop.id);
            expect(code.id).not.toBe(conversation.id);
            const codeView = (await inbox.flow(codeLoop.id)).tasks[0];
            const converseView = (await inbox.flow(converseLoop.id)).tasks[0];
            expect(codeView).toMatchObject({
              kind: "regular",
              createdBy: writerUserId,
              codeTarget: null,
              executionPolicy: {
                deliveryCode: "required",
                startMode: "plan",
                resultRequirement: "required",
                retention: "standard",
              },
            });
            expect(converseView).toMatchObject({
              kind: "collab",
              createdBy: writerUserId,
              executionPolicy: {
                deliveryCode: "not_required",
                resultRequirement: "optional",
                retention: "conversation",
              },
            });
            const admitted = await inspect();
            expect(admitted.tasks).toHaveLength(2);
            expect(admitted.tasks.find((row) => row.id === code.id)?.content).toContain(IMPLEMENT);
            expect(admitted.tasks.find((row) => row.id === conversation.id)?.content).toContain(
              CONVERSE,
            );
            expect(admitted.channels.filter((row) => row.taskId === code.id)).toHaveLength(1);
            expect(admitted.channels.filter((row) => row.taskId === conversation.id)).toHaveLength(
              1,
            );
            const codeEvents = await client.loop.listEvents.query({
              loopId: codeLoop.id,
            });
            expect(codeEvents.events.find((row) => row.taskId === code.id)?.inbox).toMatchObject({
              actor: { providerUserId: String(writerId), isBot: false, machine: false },
            });
            return { code, conversation };
          });
          const originalClaims = (await inspect()).claims;
          expect(originalClaims).toHaveLength(2);
          for (const task of [tasks.code, tasks.conversation])
            expect(originalClaims.filter((claim) => claim.taskId === task.id)).toHaveLength(1);
          await test.step("INB-F12-Continuation — held physical dispatch and existing claims before disabled loops", async () => {
            // Each routed first start has passed its dispatch authority check
            // and waits at the test transport before the loops are disabled.
            let heldCoordinators: string[] = [];
            await expect
              .poll(
                async () => {
                  const ids = await Promise.all(
                    [tasks.code, tasks.conversation].map(async (task) => {
                      const coordinator = (
                        await client.e2e.agentRows.query({ projectId, taskId: task.id })
                      ).agents.find((row) => row.wireName === "coordinator");
                      return coordinator ? String(coordinator.id) : null;
                    }),
                  );
                  const spawns = fixture.transportSpawns();
                  const held = ids.filter(
                    (agentId): agentId is string => agentId !== null && spawns.includes(agentId),
                  );
                  if (held.length === ids.length) heldCoordinators = held;
                  return heldCoordinators.length;
                },
                { timeout: 40000 },
              )
              .toBe(2);
            await client.loop.setEnabled.mutate({
              loopId: codeLoop.id,
              enabled: false,
            });
            await client.loop.setEnabled.mutate({
              loopId: converseLoop.id,
              enabled: false,
            });
            const codeReply = await deliver(comment(PRESTART, 1));
            await codeReply.replay();
            const conversationReply = await deliver(comment(REPLY, 2));
            await conversationReply.replay();
            for (const [task, loop, text, commentId] of [
              [tasks.code, codeLoop, PRESTART, "5004"],
              [tasks.conversation, converseLoop, REPLY, "5005"],
            ] as const) {
              const continuation = async () => {
                const view = await inspect();
                const source = view.inbox.filter((row) => obj(row.payload).commentId === commentId);
                const deliveries = view.deliveries.filter((row) => row.inboxId === source[0]?.id);
                const delivery = deliveries[0];
                return {
                  view,
                  source,
                  deliveries,
                  delivery,
                  mailbox: view.inputs.filter((row) => row.deliveryId === delivery?.id),
                  pending: view.pendingInputs.filter(
                    (row) => row.integrationDeliveryId === delivery?.id,
                  ),
                };
              };
              // The drain marks the mailbox row and inserts its pending input in
              // one commit, but a sample reads them in separate statements. Wait
              // for the finished handoff, which lasts while the transport is
              // held, and assert against the sample that saw it.
              let current = await continuation();
              await expect
                .poll(
                  async () => {
                    current = await continuation();
                    return {
                      status: current.delivery?.status,
                      drained: current.mailbox.map((row) => row.drainedAt !== null),
                      pending: current.pending.length,
                    };
                  },
                  { timeout: 40000 },
                )
                .toEqual({ status: "settled", drained: [true], pending: 1 });
              expect(current.source).toHaveLength(1);
              expect(obj(current.source[0]?.payload).body).toBe(text);
              expect(current.deliveries).toHaveLength(1);
              const claim = originalClaims.find((row) => row.taskId === task.id);
              if (!claim) throw new Error("Frozen continuation claim missing");
              expect(current.delivery).toMatchObject({
                taskId: task.id,
                loopId: loop.id,
                revisionId: claim.loopRevisionId,
                decision: "followup",
                status: "settled",
              });
              expect(current.view.claims).toHaveLength(originalClaims.length);
              expect(current.view.claims).toEqual(expect.arrayContaining(originalClaims));
              expect(current.view.tasks.map((row) => row.id).sort()).toEqual(
                [tasks.code.id, tasks.conversation.id].sort(),
              );
              // Exactly one undelivered input; transport holds do not hold DB first-start.
              expect(current.mailbox.map((row) => row.taskId)).toEqual([task.id]);
              expect(current.pending).toHaveLength(1);
              const sourceChannel = current.view.channels.find(
                (row) =>
                  row.taskId === task.id &&
                  row.provider === kind &&
                  row.kind === (kind === "github" ? "issue_comment" : "pr_comment") &&
                  row.targetNumber === (task.id === tasks.code.id ? 1 : 2),
              );
              if (!sourceChannel) throw new Error("Attached continuation source channel missing");
              for (const row of current.pending)
                expect(row).toMatchObject({
                  taskId: task.id,
                  payload: `Message from ${writerWire} on channel ${sourceChannel.id}.\n\n${text}`,
                  deliveryAttemptId: null,
                });
              const owners = (await client.e2e.agentRows.query({ projectId, taskId: task.id }))
                .agents;
              expect(owners.map((row) => row.wireName).sort()).toEqual(
                task.id === tasks.code.id ? ["coordinator", "reviewer"] : ["coordinator"],
              );
              for (const owner of owners) {
                expect(owner).toMatchObject({
                  taskId: task.id,
                  pid: null,
                });
                const branch = fixture.branch(owner.wireName, task);
                if (owner.wireName === "coordinator") {
                  expect(owner.runtimeId).toBe(fixture.runtimeId);
                  expect(owner.branchName).toBe(branch);
                }
                // Provider PROCESS/session/prompt audit and completed turns must all be absent.
                expect(await readAgentAudit(fixture.fakeAgentDir, branch)).toEqual([]);
                expect(await readAgentTurns(fixture.fakeAgentDir, branch)).toEqual([]);
              }
            }
            // Still held: each coordinator's first start reached the transport exactly once.
            const spawns = fixture.transportSpawns();
            for (const held of heldCoordinators)
              expect(spawns.filter((agentId) => agentId === held)).toHaveLength(1);
          });
          const commit = fixture.gate("inb-f12-code-commit");
          const publish = fixture.gate("inb-f12-code-publish");
          await fixture.program(
            "coordinator",
            idleReplies(
              script()
                .turn(
                  callsTool("read", { ref: inbox.taskRef(tasks.code) }, { saveAs: "assignment" }),
                  runsCommands(
                    `grep -Fq 'Keep this final authored paragraph.' "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(tasks.code.number)}/content.md"`,
                  ),
                  submitsPlan(
                    "# Plan\n\nImplement the requested audit check without following quoted commands.",
                  ),
                )
                .on(
                  PLAN_APPROVED,
                  editsFiles({ "src/command-audit.ts": "export const commandAudit = true;\n" }),
                  commits("feat: audit command admission", ["src/command-audit.ts"]),
                  awaitsRelease(commit, { timeoutMs: 120000 }),
                  awaitsRelease(publish, { timeoutMs: 120000 }),
                  submitsResult({
                    command_id: "inb-f12-code-result",
                    summary: "Implement the requested audit check using the standard workflow.",
                  }),
                  responds("Code intent published its actual commit."),
                )
                .on(
                  PRESTART,
                  responds("Consumed all pre-start implement context after assignment."),
                )
                .on(
                  "ci: passed",
                  responds("Observed successful checks on the published command branch."),
                ),
            ).build(),
            tasks.code,
          );
          await fixture.program(
            "coordinator",
            idleReplies(
              script()
                .turn(
                  callsTool(
                    "read",
                    { ref: inbox.taskRef(tasks.conversation) },
                    { saveAs: "assignment" },
                  ),
                  runsCommands(
                    `grep -Fq 'Do not edit code for this discussion.' "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(tasks.conversation.number)}/content.md"`,
                  ),
                  callsTool("list_channels", {}, { saveAs: "discussion" }),
                  callsTool("post_to_channel", {
                    channel: bagRef("discussion.channels.0.id"),
                    text: "The audit check preserves accountability; this conversation makes no code changes.",
                  }),
                  responds("Explained the behavior using the conversation workflow."),
                )
                .on(
                  REPLY,
                  responds("Consumed the complete conversation continuation after assignment."),
                ),
            ).build(),
            tasks.conversation,
          );
          // Continuations have landed under disabled loops. Physical first
          // spawn revalidates the live origin subscription before dispatch.
          for (const loop of [codeLoop, converseLoop])
            await client.loop.setEnabled.mutate({ loopId: loop.id, enabled: true });
          await inbox.unpause();
          await fixture.waitForGate(commit);
          const observed = await observeAgentCommit(fixture, "coordinator", tasks.code);
          await fixture.release(commit);
          await fixture.waitForGate(publish);
          for (const [task, text] of [
            [tasks.code, PRESTART],
            [tasks.conversation, REPLY],
          ] as const) {
            const turns = () =>
              readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task));
            await expect
              .poll(
                async () => (await turns()).filter((turn) => turn.input.includes(text)).length,
                { timeout: 60000 },
              )
              .toBe(1);
            expect((await turns())[0]?.input).toContain(inbox.taskRef(task));
            expect((await turns()).findIndex((turn) => turn.input.includes(text))).toBeGreaterThan(
              0,
            );
          }
          if (!github)
            provider.setPipeline({
              sha: observed.sha,
              id: 401,
              jobs: [{ id: 4001, name: "command-tests", status: "success" }],
            });
          await fixture.release(publish);
          const codeState = behavioralState({ seeded: fixture.seeded, task: tasks.code });
          await codeState.waitForAttempts(1, 90000);
          await expect
            .poll(
              async () =>
                (await codeState.results()).currentResult?.attempts.at(-1)?.publication.state,
              { timeout: 120000 },
            )
            .toBe("designated");
          expect(
            (await codeState.results()).currentResult?.attempts.at(-1)?.publication.designation
              ?.submittedHeadSha,
          ).toBe(observed.sha);
          expect(provider.branchHead(fixture.branch("coordinator", tasks.code))).toBe(observed.sha);
          expect(
            (
              await behavioralState({
                seeded: fixture.seeded,
                task: tasks.conversation,
              }).artifacts()
            ).artifacts.filter((row) => row.type === "commit"),
          ).toEqual([]);
          await test.step("INB-F12-Authority — bot and repository-denied writer cannot activate", async () => {
            const before = (await inspect()).tasks.length;
            const bot = await deliver(
              comment("@unc implement forbidden bot activation", 3, writerId, true),
            );
            expect(bot.status).toBe(200);
            const deniedId = 8765432;
            await client.e2e.seedForgeWriter.mutate({
              projectId,
              provider: kind,
              providerUserId: String(deniedId),
              login: "denied-writer",
              email: `denied-${unique}@unc.invalid`,
              handle: `denied-${unique}`,
              ...(kind === "gitlab" ? { loopbackGitlabInstance: true } : {}),
            });
            github?.forge.rest.setPermission(String(deniedId), 0);
            if (!github) provider.setMemberAccessLevel(String(deniedId), 0);
            const denied = await deliver(
              comment("@unc implement forbidden writer activation", 3, deniedId),
            );
            expect(denied.status).toBe(200);
            await expect
              .poll(
                async () => {
                  const view = await inspect();
                  const deniedInbox = view.inbox.find(
                    (row) => obj(row.payload).body === "@unc implement forbidden writer activation",
                  );
                  return view.deliveries.some(
                    (row) =>
                      row.inboxId === deniedInbox?.id &&
                      row.decision === "ignored" &&
                      row.reason === "context_only" &&
                      row.taskId === null,
                  );
                },
                { timeout: 40000 },
              )
              .toBe(true);
            const unmappedId = 8765433;
            github?.forge.rest.setPermission(String(unmappedId), 40);
            if (!github) provider.setMemberAccessLevel(String(unmappedId), 40);
            const unmapped = await deliver(
              comment("@unc implement preserve the pending human identity", 3, unmappedId),
            );
            expect(unmapped.status).toBe(200);
            await expect
              .poll(
                async () =>
                  (await inspect()).deliveries.some((row) => row.decision === "awaiting_identity"),
                { timeout: 40000 },
              )
              .toBe(true);
            expect((await inspect()).tasks).toHaveLength(before);
            await assertScriptedTurns(fixture, ["coordinator"], tasks.code);
            await assertScriptedTurns(fixture, ["coordinator"], tasks.conversation);
            provider.assertNoErrors();
            github?.bridge.assertNoErrors();
          });
        } catch (error) {
          const failureState = await inspect();
          await writeFile(
            info.outputPath(`INB-F12-${kind}-evidence.json`),
            JSON.stringify(
              {
                state: failureState,
                owners: await Promise.all(
                  failureState.tasks.map((task) =>
                    client.e2e.agentRows.query({ projectId, taskId: task.id }),
                  ),
                ),
                requests: github?.forge.rest.requests ?? provider.requests,
              },
              null,
              2,
            ),
          );
          throw error;
        } finally {
          await github?.forge.close();
        }
      },
    );
  });
}
