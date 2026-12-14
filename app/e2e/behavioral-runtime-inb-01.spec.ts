import { postSignedSlack } from "./helpers/slack-signed";
// INB-F01.
import { expect, test } from "@playwright/test";
import {
  asksUser,
  bagRef,
  callsTool,
  readAgentTurns,
  responds,
  runsCommands,
  script,
  submitsResult,
  submitsPlan,
} from "./helpers/agent-script";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import {
  acceptInboxResult,
  connectInbox,
  inboxScenario,
  inboxSlackChannel,
  webhookLoop,
} from "./helpers/behavioral-inbox";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";

const ALERT = {
  title: "Checkout outage",
  severity: "error",
  service: "payments",
  actor: "payload-impostor",
};
const QUESTION = "May I close this monitoring incident?";
const ANSWER = "The operator confirms service recovery.";
const SUMMARY = "Payments recovered; monitoring is green.";

test("INB-F01 Monitoring ingress creates operator-owned work and reports Results only to checked destinations", async ({
  page,
  request,
}, info) => {
  test.setTimeout(420000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      bindAgentPrograms: true,
      scenario: (id) => {
        unique = id;
        return inboxScenario(id);
      },
    },
    async (fixture) => {
      const inbox = await connectInbox(fixture, unique);
      const { client, projectId, slack } = inbox;
      try {
        await client.e2e.setSlackFakeChannelMembers.mutate({
          projectId,
          integrationId: slack.projectIntegrationId,
          channel: "C0INBAUDIT",
          members: [slack.workspace.bot, slack.workspace.human],
        });
        const loop = await webhookLoop(inbox, {
          name: "Monitoring alerts",
          sample: ALERT,
          conditions: [{ path: "payload.severity", op: "eq", value: "error" }],
          config: {
            title: "Alert: {payload.title}",
            brief: "Investigate {payload.service}",
            content: "Severity {payload.severity}: {payload.title}",
            channels: [inboxSlackChannel(slack), inboxSlackChannel(slack, "C0INBAUDIT", false)],
            followups: {
              repeats: { enabled: false, message: "" },
              replies: { enabled: true, message: "Operator reply: {event.text}" },
            },
          },
        });
        const state = () => inbox.flow(loop.id);
        const task = await test.step("INB-F01-Create", async () => {
          expect(
            (await loop.post(request, "bad-secret", ALERT, "invalid-fixture-secret")).status(),
          ).toBe(401);
          expect((await state()).receipts).toEqual([]);
          const responses = await Promise.all([
            loop.post(request, "alert-one", ALERT),
            loop.post(request, "alert-one", ALERT),
          ]);
          expect(responses.map((response) => response.status())).toEqual([202, 202]);
          const task = await inbox.task(loop.id);
          const observed = await state();
          expect(observed.tasks).toHaveLength(1);
          expect(observed.receipts).toHaveLength(1);
          expect(observed.tasks[0]).toMatchObject({
            id: task.id,
            source: "webhook",
            kind: "regular",
            title: "Alert: Checkout outage",
            createdBy: inbox.runAsUserId,
          });
          const events = (await client.loop.listEvents.query({ loopId: loop.id })).events;
          expect(events).toHaveLength(1);
          expect(events[0]).toMatchObject({ decision: "created", taskId: task.id });
          expect(observed.deliveries[0]?.revisionId).toBe(observed.tasks[0]?.loopRevisionId);
          return task;
        });
        const owner = { projectId, taskId: task.id };
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool("read", { ref: inbox.taskRef(task) }, { saveAs: "assignment" }),
                runsCommands(
                  `grep -Fq payments "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(task.number)}/brief.md"`,
                  `grep -Fq 'Checkout outage' "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(task.number)}/content.md"`,
                ),
                submitsPlan(
                  "# Plan\n\nInvestigate the alert, ask its operator and report recovery.",
                ),
              )
              .on(
                PLAN_APPROVED,
                callsTool("list_channels", {}, { saveAs: "channels" }),
                callsTool(
                  "post_to_channel",
                  {
                    channel: "00000000-0000-4000-8000-000000000001",
                    text: "Do not attach an arbitrary channel.",
                  },
                  { expectError: "channel_not_found" },
                ),
                callsTool("post_to_channel", {
                  channel: bagRef("channels.channels.0.id"),
                  text: "Investigating the payments alert.",
                }),
                callsTool("post_to_channel", {
                  channel: bagRef("channels.channels.1.id"),
                  text: "Audit: incident investigated.",
                }),
                asksUser({ content: QUESTION }),
                responds("Waiting for the operator's recovery confirmation."),
              )
              .on(
                ANSWER,
                submitsResult({ command_id: "inb-f01-result", summary: SUMMARY }),
                responds("Recovery report is ready."),
              ),
          ).build(),
          task,
        );
        await test.step("INB-F01-Start", async () => {
          await inbox.unpause();
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await client.task.todoSlice.query(owner)).todos.some(
                  (todo) => todo.content === QUESTION,
                );
              },
              { timeout: 60000 },
            )
            .toBe(true);
          const turns = await readAgentTurns(
            fixture.fakeAgentDir,
            fixture.branch("coordinator", task),
          );
          expect(turns[0]?.input).toContain(inbox.taskRef(task));
          const read = turns[0]?.toolCalls.find((call) => call.name === "read");
          expect(JSON.stringify(read?.result)).toContain("Checkout outage");
          expect(turns[0]?.steps).toContain("runsCommands");
          expect(turns[0]?.error).toBeNull();
          const question = (await client.task.todoSlice.query(owner)).todos.find(
            (todo) => todo.content === QUESTION,
          );
          expect(question).toMatchObject({
            targetType: "user",
            targetUser: fixture.seeded.user.userHandle,
            completed: false,
          });
          const inventory = turns
            .flatMap((turn) => turn.toolCalls)
            .find((call) => call.name === "list_channels");
          expect(inventory?.error).toBeFalsy();
          expect((await state()).channels).toHaveLength(2);
          if (!question) throw new Error("Operator question missing");
          const action = (await client.task.actions.query(owner))?.availableActions.find(
            (action) => action.kind === "answer_question",
          );
          if (!action) throw new Error("Operator question has no answer action");
          await client.task.answerUserQuestion.mutate({
            ...owner,
            todoSeq: question.seq,
            commandId: crypto.randomUUID(),
            action,
            answers: [ANSWER],
          });
        });
        await test.step("INB-F01-Report", async () => {
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await state()).channels.every(
                  (channel) => typeof channel.coordinates.thread_ts === "string",
                );
              },
              { timeout: 60000 },
            )
            .toBe(true);
          const channels = (await state()).channels;
          expect(new Set(channels.map((channel) => channel.id)).size).toBe(2);
          for (const channel of channels) {
            const roots = (await state()).outbox.filter(
              (op) => op.channelId === channel.id && op.op === "create_root",
            );
            expect(roots).toHaveLength(1);
            expect(roots[0]?.status).toBe("sent");
            expect(roots[0]?.marker).toMatch(/^unc-root:/);
            expect(roots[0]?.providerMessageId).toBe(channel.coordinates.thread_ts);
          }
        });
        await test.step("INB-F01-Finish", async () => {
          await fixture.navigate(task);
          await acceptInboxResult(fixture, task);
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
            (await slack.cardState(task.id)).messages.filter(
              (message) =>
                message.channel === "C0INBAUDIT" && message.entity?.description?.includes(SUMMARY),
            ),
          ).toEqual([]);
          // Slack holds the card before the outbox records the send: wait for the record.
          await expect
            .poll(
              async () => {
                const statuses = (await state()).outbox
                  .filter((op) => op.op === "result_card")
                  .map((card) => card.status);
                return statuses.length > 0 && statuses.every((status) => status === "sent");
              },
              { timeout: 60000 },
            )
            .toBe(true);
          const observed = await state();
          const resultDestinations = observed.channels
            .filter((channel) => channel.result)
            .map((channel) => channel.id);
          const cards = observed.outbox.filter((op) => op.op === "result_card");
          expect(resultDestinations).toHaveLength(1);
          expect(cards.length).toBeGreaterThan(0);
          for (const card of cards) {
            expect(resultDestinations).toContain(card.channelId);
            expect(card.status).toBe("sent");
          }
          expect(
            (await state()).outbox.filter(
              (op) => op.status === "failed" || op.status === "unconfirmed",
            ),
          ).toEqual([]);
          expect((await loop.post(request, "alert-one", ALERT)).status()).toBe(202);
          expect((await state()).tasks).toHaveLength(1);
          await assertScriptedTurns(fixture, ["coordinator"], task);
        });
      } finally {
        await slack.close();
      }
    },
  );
});

