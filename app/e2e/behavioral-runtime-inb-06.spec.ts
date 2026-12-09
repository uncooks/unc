// INB-F06: DORM-07 parallel report runs.
import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import {
  bagRef,
  callsTool,
  readAgentTurns,
  responds,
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
} from "./helpers/behavioral-inbox";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";

const FIRST = "First weekly report";
const SECOND = "Second weekly report";
const REPLY_ONE = "Please include the payments breakdown.";
const REPLY_TWO = "Please include the billing breakdown.";
const FINISH = "The weekly report is ready for acceptance.";
test("INB-F06 Parallel weekly report roots keep replies isolated through offline delivery and successful reopen", async ({
  page,
}, info) => {
  test.setTimeout(480000);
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
        const loop = await client.loop.create.mutate({
          projectId,
          name: "Weekly reports",
          action: "create",
          runAsUserId: inbox.runAsUserId,
          workflowId: inbox.workflowId,
          runtimeId: slack.runtimeId,
          trigger: {
            provider: "schedule",
            eventTypes: ["tick"],
            authorityConfig: {
              cron: "0 10 * * MON",
              timezone: "America/New_York",
              overlapPolicy: "parallel",
            },
          },
          config: {
            title: "Weekly report {payload.nominalFireAt}",
            content: "Prepare the weekly service report.",
            afterClose: { mode: "reopen", ttlDays: 7 },
            followups: {
              repeats: { enabled: false, message: "" },
              replies: { enabled: true, message: "Weekly reply: {event.text}" },
            },
            channels: [inboxSlackChannel(slack)],
          },
        });
        const scope = { projectId, loopId: loop.id };
        await client.e2e.runScheduleTick.mutate(scope);
        await client.e2e.runScheduleTick.mutate(scope);
        const first = await inbox.task(loop.id);
        const second = await inbox.task(loop.id, 1);
        const reopenText = "please reopen the first weekly report.";
        const addressed = `<@${slack.workspace.bot}> ${reopenText}`;
        const program = (report: string, reply: string) =>
          idleReplies(
            script()
              .turn(
                submitsPlan(
                  "# Plan\n\nPublish the weekly report and consume its exact thread replies.",
                ),
              )
              .on(
                PLAN_APPROVED,
                callsTool("list_channels", {}, { saveAs: "channels" }),
                callsTool("post_to_channel", {
                  channel: bagRef("channels.channels.0.id"),
                  text: report,
                }),
                responds(report),
              )
              .on(
                reply,
                callsTool("list_channels", {}, { saveAs: "replyChannels" }),
                callsTool("post_to_channel", {
                  channel: bagRef("replyChannels.channels.0.id"),
                  text: `Acknowledged: ${reply}`,
                }),
                responds(`Consumed: ${reply}`),
              )
              .on(
                FINISH,
                submitsResult({ command_id: `inb-f06-${report}`, summary: report }),
                responds("Report awaits acceptance."),
              )
              .on(
                reopenText,
                callsTool("list_channels", {}, { saveAs: "reopenedChannels" }),
                callsTool("post_to_channel", {
                  channel: bagRef("reopenedChannels.channels.0.id"),
                  text: "Reopened the first weekly report in its original thread.",
                }),
                responds("Reopened the weekly report."),
              ),
          ).build();
        await fixture.program("coordinator", program(FIRST, REPLY_ONE), first);
        await fixture.program("coordinator", program(SECOND, REPLY_TWO), second);
        const state = () => inbox.flow(loop.id);
        const roots = await test.step("INB-F06-New-Thread", async () => {
          const logical = (await state()).channels
            .map((channel) => ({
              id: channel.id,
              taskId: channel.taskId,
            }))
            .sort((a, b) => a.id.localeCompare(b.id));
          await inbox.unpause();
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await state()).outbox.filter(
                  (op) => op.op === "create_root" && op.status === "sent",
                ).length;
              },
              { timeout: 90000 },
            )
            .toBe(2);
          for (const [task, report] of [
            [first, FIRST],
            [second, SECOND],
          ] as const) {
            await expect
              .poll(
                async () =>
                  (await slack.coreState(task.id)).messages.some((message) =>
                    message.text.includes(report),
                  ),
                { timeout: 60000 },
              )
              .toBe(true);
            await expect
              .poll(
                async () =>
                  (
                    await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task))
                  ).some((turn) =>
                    turn.toolCalls.some(
                      (call) =>
                        call.name === "post_to_channel" &&
                        call.arguments !== null &&
                        typeof call.arguments === "object" &&
                        "text" in call.arguments &&
                        call.arguments.text === report &&
                        !call.error,
                    ),
                  ),
                { timeout: 40000 },
              )
              .toBe(true);
          }
          const observed = await state();
          expect(
            observed.channels
              .map((channel) => ({ id: channel.id, taskId: channel.taskId }))
              .sort((a, b) => a.id.localeCompare(b.id)),
          ).toEqual(logical);
          expect(
            new Set(observed.channels.map((channel) => channel.coordinates.thread_ts)).size,
          ).toBe(2);
          const rootOf = (taskId: string) => {
            const channel = observed.channels.find((channel) => channel.taskId === taskId);
            if (typeof channel?.coordinates.thread_ts !== "string")
              throw new Error("Confirmed report root missing");
            expect(
              observed.claims.some(
                (claim) =>
                  claim.taskId === taskId &&
                  claim.channelId === channel.id &&
                  claim.status === "open",
              ),
            ).toBe(true);
            return { id: channel.id, ts: channel.coordinates.thread_ts };
          };
          return { first: rootOf(first.id), second: rootOf(second.id) };
        });
        await test.step("INB-F06-Reply", async () => {
          await fixture.shutdownRuntime();
          await Promise.all([
            slack.reply(slack.workspace.channel, roots.first.ts, REPLY_ONE),
            slack.reply(slack.workspace.channel, roots.second.ts, REPLY_TWO),
          ]);
          for (const task of [first, second]) {
            await expect
              .poll(
                async () => {
                  const observed = (await slack.coreState(task.id)).ingress;
                  return (
                    observed.pending.length +
                    observed.mailbox.filter((entry) => !entry.drained).length +
                    observed.deliveries.filter((entry) => entry.status === "pending").length
                  );
                },
                { timeout: 40000 },
              )
              .toBeGreaterThan(0)
              .catch(async (error) => {
                const path = info.outputPath("offline-reply-evidence.json");
                await writeFile(path, JSON.stringify(await slack.coreState(task.id), null, 2));
                await info.attach("offline-reply-evidence", {
                  path,
                  contentType: "application/json",
                });
                throw error;
              });
          }
          await fixture.restartRuntime();
          for (const [task, reply, foreign] of [
            [first, REPLY_ONE, REPLY_TWO],
            [second, REPLY_TWO, REPLY_ONE],
          ] as const) {
            await expect
              .poll(
                async () =>
                  (
                    await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task))
                  ).filter((turn) => turn.input.includes(reply)).length,
                { timeout: 60000 },
              )
              .toBe(1);
            const turns = await readAgentTurns(
              fixture.fakeAgentDir,
              fixture.branch("coordinator", task),
            );
            expect(turns.findIndex((turn) => turn.input.includes(reply))).toBeGreaterThan(0);
            expect(turns.some((turn) => turn.input.includes(foreign))).toBe(false);
            expect((await state()).tasks).toHaveLength(2);
          }
        });
        await test.step("INB-F06-After-Close", async () => {
          await slack.reply(slack.workspace.channel, roots.first.ts, FINISH);
          await fixture.navigate(first);
          await acceptInboxResult(fixture, first);
          const owner = { projectId, taskId: first.id };
          const ambient = "An ambient observation must not reopen closed work.";
          await slack.reply(slack.workspace.channel, roots.first.ts, ambient);
          await expect
            .poll(
              async () =>
                (await slack.coreState(first.id)).ingress.deliveries.some(
                  (delivery) => delivery.decision === "ignored" || delivery.decision === "deduped",
                ),
              { timeout: 40000 },
            )
            .toBe(true);
          expect((await client.task.snapshot.query(owner))?.taskState.phase).toBe("closed");
          await slack.reply(slack.workspace.channel, roots.first.ts, addressed);
          await expect
            .poll(
              async () =>
                (
                  await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", first))
                ).some((turn) => turn.input.includes(reopenText)),
              { timeout: 60000 },
            )
            .toBe(true);
          expect((await client.task.snapshot.query(owner))?.taskState).toMatchObject({ cycle: 2 });
          expect((await client.task.snapshot.query(owner))?.taskState.phase).not.toBe("closed");
          const turns = await readAgentTurns(
            fixture.fakeAgentDir,
            fixture.branch("coordinator", first),
          );
          expect(turns.find((turn) => turn.input.includes(reopenText))?.input).toContain("@unc");
          expect(turns.some((turn) => turn.input.includes(ambient))).toBe(false);
          expect(
            (await state()).channels.find((channel) => channel.id === roots.first.id)?.coordinates
              .thread_ts,
          ).toBe(roots.first.ts);
          expect((await state()).outbox.filter((op) => op.op === "create_root")).toHaveLength(2);
          for (const task of [first, second])
            await assertScriptedTurns(fixture, ["coordinator"], task);
        });
      } finally {
        await slack.close();
      }
    },
  );
});
