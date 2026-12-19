import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { taskEntityChangeFrameSchema } from "@/lib/task-entity-frame";
import { createServer } from "node:http";
import { runtimeCanvasMergeJourney } from "./helpers/behavioral-canvas-merge";
import {
  publishedRuntimeCanvas,
  publishSubmittedRuntimeCanvas,
} from "./helpers/behavioral-canvas-publication";
import {
  acceptRuntimeLibraryProposal,
  requestRuntimeResultRepair,
} from "./helpers/behavioral-slack-review";
import { expectPublicationFitsMobile, selectPublication } from "./helpers/slack-canvas-publication";
import {
  connectSlack,
  localDocument,
  proposalThread,
  slackScenario,
  submittedAttempt,
} from "./helpers/behavioral-slack";
import {
  addsWorker,
  finishesAssignment,
  awaitsRelease,
  proposesDocument,
  readsDocument,
  submitsResult,
} from "./helpers/agent-script";
import { inboxSlackChannel } from "./helpers/behavioral-inbox";
// INB-F13.
import { parseUncRef } from "@/lib/unc-ref";
import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expectTaskStateRow } from "./helpers/sidebar";
import {
  bagRef,
  callsTool,
  listsTools,
  readAgentPrompts,
  readAgentTurns,
  responds,
  runsCommands,
  script,
} from "./helpers/agent-script";
import { connectInbox, inboxScenario } from "./helpers/behavioral-inbox";
import { idleReplies } from "./helpers/behavioral-programs";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { ACCEPTED_CARD_STATUS, DOCUMENT_UPDATED_NOTICE } from "./helpers/behavioral-slack";
import { shareFrozenRuntimeSummary } from "./helpers/behavioral-slack-capabilities";
import { signedInboxSlack } from "./helpers/behavioral-slack-inbox";

const SUMMARY = "The imported human checklist and signed evidence are verified. Contact @support.";
const OWNER_REPLY = "Prepare the exact checked evidence summary for the public thread.";

