// Covers SLK-01 and SLK-03.
import { test } from "@playwright/test";
import { runtimeCanvasMergeJourney } from "./helpers/behavioral-canvas-merge";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { connectSlack, slackScenario } from "./helpers/behavioral-slack";

test("SLK-01 A signed Result-card Accept merges a proposal with a human Canvas edit once", async ({
  page,
}, testInfo) => {
  test.setTimeout(600_000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      scenario: (id) => {
        unique = id;
        return {
          ...slackScenario(id),
          memoryKinds: [{ name: "convention", description: "Release conventions" }],
        };
      },
    },
    async (fixture) => {
      await fixture.boot();
      const slack = await connectSlack(fixture, { unique });
      try {
        await runtimeCanvasMergeJourney(fixture, slack, testInfo, "SLK-01", "hold", true);
      } finally {
        await slack.close();
      }
    },
  );
});

test("SLK-03 A landed Canvas write with a lost response reconciles without redispatch", async ({
  page,
}, testInfo) => {
  test.setTimeout(600_000);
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
        await runtimeCanvasMergeJourney(fixture, slack, testInfo, "SLK-03", "lose_response");
      } finally {
        await slack.close();
      }
    },
  );
});
