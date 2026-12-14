import { acceptRuntimeLibraryProposal } from "./helpers/behavioral-slack-review";
// Covers SLK-07.
import { test } from "@playwright/test";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import {
  connectSlack,
  localDocument,
  proposalThread,
  slackScenario,
} from "./helpers/behavioral-slack";

test("SLK-07 A signed Result-card Accept applies a local document proposal once", async ({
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
      const { client, projectId } = fixture.seeded;
      try {
        const document = await localDocument(fixture, "Release checklist", "Tag the release.");
        const proposal = await proposalThread(slack, {
          prepare: async (task) => {
            await client.document.attach.mutate({
              projectId,
              documentId: document.documentId,
              taskId: task.id,
              revisionId: document.revisionId,
              role: "dependency",
              agentAccess: "edit",
            });
          },
          text: `Add rollback to ${document.documentRef}`,
          documentRef: document.documentRef,
          body: "Tag the release.\n\nRevert the tag to roll back.",
          commandId: "slk-07-local",
        });
        await acceptRuntimeLibraryProposal(fixture, slack, proposal.task, proposal, {
          documentId: document.documentId,
          version: document.version,
          expectedBody: "Revert the tag to roll back.",
        });
      } finally {
        await slack.close();
      }
    },
  );
});