test("INB-F13 Original human Canvas and file survive signed replay, runtime consumption, owner consent and source mutations", async ({
  page,
  request,
}, info) => {
  test.setTimeout(600000);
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
      const suffix = createHash("sha256").update(unique).digest("hex").slice(0, 10).toUpperCase();
      const inbox = await connectInbox(fixture, unique, { workspaceId: `T${suffix}` });
      const { slack, client, projectId } = inbox;
      const driver = signedInboxSlack(inbox, request);
      const fileScope = {
        projectId,
        integrationId: slack.projectIntegrationId,
        ownerProviderUserId: slack.workspace.human,
        namespace: `inb13-${unique}`.slice(0, 64),
        fileId: `F${suffix}`,
      };
      const canvasScope = {
        projectId,
        integrationId: slack.projectIntegrationId,
        namespace: fileScope.namespace,
        workspaceId: slack.workspace.team,
        canvasId: `F${suffix.slice(0, 9)}A`,
      };
      try {
        await driver.publishMention(true);
        const file = await client.e2e.seedSlackHumanFile.mutate({
          ...fileScope,
          filename: "inb13-evidence.txt",
          text: "Complete signed file evidence: reconciliation passed.",
          hold: true,
        });
        await client.e2e.seedSlackHumanCanvas.mutate({
          ...canvasScope,
          requesterExternalUserId: slack.workspace.human,
          title: "Original human checklist",
          bodyHtml: "<p>Human checklist: reconcile the complete evidence.</p>",
        });
        const root = await driver.send({
          text: "Human discussion of the signed reconciliation evidence.",
        });
        const original = await driver.send({
          root: root.timestamp,
          directed: true,
          text: `Verify the original human Canvas <https://app.slack.com/docs/${slack.workspace.team}/${canvasScope.canvasId}> and attached evidence.`,
          files: [file],
        });
        await test.step("INB-F13-Mutation-Files — held external download leaves database checkpoints readable", async () => {
          await expect
            .poll(async () => (await client.e2e.slackHumanFileState.mutate(fileScope)).waiting, {
              timeout: 40000,
            })
            .toBe(1);
          const prepared = await client.e2e.getSlackFilePreparation.query({
            projectId,
            integrationId: slack.projectIntegrationId,
            ownerProviderUserId: slack.workspace.human,
            channel: original.channel,
            messageTs: original.timestamp,
          });
          expect(prepared.attachments).toEqual([
            expect.objectContaining({ status: "pending", attempts: 1, attachmentId: null }),
          ]);
          expect(await driver.tasks()).toHaveLength(0);
          await client.e2e.slackHumanFileState.mutate({ ...fileScope, release: true });
          await Promise.all([original.replay(), original.twin()]);
        });
        const task = await driver.task();
        const owner = { projectId, taskId: task.id };
        const imported = async () => {
          await client.e2e.runSlackDueWorkLane.mutate({
            projectId,
            lane: "slack-canvas-import",
            limit: 8,
          });
          return (await client.task.documentsSlice.query(owner)).documentSidebar.find(
            (row) => row.title === "Original human checklist",
          );
        };
        await expect
          .poll(imported, { timeout: 60000 })
          .toBeDefined()
          .catch(async (error: Error) => {
            console.log(
              "INB-F13 import checkpoint",
              JSON.stringify({
                documents: await client.task.documentsSlice.query(owner),
                remote: await client.e2e.getSlackHumanCanvasState.query(canvasScope),
                ingress: (await slack.coreState(task.id)).ingress,
              }),
            );
            throw error;
          });
        const document = await imported();
        if (!document) throw new Error("Actual imported document missing");
        const ref = parseUncRef(document.documentRef);
        if (ref?.kind !== "document") throw new Error("Actual imported document ref missing");
        const importedDocument = await client.document.get.query({
          projectId,
          seq: ref.documentSequence,
        });
        const documentId = importedDocument.id;
        await test.step("INB-F13-Canvas — authorized original import does not grant a pasted Canvas to the public channel", async () => {
          await expect
            .poll(
              async () => {
                await slack.sweep(documentId);
                await slack.cardPass();
                const mirror = await slack.mirror(task.id, documentId);
                return {
                  binding: mirror.binding,
                  linkPending: mirror.linkPending,
                  grantedToSourceChannel: mirror.grantedToSourceChannel,
                };
              },
              { timeout: 90000 },
            )
            .toMatchObject({
              binding: { state: "live", origin: "imported" },
              linkPending: false,
              grantedToSourceChannel: false,
            });
          expect(
            (await client.task.documentsSlice.query(owner)).documentSidebar.filter(
              (row) => row.title === document.title,
            ),
          ).toHaveLength(1);
          expect((await slack.mirror(task.id, documentId)).fakeSlack.canvasCreateCount).toBe(0);
          expect((await slack.mirror(task.id, documentId)).accessReceipts).toEqual([]);
          expect(
            (await client.e2e.getSlackHumanCanvasState.query(canvasScope)).accessCalls,
          ).not.toContainEqual(
            expect.objectContaining({
              principal: { kind: "channel", id: slack.workspace.channel },
            }),
          );
        });
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                listsTools({ saveAs: "tools" }),
                callsTool("read", { ref: inbox.taskRef(task) }),
                callsTool("read", { ref: document.documentRef }),
                runsCommands(
                  'find "$UNC_AGENT_DIR" -type f -name inb13-evidence.txt -exec grep -Fxq "Complete signed file evidence: reconciliation passed." {} \\; -print | grep -q .',
                ),
                callsTool("list_channels", {}, { saveAs: "inventory" }),
                callsTool("post_to_channel", {
                  channel: bagRef("inventory.channels.0.id"),
                  text: "Continue in DM",
                  offer: "breakout",
                }),
                responds("Verified imported human checklist and complete ordinary file."),
              )
              .on(
                OWNER_REPLY,
                callsTool("list_channels", {}, { saveAs: "side" }),
                callsTool("post_to_channel", {
                  channel: bagRef("side.channels.1.id"),
                  text: SUMMARY,
                  offer: "summary",
                }),
                responds("Prepared immutable owner summary."),
              )
              .onEach(/Channel attached/, responds("Private side attached."))
              .onEach(DOCUMENT_UPDATED_NOTICE, responds("Observed the imported document revision."))
              .onEach(
                /Newest F13|source message deleted/,
                responds("Consumed the original source mutation without routing a new task."),
              ),
          ).build(),
          task,
        );
        await inbox.unpause();
        await test.step("INB-F13-Breakout — exact private owner and frozen summary consent", async () => {
          const shared = await shareFrozenRuntimeSummary(
            fixture,
            slack,
            { ...task, threadTs: root.timestamp },
            { summary: SUMMARY, ownerReply: OWNER_REPLY },
          );

          const close = await slack.control(task.id, shared.side.id, "breakout.revoke");
          await slack.pressCore(close, { user: "U_NOT_THE_OWNER" });
          expect(
            (await slack.coreState(task.id)).channels.find((row) => row.id === shared.side.id)
              ?.status,
          ).toBe("active");
          const replayClose = await slack.pressCore(close);
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                const state = await slack.coreState(task.id);
                return {
                  status: state.channels.find((row) => row.id === shared.side.id)?.status,
                  liveGrants: state.grants.filter((row) => row.revokedAt === null).length,
                  copies: state.messages.filter(
                    (row) => row.channel === root.channel && row.text.includes("Shared by "),
                  ).length,
                };
              },
              { timeout: 40000 },
            )
            .toEqual({ status: "closed", liveGrants: 0, copies: 0 });
          const closed = await slack.coreState(task.id);
          await replayClose();
          await slack.pressCore(shared.post);
          await slack.cardPass();
          expect((await slack.coreState(task.id)).grants).toEqual(closed.grants);
        });
        await test.step("INB-F13-Mutation-Files — original winner and one actual linked attachment", async () => {
          const preparation = await client.e2e.getSlackFilePreparation.query({
            projectId,
            integrationId: slack.projectIntegrationId,
            ownerProviderUserId: slack.workspace.human,
            channel: original.channel,
            messageTs: original.timestamp,
          });
          expect(preparation.attachments).toEqual([
            expect.objectContaining({
              status: "stored",
              attempts: 1,
              attachmentId: expect.any(String),
            }),
          ]);
          expect((await client.e2e.slackHumanFileState.mutate(fileScope)).downloads).toBe(1);
          const editCanvas = { ...canvasScope, canvasId: `F${suffix.slice(0, 9)}B` };
          await client.e2e.seedSlackHumanCanvas.mutate({
            ...editCanvas,
            requesterExternalUserId: slack.workspace.human,
            title: "Edit-only Canvas must not import",
            bodyHtml: "<p>Not part of original admission.</p>",
          });
          await driver.publishMention(false);
          const edit = await original.edit(
            `Newest F13 revision with an edit-only Canvas <https://app.slack.com/docs/${slack.workspace.team}/${editCanvas.canvasId}>`,
          );
          await edit.replay();
          await expect
            .poll(
              async () =>
                (
                  await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task))
                ).filter((turn) => turn.input.includes("Newest F13 revision")).length,
              { timeout: 60000 },
            )
            .toBe(1);
          const deletion = await original.delete();
          await deletion.replay();
          await expect
            .poll(
              async () =>
                (
                  await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task))
                ).filter((turn) => turn.input.includes("source message deleted")).length,
              { timeout: 60000 },
            )
            .toBe(1);
          await client.e2e.runSlackDueWorkLane.mutate({
            projectId,
            lane: "slack-canvas-import",
            limit: 8,
          });
          expect(
            (await client.task.documentsSlice.query(owner)).documentSidebar.some(
              (row) => row.title === "Edit-only Canvas must not import",
            ),
          ).toBe(false);
          expect((await client.e2e.getSlackHumanCanvasState.query(editCanvas)).infoReads).toBe(0);
          expect(await driver.tasks()).toHaveLength(1);
          expect((await client.task.snapshot.query(owner))?.taskState).toMatchObject({
            phase: "execute",
            cycle: 1,
          });
        });
        await assertScriptedTurns(fixture, ["coordinator"], task);
      } finally {
        await client.e2e.slackHumanFileState
          .mutate({ ...fileScope, release: true })
          .catch(() => undefined);
        await slack.close();
      }
    },
  );
});

