// Memory/transport portion of SLK-06; core handoff coverage lives in collab-capstone and channel-message.
import { expect, test } from "@playwright/test";
import { callsTool, readAgentTurns, responds, script } from "./helpers/agent-script";
import { idleReplies } from "./helpers/behavioral-programs";
import { required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { connectSlack, slackHub } from "./helpers/behavioral-slack";
import { postSignedSlack } from "./helpers/slack-signed";

const HUB_MEMORY =
  "Export features span backend API and frontend button deliveries; summarize both only after both merges complete.";

test("SLK-06 Direct thread memory survives channel loss and explicit task completion", async ({
  page,
}, testInfo) => {
  test.setTimeout(420_000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      extraFakeGitLab: 1,
      scenario: (id, provider) => {
        unique = id;
        return { ...behavioralScenario(id, provider), tasks: [] };
      },
    },
    async (fixture) => {
      await fixture.boot();
      const { client } = fixture.seeded;
      const projects = await slackHub(fixture, unique);
      const slack = await connectSlack(fixture, { unique, project: projects.hub });
      const projectId = projects.hub.projectId;
      try {
        await client.memory.createKind.mutate({
          projectId,
          name: "convention",
          description: "Reusable ways of working across projects",
        });
        const task = await slack.startThread({
          text: "Record how backend and frontend export deliveries are summarized.",
          program: () =>
            idleReplies(
              script().turn(
                callsTool(
                  "save_memory",
                  {
                    kind: "convention",
                    description: "Cross-project export delivery",
                    content: HUB_MEMORY,
                  },
                  { expectError: "First memory write paused for reflection" },
                ),
                callsTool("save_memory", {
                  kind: "convention",
                  description: "Cross-project export delivery",
                  content: HUB_MEMORY,
                }),
                responds("Recorded the reusable export delivery convention."),
              ),
            ).build(),
        });
        const owner = { projectId, taskId: task.id };
        await expect
          .poll(
            async () =>
              (await client.memory.taskChanges.query(owner)).changes.some(
                (row) =>
                  row.source === "changelog" && row.title === "Cross-project export delivery",
              ),
            { timeout: 120_000 },
          )
          .toBe(true);
        const head = required(
          (await client.memory.taskChanges.query(owner)).changes.find(
            (row) => row.source === "changelog" && row.title === "Cross-project export delivery",
          ),
          "Direct hub memory",
        );
        expect(head.status).toBe("applied");
        expect(
          (await client.memory.taskChanges.query(owner)).changes.filter(
            (row) => row.source === "stage",
          ),
        ).toEqual([]);
        expect(
          (await client.memory.list.query({ projectId })).items.some((row) => row.seq === head.seq),
        ).toBe(true);
        expect((await client.task.resultSlice.query(owner)).currentResult).toBeNull();
        await postSignedSlack(
          page.request,
          slack.workspace,
          slack.accountIntegrationId,
          "events",
          JSON.stringify({
            type: "event_callback",
            team_id: slack.workspace.team,
            api_app_id: slack.workspace.appId,
            event_id: `Ev-conclude-${unique}`,
            event: {
              type: "channel_archive",
              channel: slack.workspace.channel,
              user: slack.workspace.human,
            },
          }),
        );
        await expect
          .poll(
            async () =>
              (await slack.coreState(task.id)).channels.every(
                (channel) => channel.status === "closed",
              ),
            { timeout: 40_000 },
          )
          .toBe(true);
        // Transport loss cannot decide the task or duplicate its direct memory.
        expect((await client.task.snapshot.query(owner))?.taskState.phase).not.toBe("closed");
        expect(
          (await client.memory.taskChanges.query(owner)).changes.find((row) => row.id === head.id)
            ?.status,
        ).toBe("applied");
        expect(
          (await client.memory.list.query({ projectId })).items.some((row) => row.seq === head.seq),
        ).toBe(true);
        // The fixture calls the production terminal writer; no Result is synthesized.
        await client.e2e.closeRunningTaskWithSuccess.mutate(owner);
        await expect
          .poll(
            async () => {
              await client.e2e.dispatchTaskEffects.mutate({
                ...owner,
                kinds: ["memory_stage_publish_direct"],
              });
              return (await client.memory.taskChanges.query(owner)).changes.find(
                (row) => row.id === head.id,
              )?.status;
            },
            { timeout: 120_000 },
          )
          .toBe("applied");
        const shared = required(
          (await client.memory.list.query({ projectId })).items.find((row) => row.seq === head.seq),
          "Global hub memory",
        );
        expect((await client.memory.get.query({ projectId, id: shared.id }))?.content).toBe(
          HUB_MEMORY,
        );
        expect((await client.task.snapshot.query(owner))?.taskState).toMatchObject({
          phase: "closed",
          outcome: "success",
          cycle: 1,
        });
        expect((await client.task.resultSlice.query(owner)).winningAcceptedResult).toBeNull();
        await client.e2e.dispatchTaskEffects.mutate({
          ...owner,
          kinds: ["memory_stage_publish_direct"],
        });
        expect(
          (await client.memory.list.query({ projectId })).items.filter(
            (row) => row.seq === head.seq,
          ),
        ).toHaveLength(1);
        expect(
          (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task))).filter(
            (turn) =>
              turn.input.includes("Your staged memory changes need repair before acceptance."),
          ),
        ).toEqual([]);
        await assertScriptedTurns(fixture, ["coordinator"], task);
      } finally {
        await slack.close();
      }
    },
  );
});
