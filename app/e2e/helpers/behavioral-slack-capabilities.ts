import { expect } from "@playwright/test";
import { readAgentTurns } from "./agent-script";
import type { BehavioralRuntime } from "./behavioral-runtime";
import { SLACK_UI_TIMEOUT, type BehavioralSlack, type SlackThreadTask } from "./behavioral-slack";
import { summaryBody } from "@/server/integrations/slack/summary-body";

/** Replays real rendered controls against one runtime-created thread and its owner-private side. */
export async function shareFrozenRuntimeSummary(
  fixture: BehavioralRuntime,
  slack: BehavioralSlack,
  task: SlackThreadTask,
  input: { summary: string; ownerReply: string },
) {
  await expect
    .poll(
      async () => {
        await slack.cardPass();
        return (await slack.coreState(task.id)).offers.filter(
          (row) =>
            row.kind === "breakout" &&
            row.messageTs !== null &&
            row.controls.some((control) => control.actionId === "unc_capability:breakout.open"),
        ).length;
      },
      { timeout: SLACK_UI_TIMEOUT },
    )
    .toBe(1);
  const initial = await slack.coreState(task.id);
  const breakout = initial.offers.find((row) => row.kind === "breakout");
  if (!breakout) throw new Error("Breakout offer missing");
  await slack.pressCore(await slack.control(task.id, breakout.id, "breakout.open"));
  await expect
    .poll(
      async () => {
        await slack.cardPass();
        return (await slack.coreState(task.id)).channels.find((row) => row.side)?.status;
      },
      { timeout: SLACK_UI_TIMEOUT },
    )
    .toBe("active");
  const side = (await slack.coreState(task.id)).channels.find((row) => row.side);
  if (
    typeof side?.coordinates.channel !== "string" ||
    typeof side.coordinates.thread_ts !== "string"
  )
    throw new Error("Private side missing");
  await slack.reply(side.coordinates.channel, side.coordinates.thread_ts, input.ownerReply);
  await expect
    .poll(
      async () => {
        await slack.cardPass();
        return (await slack.coreState(task.id)).offers.filter(
          (row) =>
            row.kind === "summary" &&
            row.messageTs !== null &&
            row.controls.some((control) => control.actionId === "unc_capability:summary.post"),
        ).length;
      },
      { timeout: SLACK_UI_TIMEOUT },
    )
    .toBe(1)
    .catch(async (error: Error) => {
      console.log(
        "SLK-11 ingress diagnostic",
        JSON.stringify((await slack.coreState(task.id)).ingress),
      );
      throw error;
    });
  const ready = await slack.coreState(task.id);
  const offer = ready.offers.find((row) => row.kind === "summary");
  if (!offer) throw new Error("Summary offer missing");
  const main = ready.channels.find((row) => !row.side);
  const publicSummaries = async () =>
    (await slack.coreState(task.id)).messages.filter(
      (row) => row.channel === main?.coordinates.channel && row.text.includes("Shared by "),
    );
  expect(await publicSummaries()).toHaveLength(0);
  const post = await slack.control(task.id, offer.id, "summary.post");
  await slack.pressCore(post, { user: "U_NOT_THE_OWNER" });
  await slack.pressCore(post, { threadTs: task.threadTs });
  await slack.cardPass();
  expect(await publicSummaries()).toHaveLength(0);
  expect(
    (await slack.coreState(task.id)).offers.find((row) => row.id === offer.id)?.grantId,
  ).toBeNull();
  const replay = await slack.pressCore(post);
  await expect
    .poll(
      async () => {
        await slack.cardPass();
        return (await publicSummaries()).length;
      },
      { timeout: SLACK_UI_TIMEOUT },
    )
    .toBe(1);
  const self = await fixture.seeded.client.user.getSelf.query();
  expect((await publicSummaries())[0]).toMatchObject({
    threadTs: task.threadTs,
    text: summaryBody(self?.name ?? "", input.summary),
  });
  await slack.cardPass();
  const settled = await slack.coreState(task.id);
  expect(settled.grants.filter((row) => row.purpose === "summary")).toHaveLength(1);
  expect(settled.offers.find((row) => row.id === offer.id)).toMatchObject({
    state: "posted",
    grantId: expect.any(String),
  });
  await replay();
  await slack.cardPass();
  expect(await publicSummaries()).toHaveLength(1);
  expect((await slack.coreState(task.id)).grants).toEqual(settled.grants);
  expect((await slack.coreState(task.id)).offers).toEqual(settled.offers);
  const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task));
  const tools = turns.flatMap((turn) => turn.toolCalls).find((call) => call.name === "tools/list");
  expect(tools).toBeDefined();
  expect(JSON.stringify(tools?.result)).not.toMatch(/"(?:post_message|offer_summary)"/);
  expect(turns.filter((turn) => turn.input.includes(input.ownerReply))).toHaveLength(1);
  return { breakout, offer, post, side };
}