test("INB-F13 Current repaired Result publishes only after named confirmation while stale review and plain Accept stay fenced", async ({
  page,
}, info) => {
  test.setTimeout(600000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    info,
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
        const self = await client.user.getSelf.query();
        const seed = (await client.loop.list.query({ projectId })).find(
          (row) => row.systemKey === `slack:${slack.accountIntegrationId}:mention`,
        );
        if (!self || !seed?.revision?.workflowId)
          throw new Error("Current Slack mention seed missing");
        const unchecked = "C13UNCHECKED";
        await client.e2e.setSlackFakeChannelMembers.mutate({
          projectId,
          integrationId: slack.projectIntegrationId,
          channel: unchecked,
          members: [slack.workspace.bot, slack.workspace.human],
        });
        await client.loop.publish.mutate({
          loopId: seed.id,
          name: seed.name,
          action: "create",
          runAsUserId: self.id,
          workflowId: seed.revision.workflowId,
          runtimeId: slack.runtimeId,
          trigger: {
            provider: "slack",
            eventTypes: ["slack.mention"],
            authorityConfig: { connectionId: slack.accountIntegrationId },
            conditions: [{ path: "event.command.addressed", op: "eq", value: true }],
          },
          config: {
            title: "{event.text}",
            brief: "{event.text}",
            content: "{event.text}",
            channels: [
              { triggerOrigin: true, result: true },
              inboxSlackChannel(slack, unchecked, false),
            ],
            followups: {
              repeats: { enabled: false, message: "" },
              replies: { enabled: true, message: "{event.text}" },
            },
            afterClose: { mode: "reopen", ttlDays: 7 },
          },
        });
        const document = await localDocument(
          fixture,
          "F13 verified checklist",
          "Verify the evidence.",
        );
        const feedback = "Name the exact rollback command in the replacement.";
        const repairGate = fixture.gate("inb13-review-repair");
        const secondRequest =
          "Record the second verified checkpoint without closing this conversation.";
        const secondSummary = "Second checkpoint: verified rollback and human signoff.";
        const prime = "Post the verification checkpoint explicitly to the unchecked destination.";
        let uncheckedChannelId = "";
        const body = "Verify the evidence.\n\nRevert the release tag to roll back.";
        const proposal = await proposalThread(slack, {
          text: `Improve ${document.documentRef}`,
          documentRef: document.documentRef,
          body: "Verify the evidence.\n\nRoll back if needed.",
          commandId: "inb13-review-first",
          prepare: async (task) => {
            await client.document.attach.mutate({
              projectId,
              taskId: task.id,
              documentId: document.documentId,
              revisionId: document.revisionId,
              role: "dependency",
              agentAccess: "edit",
            });
            const attached = (await slack.coreState(task.id)).channels.find(
              (row) => row.coordinates.channel === unchecked,
            );
            if (!attached) throw new Error("Actual unchecked attachment missing");
            uncheckedChannelId = attached.id;
          },
          extend: (program) =>
            program
              .on(
                secondRequest,
                callsTool(
                  "create_document",
                  {
                    title: "Second verified checkpoint",
                    kind: GENERAL_DOCUMENT_KIND_NAME,
                    body: "Verified rollback and human signoff.",
                    rationale: "Record the second requested checkpoint.",
                  },
                  { saveAs: "secondCheckpoint" },
                ),
                submitsResult({
                  command_id: "inb13-second-checkpoint",
                  summary: secondSummary,
                  include: [bagRef("secondCheckpoint.result_ref")],
                }),
              )
              .on(
                prime,
                callsTool("list_channels", {}),
                callsTool("post_to_channel", {
                  channel: uncheckedChannelId,
                  text: "Explicit verification checkpoint on the unchecked channel.",
                }),
                responds("Posted explicitly without enabling automatic Result routing."),
              )
              .on(
                feedback,
                awaitsRelease(repairGate, { timeoutMs: 120000 }),
                readsDocument(document.documentRef, "latest"),
                proposesDocument({
                  ref: bagRef("latest.ref"),
                  body,
                  rationale: "Use the exact requested rollback command.",
                }),
                submitsResult({
                  command_id: "inb13-review-repaired",
                  summary: "Names the exact rollback command.",
                  include: [bagRef("proposal.result_ref")],
                }),
              ),
        });
        expect(
          (await client.task.snapshot.query({ projectId, taskId: proposal.task.id }))?.task,
        ).toMatchObject({ kind: "collab" });
        await slack.reply(slack.workspace.channel, proposal.task.threadTs, prime);
        await expect
          .poll(
            async () =>
              (await slack.coreState(proposal.task.id)).messages.some(
                (row) =>
                  row.channel === unchecked &&
                  row.text === "Explicit verification checkpoint on the unchecked channel.",
              ),
            { timeout: 40000 },
          )
          .toBe(true);
        const repaired =
          await test.step("INB-F13-Review — preserved signed feedback, one real replacement and stale Accept refusal", async () =>
            requestRuntimeResultRepair(fixture, slack, proposal.task, proposal, {
              feedback,
              repairGate,
            }));
        await test.step("INB-F13-Review — strict-CSP 390px named publication confirmation", async () => {
          const minted = await client.e2e.mintSlackReviewCapability.mutate({
            projectId,
            taskId: proposal.task.id,
            integrationId: slack.projectIntegrationId,
            slackUserId: slack.workspace.human,
          });
          if (minted.kind !== "minted")
            throw new Error("Current real Result embed capability missing");
          await page.setViewportSize({ width: 390, height: 844 });
          const response = await page.goto(minted.path);
          expect(response?.status()).toBe(200);
          const headers = response?.headers();
          expect(headers?.["content-security-policy"]).toContain("default-src 'none'");
          expect(headers?.["content-security-policy"]).toMatch(
            /(?:^|;)\s*script-src 'nonce-[^']+' 'strict-dynamic'(?:;|$)/,
          );
          expect(headers?.["content-security-policy"]).not.toContain("unsafe-eval");
          expect(headers?.["content-security-policy"]).toMatch(
            /(?:^|;)\s*style-src 'self' 'nonce-[^']+'(?:;|$)/,
          );
          expect(headers?.["cache-control"]).toContain("no-store");
          await expect(page.getByTestId("slack-review-publish-primary")).toHaveText("Publish");
          await page.getByTestId("slack-review-publish-chevron").click();
          await expect(page.getByTestId("slack-review-accept-library")).toHaveText(
            "Accept (library only)",
          );
          await page.keyboard.press("Escape");
          await page.getByTestId("slack-review-publish-primary").click();
          const choice = await selectPublication(
            page.locator("body"),
            "F13 verified checklist",
            slack.workspace.channel,
          );
          await expect(choice.form).toContainText(`#channel-${unchecked}`);
          await expectPublicationFitsMobile(page, choice.form);
          expect((await slack.cardState(proposal.task.id)).attempts.at(-1)?.state).toBe(
            "submitted",
          );
          expect(
            (await client.document.get.query({ projectId, documentId: document.documentId }))
              .version,
          ).toBe(document.version);
        });
        await test.step("INB-F13-Review — all usable attached Slack channels include unchecked destinations without disclosure grants", async () => {
          await expect
            .poll(
              async () =>
                (await slack.coreState(proposal.task.id)).channels.filter(
                  (row) => row.status === "active",
                ).length,
              { timeout: 40000 },
            )
            .toBe(2);
          expect((await slack.coreState(proposal.task.id)).channels).toContainEqual(
            expect.objectContaining({
              result: false,
              coordinates: expect.objectContaining({ channel: unchecked }),
            }),
          );
          await publishSubmittedRuntimeCanvas(fixture, slack, {
            task: proposal.task,
            submitted: repaired,
            documentId: document.documentId,
            title: "F13 verified checklist",
            paragraphs: body.split("\n\n"),
            stepName: "INB-F13-Canvas — chosen access and link receipts precede Open Canvas",
            destinationLabels: [`#channel-${slack.workspace.channel}`, `#channel-${unchecked}`],
          });
          expect((await slack.coreState(proposal.task.id)).grants).toEqual([]);
          expect(
            (await client.task.snapshot.query({ projectId, taskId: proposal.task.id }))?.taskState
              .phase,
          ).not.toBe("closed");
        });
        await test.step("INB-F13-Review — two accepted checkpoints remain live until the user's Archive Close selects the latest acceptance", async () => {
          const owner = { projectId, taskId: proposal.task.id };
          const acceptedBefore = (await slack.cardState(proposal.task.id)).attempts;
          expect(acceptedBefore.map((attempt) => attempt.state)).toEqual([
            "changes_requested",
            "accepted",
          ]);
          expect((await client.task.resultSlice.query(owner)).winningAcceptedResult).toBeNull();
          const beforeClaims = (await slack.coreState(proposal.task.id)).subscriptions;
          expect(
            beforeClaims.some(
              (claim) => claim.purpose === "continuation" && claim.status === "open",
            ),
          ).toBe(true);
          expect(beforeClaims.every((claim) => claim.closedAt === null)).toBe(true);
          await slack.reply(slack.workspace.channel, proposal.task.threadTs, secondRequest);
          const second = await submittedAttempt(slack, proposal.task.id, 3);
          const replayAccept = await slack.pressCore(
            await slack.control(proposal.task.id, second.card.id, "result.accept"),
          );
          await slack.waitForCardStatus(proposal.task.id, second.card, ACCEPTED_CARD_STATUS);
          expect((await client.task.snapshot.query(owner))?.taskState).toMatchObject({
            phase: "execute",
            cycle: 1,
          });
          expect(
            (await slack.cardState(proposal.task.id)).attempts.map((attempt) => attempt.state),
          ).toEqual(["changes_requested", "accepted", "accepted"]);
          await fixture.navigate(proposal.task);
          const panel = page.getByRole("button", { name: "Open task panel", exact: true });
          await expect(panel).toBeVisible({ timeout: 40000 });
          await panel.click();
          const taskPanel = page.getByRole("dialog", { name: "Task panel", exact: true });
          await expect(taskPanel).toBeVisible();
          const archive = taskPanel.getByRole("button", { name: "Archive", exact: true });
          await expect(archive).toBeEnabled({ timeout: 40000 });
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                const current = await slack.coreState(proposal.task.id);
                const projection = current.projections.find(
                  (row) => row.attemptId === second.attemptId && row.purpose === "automatic",
                );
                return Boolean(
                  projection &&
                  !projection.refreshRequested &&
                  projection.queuedGeneration === projection.generation &&
                  current.outbox.some(
                    (op) => op.id === projection.lastOpId && op.status === "sent",
                  ),
                );
              },
              { timeout: 40000 },
            )
            .toBe(true);
          const preClose = await slack.coreState(proposal.task.id);
          const latestProjection = preClose.projections.find(
            (row) => row.attemptId === second.attemptId && row.purpose === "automatic",
          );
          if (!latestProjection) throw new Error("Latest accepted Result projection missing");
          const preCloseOps = new Set(preClose.outbox.map((op) => op.id));
          const observer = await page.context().newPage();
          const closedFrames: number[] = [];
          observer.on("websocket", (socket) => {
            socket.on("framereceived", ({ payload }) => {
              try {
                const frame = taskEntityChangeFrameSchema.safeParse(JSON.parse(String(payload)));
                if (
                  frame.success &&
                  frame.data.taskId === proposal.task.id &&
                  frame.data.entity?.phase === "closed" &&
                  frame.data.entity.outcome === "success" &&
                  frame.data.actions.includes("task.actions")
                )
                  closedFrames.push(frame.data.toVersion);
              } catch {
                return;
              }
            });
          });
          try {
            await observer.setViewportSize({ width: 390, height: 844 });
            await observer.goto(page.url());
            const observerPanel = observer.getByRole("button", {
              name: "Open task panel",
              exact: true,
            });
            await expect(observerPanel).toBeVisible({ timeout: 40000 });
            await observerPanel.click();
            await expect(
              observer.getByRole("dialog", { name: "Task panel", exact: true }),
            ).toBeVisible();
            const observerArchive = observer
              .getByRole("dialog", { name: "Task panel", exact: true })
              .getByRole("button", { name: "Archive", exact: true });
            await expect(observerArchive).toBeEnabled({ timeout: 40000 });
            await expect(archive).toHaveClass(/sb-action/);
            for (const removed of [
              "task-close-conversation",
              "sidebar-complete-task",
              "sidebar-retry-failure",
            ])
              await expect(page.getByTestId(removed)).toHaveCount(0);
            await expect(
              taskPanel.getByRole("button", {
                name: /^(Complete|Close conversation|Resume|Retry)/,
              }),
            ).toHaveCount(0);
            await archive.click();
            const confirmation = page.getByRole("alertdialog", {
              name: "Close or cancel task?",
            });
            await expect(confirmation.getByTestId("sidebar-archive-close")).toHaveText(
              "Close task",
            );
            await expect(confirmation.getByTestId("sidebar-archive-cancel")).toHaveText(
              "Cancel task",
            );
            await expect(confirmation).toContainText("latest accepted Result");
            await expect(confirmation).toContainText(
              "becomes final and is posted to the task's Result channels",
            );
            await expect(confirmation).toContainText(
              "Replies in its threads can reopen it for a limited time.",
            );
            await expect(confirmation).not.toContainText("TTL");
            await page.screenshot({ path: info.outputPath("close-conversation-confirmation.png") });
            expect((await client.task.snapshot.query(owner))?.taskState.phase).toBe("execute");
            await confirmation.getByRole("button", { name: "Nevermind", exact: true }).click();
            await expect(confirmation).toHaveCount(0);
            expect((await client.task.snapshot.query(owner))?.taskState.phase).toBe("execute");
            await archive.click();
            let releaseClose!: () => void;
            let closeDispatched = false;
            const held = new Promise<void>((resolve) => {
              releaseClose = resolve;
            });
            const closeUrl = /\/api\/trpc\/.*task\.closeConversation/;
            await page.context().route(closeUrl, async (route) => {
              closeDispatched = true;
              await held;
              await route.continue();
            });
            try {
              await confirmation.getByTestId("sidebar-archive-close").click();
              await expect.poll(() => closeDispatched, { timeout: 40000 }).toBe(true);
              await expect(archive).toBeDisabled();
              await expect(archive.getByRole("status", { name: "Loading" })).toBeVisible();
              await expect(page.getByText("Closing task…", { exact: true })).toHaveCount(0);
              await page.screenshot({ path: info.outputPath("close-conversation-pending.png") });
              expect((await client.task.snapshot.query(owner))?.taskState.phase).toBe("execute");
            } finally {
              releaseClose();
            }
            await expect.poll(() => closedFrames.length, { timeout: 40000 }).toBeGreaterThan(0);
            await expect(observerArchive).toHaveCount(0);
            await expectTaskStateRow(observer, "Outcome", "Completed by user");
          } finally {
            await observer.close();
          }
          await expect
            .poll(async () => (await client.task.snapshot.query(owner))?.taskState.phase, {
              timeout: 40000,
            })
            .toBe("closed");
          expect((await client.task.snapshot.query(owner))?.taskState).toMatchObject({
            outcome: "success",
            cycle: 1,
          });
          const winner = (await client.task.resultSlice.query(owner)).winningAcceptedResult;
          expect(winner?.attempts.at(-1)?.id).toBe(second.attemptId);
          const closed = await slack.coreState(proposal.task.id);
          expect(closed.subscriptions).toHaveLength(beforeClaims.length);
          for (const claim of closed.subscriptions) {
            expect(claim).toMatchObject({
              closureReason: "success",
              closedAt: expect.any(Date),
              closedEventId: expect.any(String),
            });
            expect(claim.status).toBe(claim.purpose === "continuation" ? "reopenable" : "closed");
            if (claim.purpose === "continuation")
              expect(
                new Date(claim.expiresAt ?? "").getTime() -
                  new Date(claim.closedAt ?? "").getTime(),
              ).toBe(7 * 86400000);
          }
          const terminalChannelId = closed.channels.find(
            (channel) => channel.coordinates.channel === slack.workspace.channel,
          )?.id;
          if (!terminalChannelId) throw new Error("Checked terminal channel missing");
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await slack.coreState(proposal.task.id)).outbox.filter(
                  (op) =>
                    op.channelId === terminalChannelId &&
                    op.laneRole === "terminal" &&
                    op.op === "status" &&
                    op.status === "sent",
                ).length;
              },
              { timeout: 40000 },
            )
            .toBe(1);
          // The close must refresh the second attempt, not reuse its pre-close Accepted card.
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                const current = await slack.coreState(proposal.task.id);
                const projection = current.projections.find(
                  (row) => row.id === latestProjection.id,
                );
                const receipt = current.outbox.find((op) => op.id === projection?.lastOpId);
                return Boolean(
                  projection &&
                  projection.attemptId === second.attemptId &&
                  projection.generation > latestProjection.generation &&
                  receipt &&
                  !preCloseOps.has(receipt.id) &&
                  receipt.op === "update" &&
                  receipt.status === "sent" &&
                  receipt.providerMessageId === projection.messageTs &&
                  (await slack.cardState(proposal.task.id)).messages.some(
                    (message) =>
                      message.channel === slack.workspace.channel &&
                      message.ts === receipt.providerMessageId &&
                      message.entity?.description?.includes(secondSummary),
                  ),
                );
              },
              { timeout: 40000 },
            )
            .toBe(true);
          const terminal = await slack.coreState(proposal.task.id);
          expect(
            (await slack.waitForCardStatus(proposal.task.id, second.card, ACCEPTED_CARD_STATUS))
              .entity?.description,
          ).toContain(secondSummary);
          expect(
            terminal.messages.some(
              (message) => message.channel === unchecked && message.text.includes(secondSummary),
            ),
          ).toBe(false);
          const history = await slack.cardState(proposal.task.id);
          await replayAccept();
          await slack.cardPass();
          expect((await slack.cardState(proposal.task.id)).attempts).toEqual(history.attempts);
          expect((await slack.coreState(proposal.task.id)).subscriptions).toEqual(
            terminal.subscriptions,
          );
        });
        await assertScriptedTurns(fixture, ["coordinator"], proposal.task);
      } finally {
        await slack.close();
      }
    },
  );
});

