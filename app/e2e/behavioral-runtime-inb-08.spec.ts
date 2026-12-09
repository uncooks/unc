// INB-F08.
import { expect, test } from "@playwright/test";
import {
  bagRef,
  callsTool,
  readAgentTurns,
  responds,
  runsCommands,
  script,
} from "./helpers/agent-script";
import { connectInbox, inboxScenario } from "./helpers/behavioral-inbox";
import { idleReplies } from "./helpers/behavioral-programs";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { signedInboxSlack } from "./helpers/behavioral-slack-inbox";

const REQUEST = "Investigate the invoice latency in this channel.";
const REPORT = "The invoice investigation stays in its original Slack thread.";
const CHECKPOINT = "Verify the channel after context-only traffic.";
const FOLLOWUP = "Include the complete regional latency breakdown and invoice IDs.";
test("INB-F08 Signed mention twins converge before assignment and eligible replies reach one exact thread", async ({
  page,
  request,
}, info) => {
  test.setTimeout(360000);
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
      const driver = signedInboxSlack(inbox, request);
      try {
        const task = await test.step("INB-F08-Identity", async () => {
          const mention = await driver.send({ text: REQUEST, directed: true });
          await Promise.all([mention.replay(), mention.replay(), mention.twin()]);
          const task = await driver.task();
          await expect
            .poll(
              async () =>
                (await driver.deliveries(mention)).filter(
                  (row) => row.taskId === task.id && row.decision === "created",
                ).length,
            )
            .toBe(1);
          expect(await driver.tasks()).toHaveLength(1);
          const snapshot = await client.task.snapshot.query({ projectId, taskId: task.id });
          expect(snapshot?.task).toMatchObject({
            source: "slack",
            kind: "collab",
            createdBy: inbox.runAsUserId,
          });
          const core = await slack.coreState(task.id);
          expect(core.channels).toHaveLength(1);
          expect(core.channels[0]).toMatchObject({
            kind: "thread",
            result: true,
            privacy: "public",
            coordinates: { channel: mention.channel, thread_ts: mention.timestamp },
          });
          return { ...task, threadTs: mention.timestamp };
        });
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool("read", { ref: inbox.taskRef(task) }),
                runsCommands(
                  `grep -Fq '${REQUEST}' "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(task.number)}/content.md"`,
                ),
                callsTool("list_channels", {}, { saveAs: "channels" }),
                callsTool("post_to_channel", {
                  channel: bagRef("channels.channels.0.id"),
                  text: REPORT,
                }),
                responds(REPORT),
              )
              .on(
                FOLLOWUP,
                callsTool("list_channels", {}, { saveAs: "replyChannels" }),
                callsTool("post_to_channel", {
                  channel: bagRef("replyChannels.channels.0.id"),
                  text: "Acknowledged the complete regional latency breakdown.",
                }),
                responds("Consumed one full eligible reply."),
              )
              .on(CHECKPOINT, responds("Verified the subsequent eligible channel checkpoint.")),
          ).build(),
          task,
        );
        const reply = await driver.send({ root: task.threadTs, text: FOLLOWUP, directed: true });
        await reply.replay();
        await expect
          .poll(
            async () => {
              await slack.cardPass();
              return (await slack.coreState(task.id)).reactions.some(
                (reaction) =>
                  reaction.action === "add" &&
                  reaction.timestamp === reply.timestamp &&
                  reaction.name === "hourglass_flowing_sand",
              );
            },
            { timeout: 40000 },
          )
          .toBe(true);
        await test.step("INB-F08-Channel", async () => {
          const before = await readAgentTurns(
            fixture.fakeAgentDir,
            fixture.branch("coordinator", task),
          );
          expect(before).toEqual([]);
          await inbox.unpause();
          await expect
            .poll(
              async () =>
                (await slack.coreState(task.id)).messages.some(
                  (message) => message.text === REPORT,
                ),
              { timeout: 60000 },
            )
            .toBe(true);
          const posts = (await slack.coreState(task.id)).messages.filter(
            (message) => message.text === REPORT,
          );
          expect(posts).toHaveLength(1);
          expect(posts[0]).toMatchObject({
            channel: slack.workspace.channel,
            threadTs: task.threadTs,
          });
        });
        await test.step("INB-F08-Continue", async () => {
          await expect
            .poll(
              async () =>
                (
                  await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task))
                ).filter((turn) => turn.input.includes(FOLLOWUP)).length,
              { timeout: 60000 },
            )
            .toBe(1);
          const turns = await readAgentTurns(
            fixture.fakeAgentDir,
            fixture.branch("coordinator", task),
          );
          expect(turns.findIndex((turn) => turn.input.includes(FOLLOWUP))).toBeGreaterThan(0);
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await slack.coreState(task.id)).reactions.some(
                  (reaction) => reaction.action === "add" && reaction.timestamp === reply.timestamp,
                );
              },
              { timeout: 40000 },
            )
            .toBe(true);
          const context = "Automated context must never activate the coordinator.";
          const stranger = "An unmapped nonmember cannot wake the task.";
          const passive = [
            await driver.send({ root: task.threadTs, text: context, bot: true, user: "U_INB_BOT" }),
            await driver.send({ root: task.threadTs, text: stranger, user: "U_INB_STRANGER" }),
          ];
          // Routing settles deliveries independently: both passive rows must be
          // recorded before the checkpoint consumes the context ledger.
          for (const message of passive) {
            await expect
              .poll(
                async () =>
                  (await driver.deliveries(message, message.timestamp)).some(
                    (row) => row.decision === "ignored" && row.reason === "context_only",
                  ),
                { timeout: 40000 },
              )
              .toBe(true);
          }
          const ambient = await driver.send({
            text: "Unaddressed channel traffic must not create a task.",
          });
          // Unaddressed top-level traffic produces no normalized occurrence.
          expect(await driver.deliveries(ambient)).toEqual([]);
          await driver.send({ root: task.threadTs, text: CHECKPOINT });
          await expect
            .poll(
              async () =>
                (
                  await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task))
                ).some((turn) => turn.input.includes(CHECKPOINT)),
              { timeout: 40000 },
            )
            .toBe(true);
          expect(await driver.tasks()).toHaveLength(1);
          const finalTurns = await readAgentTurns(
            fixture.fakeAgentDir,
            fixture.branch("coordinator", task),
          );
          const contextTurns = finalTurns.filter(
            (turn) => turn.input.includes(context) || turn.input.includes(stranger),
          );
          expect(contextTurns).toHaveLength(1);
          const carrier = contextTurns[0];
          if (!carrier) throw new Error("Member context carrier missing");
          expect(carrier.input).toContain(CHECKPOINT);
          const bundles = [
            ...carrier.input.matchAll(
              /<<<previous-channel-context\n([\s\S]*?)\nprevious-channel-context>>>/g,
            ),
          ];
          expect(bundles).toHaveLength(1);
          expect(bundles[0]?.[1]).toContain(context);
          expect(bundles[0]?.[1]).toContain(stranger);
          const outsideContext = carrier.input.replace(
            /<<<previous-channel-context\n[\s\S]*?\nprevious-channel-context>>>/g,
            "",
          );
          expect(outsideContext).not.toContain(context);
          expect(outsideContext).not.toContain(stranger);
          const seed = (await client.loop.list.query({ projectId })).find(
            (row) => row.systemKey === `slack:${slack.accountIntegrationId}:mention`,
          );
          if (!seed) throw new Error("Slack mention seed missing");
          const events = await client.loop.listEvents.query({ loopId: seed.id });
          expect(events.events.some((event) => event.taskId === task.id)).toBe(true);
          expect(JSON.stringify(events)).not.toMatch(/xoxb-|signingSecret|response_url/);
          await assertScriptedTurns(fixture, ["coordinator"], task);
        });
      } finally {
        await slack.close();
      }
    },
  );
});