test("INB-F01 Races: early replies and lost root responses resolve two simultaneous tasks without reposting", async ({
  page,
  request,
}, info) => {
  test.setTimeout(420000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      bindAgentPrograms: true,
      scenario: (id) => {
        unique = id;
        return inboxScenario(id);
      },
    },
    async (fixture) => {
      const inbox = await connectInbox(fixture, unique);
      const { client, projectId, slack } = inbox;
      const armed: { taskId: string; channelId: string }[] = [];
      let diagnosticLoopId: string | undefined;
      try {
        const loop = await webhookLoop(inbox, {
          name: "Parallel alert roots",
          sample: ALERT,
          config: {
            title: "Alert {payload.title}",
            content: "Investigate {payload.service}: {payload.title}",
            channels: [inboxSlackChannel(slack)],
            followups: {
              repeats: { enabled: false, message: "" },
              replies: { enabled: true, message: "Frozen alert reply: {event.text}" },
            },
          },
        });
        diagnosticLoopId = loop.id;
        await loop.post(request, "parallel-first", ALERT);
        await loop.post(request, "parallel-second", { ...ALERT, title: "Second outage" });
        const first = await inbox.task(loop.id);
        const second = await inbox.task(loop.id, 1);
        const state = () => inbox.flow(loop.id);
        const initial = await state();
        const target = (taskId: string) => {
          const channel = initial.channels.find((channel) => channel.taskId === taskId);
          if (!channel) throw new Error("Initial task channel missing");
          return {
            projectId,
            taskId,
            integrationId: slack.projectIntegrationId,
            channelId: channel.id,
          };
        };
        const one = target(first.id);
        const two = target(second.id);
        armed.push(one, two);
        await client.e2e.slackRootPostFault.mutate({ ...one, mode: "hold_response" });
        await client.e2e.slackRootPostFault.mutate({ ...two, mode: "lose_response" });
        const inputs = [
          "First exact alert reply before root confirmation.",
          "Second exact alert reply after response loss.",
        ] as const;
        for (const [task, text] of [
          [first, inputs[0]],
          [second, inputs[1]],
        ] as const) {
          await fixture.program(
            "coordinator",
            idleReplies(
              script()
                .turn(
                  submitsPlan("# Plan\n\nReport the alert and consume its exact thread replies."),
                )
                .on(
                  PLAN_APPROVED,
                  callsTool("list_channels", {}, { saveAs: "channels" }),
                  callsTool("post_to_channel", {
                    channel: bagRef("channels.channels.0.id"),
                    text: `Investigating ${String(task.number)}.`,
                  }),
                  responds("Alert root queued."),
                )
                .on(
                  text,
                  callsTool("list_channels", {}, { saveAs: "replyChannels" }),
                  callsTool("post_to_channel", {
                    channel: bagRef("replyChannels.channels.0.id"),
                    text: `Consumed: ${text}`,
                  }),
                  responds(`Handled: ${text}`),
                ),
            ).build(),
            task,
          );
        }
        await inbox.unpause();
        const firstRemote = await test.step("INB-F01-Race-Early-Root", async () => {
          await expect
            .poll(async () => (await client.e2e.slackRootPostFault.mutate(one)).fault?.waiting, {
              timeout: 60000,
            })
            .toBe(1);
          const remote = await client.e2e.slackRootPostFault.mutate(one);
          expect(remote.posts).toHaveLength(1);
          const root = remote.posts[0];
          if (!root) throw new Error("Held provider root missing");
          const body = JSON.stringify({
            type: "event_callback",
            team_id: slack.workspace.team,
            api_app_id: slack.workspace.appId,
            event_id: `Ev-inb-first-${first.id}`,
            event: {
              type: "message",
              user: slack.workspace.human,
              channel: slack.workspace.channel,
              channel_type: "channel",
              thread_ts: root.ts,
              ts: "1945000001.001000",
              event_ts: "1945000001.001000",
              text: inputs[0],
            },
          });
          await client.e2e.setSlackFakeThread.mutate({
            projectId,
            integrationId: slack.projectIntegrationId,
            channelId: slack.workspace.channel,
            rootTs: root.ts,
            messages: [
              {
                ts: "1945000001.001000",
                threadTs: root.ts,
                userId: slack.workspace.human,
                text: inputs[0],
              },
            ],
          });
          await postSignedSlack(
            request,
            slack.workspace,
            slack.accountIntegrationId,
            "events",
            body,
          );
          await expect
            .poll(
              async () =>
                (
                  await client.e2e.getSlackPublicIngressFixtureState.query({
                    projectId,
                    integrationId: slack.projectIntegrationId,
                    channel: slack.workspace.channel,
                    threadTs: root.ts,
                  })
                ).some((row) => row.status === "held"),
              { timeout: 15000 },
            )
            .toBe(true);
          expect(
            (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", first))).some(
              (turn) => turn.input.includes(inputs[0]),
            ),
          ).toBe(false);
          await client.e2e.slackRootPostFault.mutate({ ...one, mode: null });
          return { root, body };
        });
        await test.step("INB-F01-Race-Lost-Response", async () => {
          await expect
            .poll(async () => (await client.e2e.slackRootPostFault.mutate(two)).fault?.lost, {
              timeout: 40000,
            })
            .toBe(1);
          const remote = await client.e2e.slackRootPostFault.mutate(two);
          expect(remote.posts).toHaveLength(1);
          const root = remote.posts[0];
          if (!root) throw new Error("Lost-response remote root missing");
          expect(root.ts).not.toBe(firstRemote.root.ts);
          await slack.reply(slack.workspace.channel, root.ts, inputs[1]);
          await expect
            .poll(
              async () => (await state()).outbox.find((op) => op.marker === remote.marker)?.status,
              { timeout: 40000 },
            )
            .toBe("unconfirmed");
          const op = (await state()).outbox.find((op) => op.marker === remote.marker);
          if (!op) throw new Error("Unconfirmed root operation missing");
          await fixture.navigate(second);
          await expect(
            page.getByRole("button", { name: "Check if sent", exact: true }),
          ).toHaveCount(0);
          await client.e2e.slackRootPostFault.mutate({ ...two, mode: null });
          await client.e2e.reconcileSlackOutboxFixture.mutate({
            projectId,
            taskId: second.id,
            integrationId: slack.projectIntegrationId,
            opId: op.id,
            now: new Date(Date.now() + 60000).toISOString(),
          });
          await expect
            .poll(
              async () =>
                (await state()).outbox.find((candidate) => candidate.id === op.id)?.status,
              { timeout: 40000 },
            )
            .toBe("sent");
          expect(
            (
              await client.e2e.slackOutboxPostFault.mutate({
                projectId,
                taskId: second.id,
                integrationId: slack.projectIntegrationId,
                opId: op.id,
              })
            ).posts,
          ).toHaveLength(1);
        });
        await test.step("INB-F01-Race-Parallel-Roots", async () => {
          await postSignedSlack(
            request,
            slack.workspace,
            slack.accountIntegrationId,
            "events",
            firstRemote.body,
          );
          for (const [task, own, foreign] of [
            [first, inputs[0], inputs[1]],
            [second, inputs[1], inputs[0]],
          ] as const) {
            await expect
              .poll(
                async () =>
                  (
                    await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task))
                  ).filter((turn) => turn.input.includes(own)).length,
                { timeout: 60000 },
              )
              .toBe(1);
            const turns = await readAgentTurns(
              fixture.fakeAgentDir,
              fixture.branch("coordinator", task),
            );
            expect(turns.some((turn) => turn.input.includes(foreign))).toBe(false);
            await assertScriptedTurns(fixture, ["coordinator"], task);
          }
          await slack.cardPass();
          const observed = await state();
          expect(observed.tasks).toHaveLength(2);
          expect(observed.channels.map((channel) => channel.id).sort()).toEqual(
            initial.channels.map((channel) => channel.id).sort(),
          );
          const roots = observed.outbox.filter((op) => op.op === "create_root");
          expect(roots).toHaveLength(2);
          expect(roots.every((root) => root.status === "sent")).toBe(true);
          expect(new Set(roots.map((root) => root.providerMessageId)).size).toBe(2);
        });
      } catch (error) {
        await test.info().attach("INB-F01-root-fault-state", {
          contentType: "application/json",
          body: Buffer.from(
            JSON.stringify(
              {
                flow: diagnosticLoopId ? await inbox.flow(diagnosticLoopId) : null,
                faults: await Promise.all(
                  armed.map(async (target) => ({
                    target,
                    state: await client.e2e.slackRootPostFault.mutate({
                      projectId,
                      integrationId: slack.projectIntegrationId,
                      ...target,
                    }),
                  })),
                ),
              },
              null,
              2,
            ),
          ),
        });
        throw error;
      } finally {
        for (const target of armed)
          await client.e2e.slackRootPostFault.mutate({
            projectId,
            integrationId: slack.projectIntegrationId,
            ...target,
            mode: null,
          });
        await slack.close();
      }
    },
  );
});