test("INB-F13 Plain signed Accept remains Library-only and never grants Canvas disclosure", async ({
  page,
}, info) => {
  test.setTimeout(420000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    info,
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
        const document = await localDocument(
          fixture,
          "F13 Library-only checklist",
          "Verify the evidence.",
        );
        const body = "Verify the evidence.\n\nRecord the exact verification receipt.";
        const proposal = await proposalThread(slack, {
          text: `Improve ${document.documentRef}`,
          documentRef: document.documentRef,
          body,
          commandId: "inb13-library-only",
          prepare: async (task) => {
            await client.document.attach.mutate({
              projectId,
              taskId: task.id,
              documentId: document.documentId,
              revisionId: document.revisionId,
              role: "dependency",
              agentAccess: "edit",
            });
          },
        });
        await test.step("INB-F13-Review — Library-only signed Accept has no Canvas or disclosure grant", async () => {
          await acceptRuntimeLibraryProposal(fixture, slack, proposal.task, proposal, {
            documentId: document.documentId,
            version: document.version,
            expectedBody: "Record the exact verification receipt.",
          });
          expect((await slack.coreState(proposal.task.id)).grants).toEqual([]);
          expect(
            (await client.document.get.query({ projectId, documentId: document.documentId }))
              .placement,
          ).toBe("library");
        });
        await assertScriptedTurns(fixture, ["coordinator"], proposal.task);
      } finally {
        await slack.close();
      }
    },
  );
});

