// Covers SLK-11.
// Linked dev handoff, terminal notices and code merges are owned by the Handoff child.
import { test } from "@playwright/test";
import { bagRef, callsTool, listsTools, responds, script } from "./helpers/agent-script";
import { idleReplies } from "./helpers/behavioral-programs";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { connectSlack, slackScenario } from "./helpers/behavioral-slack";
import { shareFrozenRuntimeSummary } from "./helpers/behavioral-slack-capabilities";

const SUMMARY = "The export API and export button are ready. Contact @support for rollout.";
const OWNER_REPLY = "Please prepare the export summary for the public thread.";

test("SLK-11 A private breakout shares a frozen summary only after owner consent", async ({
  page,
}, testInfo) => {
  test.setTimeout(420_000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      scenario: (id) => {
        unique = id;
        return slackScenario(id);
      },
    },
    async (fixture) => {
      await fixture.boot();
      const slack = await connectSlack(fixture, { unique });
      try {
        const task = await slack.startThread({
          text: "Continue in DM to prepare an export summary.",
          program: () =>
            idleReplies(
              script()
                .turn(
                  listsTools({ saveAs: "tools" }),
                  callsTool("list_channels", {}, { saveAs: "inventory" }),
                  callsTool("post_to_channel", {
                    channel: bagRef("inventory.channels.0.id"),
                    text: "Continue in DM",
                    offer: "breakout",
                  }),
                  responds("Continue in the owner-private thread."),
                )
                .on(
                  OWNER_REPLY,
                  callsTool("list_channels", {}, { saveAs: "withSide" }),
                  callsTool("post_to_channel", {
                    channel: bagRef("withSide.channels.1.id"),
                    text: SUMMARY,
                    offer: "summary",
                  }),
                  responds("The private preview is ready for your consent."),
                )
                .onEach(/Channel attached/, responds("Private channel attached.")),
            ).build(),
        });
        await shareFrozenRuntimeSummary(fixture, slack, task, {
          summary: SUMMARY,
          ownerReply: OWNER_REPLY,
        });
      } finally {
        await slack.close();
      }
    },
  );
});