for (const fault of ["hold", "lose_response"] as const) {
  test(`INB-F13 Canvas later human nonoverlap merges and ${fault} reconciles without duplicate edits`, async ({
    page,
  }, info) => {
    test.setTimeout(600000);
    let unique = "";
    await withBehavioralRuntime(
      page,
      info,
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
          await runtimeCanvasMergeJourney(fixture, slack, info, `INB-F13-Canvas-${fault}`, fault);
        } finally {
          await slack.close();
        }
      },
    );
  });
}

test("INB-F13 Exact unchecked-source receipts survive lost post ACK and authorized repair answers only the frozen input set", async ({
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
      const { slack, client, projectId } = inbox;
      const driver = signedInboxSlack(inbox, request);
      let channelId: string | undefined;
      const fault = () => {
        if (!channelId) throw new Error("Owned receipt channel missing");
        return {
          projectId,
          taskId: task.id,
          integrationId: slack.projectIntegrationId,
          channelId,
          kind: "agent_post" as const,
        };
      };
      const task = { id: "", number: 0, slug: "" };
      try {
        const seed = (await client.loop.list.query({ projectId })).find(
          (row) => row.systemKey === `slack:${slack.accountIntegrationId}:mention`,
        );
        if (!seed?.revision?.workflowId) throw new Error("Mention seed missing");
        const checked = "C13STATUSCHECKED";
        await client.e2e.setSlackFakeChannelMembers.mutate({
          projectId,
          integrationId: slack.projectIntegrationId,
          channel: checked,
          members: [slack.workspace.bot, slack.workspace.human],
        });
        await client.loop.publish.mutate({
          loopId: seed.id,
          name: seed.name,
          action: "create",
          runAsUserId: inbox.runAsUserId,
          workflowId: seed.revision.workflowId,
          runtimeId: slack.runtimeId,
          trigger: {
            provider: "slack",
            eventTypes: ["slack.mention"],
            authorityConfig: { connectionId: slack.accountIntegrationId },
            conditions: [{ path: "event.command.addressed", op: "eq", value: true }],
          },
          config: {
            title: "{event.text}",
            brief: "{event.text}",
            content: "{event.text}",
            channels: [
              { triggerOrigin: true, result: false },
              inboxSlackChannel(slack, checked, true),
            ],
            followups: {
              repeats: { enabled: false, message: "" },
              replies: { enabled: true, message: "{event.text}" },
            },
            afterClose: { mode: "reopen", ttlDays: 7 },
          },
        });
        const first = await driver.send({
          directed: true,
          text: "Verify the first exact receipt before responding.",
        });
        Object.assign(task, await driver.task());
        const origin = (await slack.coreState(task.id)).channels.find(
          (row) => row.coordinates.channel === first.channel,
        );
        if (!origin) throw new Error("Signed source channel missing");
        channelId = origin.id;
        expect(origin.result).toBe(false);
        const postGate = fixture.gate("inb13-status-post");
        const laterGate = fixture.gate("inb13-status-later");
        const report = "Explicit unchecked-source verification, with a lost provider response.";
        const laterText = "This later input must not be answered by the earlier frozen post.";
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool("read", { ref: inbox.taskRef(task) }),
                callsTool("list_channels", {}),
                awaitsRelease(postGate, { timeoutMs: 120000 }),
                callsTool("post_to_channel", { channel: origin.id, text: report }),
                responds("Queued the explicit verification."),
              )
              .on(
                laterText,
                awaitsRelease(laterGate, { timeoutMs: 120000 }),
                responds("Retained the later input without a channel post."),
              ),
          ).build(),
          task,
        );
        await inbox.unpause();
        await fixture.waitForGate(postGate);
        await test.step("INB-F13-Status — unchecked admitted source gets exact receipt reactions, not automatic lifecycle fanout", async () => {
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await slack.coreState(task.id)).reactions.some(
                  (row) => row.timestamp === first.timestamp && row.action === "add",
                );
              },
              { timeout: 40000 },
            )
            .toBe(true);
          const state = await slack.coreState(task.id);
          expect(state.channels).toContainEqual(
            expect.objectContaining({
              result: true,
              coordinates: expect.objectContaining({ channel: checked }),
            }),
          );
          expect(state.messages.filter((row) => row.channel === first.channel)).toEqual([]);
          expect(state.messages.filter((row) => row.channel === checked)).toEqual([]);
          expect(state.channels.find((row) => row.id === origin.id)?.receiptTargets).toContainEqual(
            expect.objectContaining({ messageId: first.timestamp, answered: false }),
          );
        });
        await client.e2e.slackRootPostFault.mutate({ ...fault(), mode: "lose_response" });
        await fixture.release(postGate);
        await expect
          .poll(async () => (await client.e2e.slackRootPostFault.mutate(fault())).fault?.lost, {
            timeout: 40000,
          })
          .toBe(1);
        const operation = async () =>
          (await slack.coreState(task.id)).outbox.find(
            (row) => row.op === "post" && row.channelId === origin.id,
          );
        await expect
          .poll(async () => (await operation())?.status, { timeout: 40000 })
          .toBe("unconfirmed");
        const frozen = await operation();
        if (!frozen) throw new Error("Actual unconfirmed agent post missing");
        expect(frozen.addressedMessageIds).toEqual([first.timestamp]);
        const later = await driver.send({ root: first.timestamp, directed: true, text: laterText });
        await fixture.waitForGate(laterGate);
        await test.step("INB-F13-Status — safe task failure metadata and authorized Check if sent never blindly repost", async () => {
          const rows = await client.integrationOutbox.listForLoop.query({
            loopId: seed.id,
          });
          const failure = rows.find((row) => row.id === frozen.id);
          expect(failure).toMatchObject({
            status: "unconfirmed",
            actions: { checkIfSent: true, retry: false },
            lastErrorCode: expect.any(String),
          });
          expect(JSON.stringify(failure)).not.toMatch(/xoxb-|signingSecret|response_url|botToken/);
          const events = await client.loop.listEvents.query({ loopId: seed.id });
          expect(events.events.some((event) => event.taskId === task.id)).toBe(true);
          expect(JSON.stringify(events)).not.toMatch(/xoxb-|signingSecret|response_url/);
          await fixture.navigate(task);
          await expect(page.getByText("Delivery failures", { exact: true })).toHaveCount(0);
          expect((await client.e2e.slackRootPostFault.mutate(fault())).posts).toHaveLength(1);
          await client.integrationOutbox.checkIfSent.mutate({ opId: frozen.id });
          await client.e2e.slackRootPostFault.mutate({ ...fault(), mode: null });
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await operation())?.status;
              },
              { timeout: 40000 },
            )
            .toBe("sent");
          const state = await slack.coreState(task.id);
          const targets = state.channels.find((row) => row.id === origin.id)?.receiptTargets;
          expect(targets).toContainEqual(
            expect.objectContaining({ messageId: first.timestamp, answered: true }),
          );
          expect(targets).toContainEqual(
            expect.objectContaining({ messageId: later.timestamp, answered: false }),
          );
          expect((await operation())?.addressedMessageIds).toEqual(frozen.addressedMessageIds);
          expect(state.messages.filter((row) => row.text === report)).toHaveLength(1);
          expect(state.messages.filter((row) => row.channel === first.channel)).toEqual([
            expect.objectContaining({ text: report, threadTs: first.timestamp }),
          ]);
          expect(state.messages.filter((row) => row.channel === checked)).toEqual([]);
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await slack.coreState(task.id)).reactions.some(
                  (row) => row.timestamp === later.timestamp && row.action === "add",
                );
              },
              { timeout: 40000 },
            )
            .toBe(true);
        });
        await fixture.release(laterGate);
        await assertScriptedTurns(fixture, ["coordinator"], task);
      } finally {
        if (channelId) await client.e2e.slackRootPostFault.mutate({ ...fault(), mode: null });
        await slack.close();
      }
    },
  );
});

test("INB-F13 Unavailable ordinary file exhausts bounded preparation and reaches the real assignment without arbitrary URL fetches", async ({
  page,
  request,
}, info) => {
  test.setTimeout(360000);
  let unique = "";
  let arbitraryRequests = 0;
  const tripwire = createServer((_request, response) => {
    arbitraryRequests++;
    response.end("This location must not be fetched.");
  });
  await new Promise<void>((resolve) => {
    tripwire.listen(0, "127.0.0.1", resolve);
  });
  const address = tripwire.address();
  if (!address || typeof address === "string") throw new Error("File URL tripwire missing");
  const forgedUrl = `http://127.0.0.1:${String(address.port)}/untrusted-download`;
  try {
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
        const { slack, client, projectId } = inbox;
        const driver = signedInboxSlack(inbox, request);
        try {
          const message = await driver.send({
            directed: true,
            text: "Report the unavailable evidence without trusting its download location.",
            files: [
              {
                id: "F13UNAVAILABLE",
                name: "unavailable-evidence.txt",
                mimetype: "text/plain",
                size: 32,
                url_private_download: forgedUrl,
              },
            ],
          });
          await message.replay();
          const scope = {
            projectId,
            integrationId: slack.projectIntegrationId,
            ownerProviderUserId: slack.workspace.human,
            channel: message.channel,
            messageTs: message.timestamp,
          };
          const prepared = () => client.e2e.getSlackFilePreparation.query(scope);
          await test.step("INB-F13-Mutation-Files — one trusted resource refusal, one unavailable note and no arbitrary network request", async () => {
            await expect
              .poll(async () => (await prepared()).attachments[0], { timeout: 60000 })
              .toMatchObject({
                status: "failed",
                attempts: 1,
                attachmentId: null,
                lastError: "attachment_preparation_failed",
              });
            expect(arbitraryRequests).toBe(0);
          });
          const task = await driver.task();
          await fixture.program(
            "coordinator",
            idleReplies(
              script().turn(
                callsTool("read", { ref: inbox.taskRef(task) }),
                runsCommands(
                  `test "$(grep -Fc 'Attachment unavailable: unavailable-evidence.txt' "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(task.number)}/content.md")" = 1`,
                  `! grep -Eq 'untrusted-download|upload://' "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(task.number)}/content.md"`,
                ),
                responds(
                  "The ordinary file is unavailable; its untrusted download location is not used.",
                ),
              ),
            ).build(),
            task,
          );
          await inbox.unpause();
          await expect
            .poll(
              async () =>
                (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task)))
                  .length,
              { timeout: 60000 },
            )
            .toBeGreaterThan(0);
          await assertScriptedTurns(fixture, ["coordinator"], task);
          const checkpoint = (await prepared()).attachments;
          await Promise.all([message.replay(), message.twin()]);
          expect((await prepared()).attachments).toEqual(checkpoint);
          expect(await driver.tasks()).toHaveLength(1);
          expect(arbitraryRequests).toBe(0);
        } finally {
          await slack.close();
        }
      },
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      tripwire.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});

test("INB-F13 Conflicting human Canvas edit requests exact-ref repair before a real replacement can apply", async ({
  page,
}, info) => {
  test.setTimeout(600000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    info,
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
        const original = ["Tag the release.", "Check the release artifacts."];
        const human = ["Obtain the release owner's signoff before tagging.", original[1]];
        const repaired = [...human, "Revert the tag to roll back."];
        const live = await publishedRuntimeCanvas(fixture, slack, {
          title: "Conflicting release checklist",
          paragraphs: original,
          stepName: "INB-F13-Canvas — actual published prerequisite for overlap repair",
        });
        const scope = { projectId, documentId: live.documentId };
        const repairGate = fixture.gate("inb13-canvas-conflict-repair");
        const feedback = "The approved document changed after this proposal was created.";
        const proposal = await proposalThread(slack, {
          text: `Change the release step in ${live.documentRef}`,
          documentRef: live.documentRef,
          body: ["Tag the release immediately.", original[1]].join("\n\n"),
          commandId: "inb13-conflict-first",
          prepare: async (task) => {
            await client.document.attach.mutate({
              ...scope,
              taskId: task.id,
              revisionId: live.revisionId,
              role: "dependency",
              agentAccess: "edit",
            });
          },
          extend: (program) =>
            program.on(
              feedback,
              awaitsRelease(repairGate, { timeoutMs: 120000 }),
              readsDocument(live.documentRef, "repairBase"),
              proposesDocument({
                ref: bagRef("repairBase.ref"),
                body: repaired.join("\n\n"),
                rationale: "Preserve the human signoff requirement and add rollback.",
              }),
              submitsResult({
                command_id: "inb13-conflict-repaired",
                summary: "Preserves the human edit.",
                include: [bagRef("proposal.result_ref")],
              }),
            ),
        });
        await slack.editCanvas(live.documentId, {
          operation: "replace_matching_block",
          containsText: "Tag the release.",
          markdown: "Obtain the release owner's signoff before tagging.",
        });
        const editsBefore = (await slack.mirror(live.task.id, live.documentId)).fakeSlack
          .canvasEditCount;
        const accept = await slack.control(proposal.task.id, proposal.card.id, "result.accept");
        const replay = await slack.pressCore(accept);
        await fixture.waitForGate(repairGate);
        await test.step("INB-F13-Canvas — conflicting provider bytes remain untouched and real repair preserves the exact current reference", async () => {
          expect((await slack.cardState(proposal.task.id)).attempts[0]?.state).toBe(
            "changes_requested",
          );
          expect((await slack.canvas(live.documentId)).blocks).toEqual(human);
          expect(
            (await slack.mirror(live.task.id, live.documentId)).fakeSlack.canvasEditCount,
          ).toBe(editsBefore);
          const prompts = await readAgentPrompts(
            fixture.fakeAgentDir,
            fixture.branch("coordinator", proposal.task),
          );
          const repair = prompts.find((prompt) => prompt.promptText?.includes(feedback));
          expect(repair?.promptText).toContain(`doc get ${live.documentRef}`);
          const before = await slack.coreState(proposal.task.id);
          await replay();
          await slack.cardPass();
          expect((await slack.coreState(proposal.task.id)).reviews).toEqual(before.reviews);
          expect((await slack.canvas(live.documentId)).blocks).toEqual(human);
        });
        await fixture.release(repairGate);
        const replacement = await submittedAttempt(slack, proposal.task.id, 2);
        expect(replacement.card.attemptId).not.toBe(proposal.card.attemptId);
        await replay();
        expect((await slack.cardState(proposal.task.id)).attempts.at(-1)?.state).toBe("submitted");
        const replayReplacement = await slack.pressCore(
          await slack.control(proposal.task.id, replacement.card.id, "result.accept"),
        );
        await slack.waitForCardStatus(proposal.task.id, replacement.card, ACCEPTED_CARD_STATUS);
        expect((await slack.canvas(live.documentId)).blocks).toEqual(repaired);
        expect((await client.document.get.query(scope)).body.split(/\n{2,}/)).toEqual(repaired);
        const accepted = (await slack.cardState(proposal.task.id)).attempts;
        await replayReplacement();
        await slack.cardPass();
        expect((await slack.cardState(proposal.task.id)).attempts).toEqual(accepted);
        expect((await slack.canvas(live.documentId)).blocks).toEqual(repaired);
        await assertScriptedTurns(fixture, ["coordinator"], proposal.task);
        await assertScriptedTurns(fixture, ["coordinator"], live.task);
      } finally {
        await slack.close();
      }
    },
  );
});

test("INB-F13 Explicit role addressing precedes a real worker-offered private side recipient", async ({
  page,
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
        const scenario = slackScenario(id);
        scenario.roles.push({
          name: "worker",
          description: "Owns the delegated private conversation",
          systemPrompt: "Handle the scripted private conversation.",
          adapter: "opencode",
          model: "fake/scripted",
        });
        scenario.workflow.roleNames.push("worker");
        return scenario;
      },
    },
    async (fixture) => {
      await fixture.boot();
      const slack = await connectSlack(fixture, { unique });
      const direct = "Unaddressed worker-private recipient proof.";
      const explicit = "@Slack-coordinator explicit private role precedence proof.";
      const publicReply = "Ordinary public reply stays with the coordinator.";
      try {
        const task = await slack.startThread({
          text: "Delegate a private follow-up to the worker.",
          prepare: async (owner) => {
            await fixture.program(
              "worker_2",
              idleReplies(
                script()
                  .turn(
                    callsTool("list_channels", {}, { saveAs: "initial" }),
                    callsTool("post_to_channel", {
                      channel: bagRef("initial.channels.0.id"),
                      text: "Continue with the worker",
                      offer: "breakout",
                    }),
                    finishesAssignment({ outcome: "Offered my exact private side." }),
                    responds("Ready for the private follow-up."),
                  )
                  .on(
                    direct,
                    callsTool("list_channels", {}, { saveAs: "sideInventory" }),
                    callsTool("post_to_channel", {
                      channel: bagRef("sideInventory.channels.1.id"),
                      text: "The worker received the unaddressed private reply.",
                    }),
                    responds("Handled the side as its offering recipient."),
                  )
                  .onEach(/Channel attached/, responds("Worker side attached.")),
              ).build(),
              owner,
            );
          },
          program: () =>
            idleReplies(
              script()
                .turn(
                  addsWorker({
                    agentId: "worker",
                    assignments: ["Offer and own the private follow-up."],
                  }),
                  responds("Delegated the private follow-up."),
                )
                .onEach(
                  /\[assignment #\d+ finished\] by worker_2/,
                  responds("The private side offer is ready."),
                )
                .on(explicit, responds("The explicit role overrides the side's worker recipient."))
                .on(publicReply, responds("The public reply stays coordinator-routed."))
                .onEach(/Channel attached/, responds("Observed the new private side.")),
            ).build(),
        });
        await test.step("INB-F13-Breakout — genuine worker offer, exact side, unaddressed worker then explicit role then public coordinator", async () => {
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await slack.coreState(task.id)).offers.filter(
                  (offer) => offer.kind === "breakout" && offer.messageTs !== null,
                ).length;
              },
              { timeout: 40000 },
            )
            .toBe(1);
          const offer = (await slack.coreState(task.id)).offers.find(
            (row) => row.kind === "breakout",
          );
          if (!offer) throw new Error("Worker breakout offer missing");
          await slack.pressCore(await slack.control(task.id, offer.id, "breakout.open"));
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await slack.coreState(task.id)).channels.find((channel) => channel.side)
                  ?.status;
              },
              { timeout: 40000 },
            )
            .toBe("active");
          const side = (await slack.coreState(task.id)).channels.find((channel) => channel.side);
          if (
            typeof side?.coordinates.channel !== "string" ||
            typeof side.coordinates.thread_ts !== "string"
          )
            throw new Error("Worker side not materialized");
          const turns = (handle: string) =>
            readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle, task));
          await slack.reply(side.coordinates.channel, side.coordinates.thread_ts, direct);
          await expect
            .poll(
              async () =>
                (await turns("worker_2")).filter((turn) => turn.input.includes(direct)).length,
              { timeout: 40000 },
            )
            .toBe(1);
          await slack.reply(side.coordinates.channel, side.coordinates.thread_ts, explicit);
          await expect
            .poll(
              async () =>
                (await turns("coordinator")).filter((turn) => turn.input.includes(explicit)).length,
              { timeout: 40000 },
            )
            .toBe(1);
          expect((await turns("worker_2")).some((turn) => turn.input.includes(explicit))).toBe(
            false,
          );
          await slack.reply(slack.workspace.channel, task.threadTs, publicReply);
          await expect
            .poll(
              async () =>
                (await turns("coordinator")).filter((turn) => turn.input.includes(publicReply))
                  .length,
              { timeout: 40000 },
            )
            .toBe(1);
          expect((await turns("worker_2")).some((turn) => turn.input.includes(publicReply))).toBe(
            false,
          );
          expect(
            (
              await fixture.seeded.client.task.snapshot.query({
                projectId: fixture.seeded.projectId,
                taskId: task.id,
              })
            )?.taskState.phase,
          ).not.toBe("closed");
        });
        await assertScriptedTurns(fixture, ["coordinator", "worker_2"], task);
      } finally {
        await slack.close();
      }
    },
  );
});
