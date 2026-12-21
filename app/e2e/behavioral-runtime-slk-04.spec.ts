// Covers the actual goal SLK-04 Canvas contract.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  bagRef,
  commits,
  callsTool,
  editsFiles,
  proposesDocument,
  readsDocument,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { releaseObservedCommit, required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, waitForAcceptedResult } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { connectSlack, liveCanvasDocument, slackScenario } from "./helpers/behavioral-slack";
import { memoryChanges } from "./helpers/behavioral-memory";
import { behavioralState } from "./helpers/behavioral-state";
import { createGitLabWebhooks, type GitLabDelivery } from "./helpers/gitlab-webhooks";

const ROLLOUT = ["Enable the flag for staff.", "Enable the flag for everyone."];
const PAUSE = "Pause if the error rate doubles.";
const PATH = "src/rollout/flag.ts";

test("SLK-04 A GitLab merge applies a repository Result's Canvas proposal", async ({
  page,
}, testInfo) => {
  test.setTimeout(600_000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      scenario: (id, provider) => {
        unique = id;
        return {
          ...slackScenario(id, provider),
          memoryKinds: [{ name: "convention", description: "Rollout conventions" }],
        };
      },
    },
    async (fixture) => {
      const provider = required(fixture.provider, "Fake GitLab");
      const { client, projectId } = fixture.seeded;
      const state = behavioralState(fixture);
      const hooks = createGitLabWebhooks({
        provider,
        baseURL: required(testInfo.project.use.baseURL, "Playwright baseURL"),
      });
      const commitGate = fixture.gate("slk-04-commit");
      await fixture.boot({
        deferNavigation: true,
        afterConnect: async () => {
          await hooks.ensureRegistered(client, projectId);
        },
      });
      const slack = await connectSlack(fixture, { unique });
      try {
        const live = await liveCanvasDocument(fixture, slack, {
          title: "Rollout plan",
          paragraphs: ROLLOUT,
        });
        const proposed = [ROLLOUT[0], PAUSE, ROLLOUT[1]];
        await client.document.attach.mutate({
          projectId,
          documentId: live.documentId,
          taskId: fixture.task.id,
          revisionId: live.revisionId,
          role: "dependency",
          agentAccess: "edit",
        });
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(submitsPlan("# Plan\n\nShip the rollout flag and add the pause rule."))
              .on(
                PLAN_APPROVED,
                readsDocument(live.documentRef),
                editsFiles({ [PATH]: "export const rolloutFlag = true;\n" }),
                commits("Add the rollout flag", [PATH]),
                awaitsRelease(commitGate, { timeoutMs: 120_000 }),
                proposesDocument({
                  ref: bagRef("document.ref"),
                  body: proposed.join("\n\n"),
                  rationale: "Add the pause rule the flag needs.",
                }),
                callsTool(
                  "save_memory",
                  { kind: "convention", description: "Rollout pause convention", content: PAUSE },
                  { expectError: "First memory write paused for reflection" },
                ),
                callsTool("save_memory", {
                  kind: "convention",
                  description: "Rollout pause convention",
                  content: PAUSE,
                }),
                submitsResult({
                  command_id: "slk-04-result",
                  summary: "The rollout flag ships with a pause rule.",
                  include: [bagRef("proposal.result_ref")],
                }),
              ),
          ).build(),
        );
        await fixture.navigate();
        await fixture.go();
        const commit = await releaseObservedCommit(fixture, commitGate);
        const mirrorBefore = await slack.mirror(live.task.id, live.documentId);
        const editsBefore = mirrorBefore.fakeSlack.canvasEditCount;
        const bindingId = required(mirrorBefore.binding, "Live Canvas binding").id;
        expect(mirrorBefore.binding).toMatchObject({ state: "live", origin: "owned" });
        const revisions = async () =>
          (
            await client.document.revisions.query({
              projectId,
              documentId: live.documentId,
            })
          ).map(({ id, version, contentHash }) => ({ id, version, contentHash }));
        const beforeRevisions = await revisions();
        const effects = () =>
          client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["result_document_apply"],
            observe: true,
          });
        const sourceLinks = async () =>
          (await slack.coreState(live.task.id)).messages
            .filter(({ text }) => text.includes("Open live editable Canvas"))
            .map(({ channel, ts, threadTs, text }) => ({ channel, ts, threadTs, text }));
        await expect.poll(async () => (await sourceLinks()).length, { timeout: 40_000 }).toBe(1);
        const linksBefore = await sourceLinks();
        expect(linksBefore).toHaveLength(1);
        let delivery: GitLabDelivery | undefined;
        let acceptedReviews = 0;
        let stagedSeq = 0;

        await test.step("SLK-04-Canvas-Waits-For-Merge", async () => {
          const result = required(await state.waitForAttempts(1), "Submitted Result");
          expect(result.attempts[0]?.state).toBe("submitted");
          const head = required(
            (await memoryChanges(fixture)).changes
              .filter((entry) => entry.source === "stage")
              .find((row) => row.description === "Rollout pause convention"),
            "Rollout memory head",
          );
          stagedSeq = head.seq;
          expect(head.status).toBe("pending");
          expect(
            (await client.memory.list.query({ projectId })).items.some(
              (row) => row.seq === stagedSeq,
            ),
          ).toBe(false);
          await expect
            .poll(
              async () => {
                const publication = (await state.results()).currentResult?.attempts[0]?.publication;
                return publication?.state;
              },
              { timeout: 120_000 },
            )
            .toBe("designated");
          const publication = (await state.results()).currentResult?.attempts[0]?.publication;
          expect(publication, JSON.stringify(publication)).toMatchObject({
            state: "designated",
            designation: { submittedHeadSha: commit.sha, pullRequestNumber: 1 },
          });
          const canvas = await slack.canvas(live.documentId);
          expect(canvas.blocks).toEqual(ROLLOUT);
          expect(
            (await slack.mirror(live.task.id, live.documentId)).fakeSlack.canvasEditCount,
          ).toBe(editsBefore);
          const document = await client.document.get.query({
            projectId,
            documentId: live.documentId,
          });
          expect(document.version).toBe(live.version);
          expect(await revisions()).toEqual(beforeRevisions);
          expect(result.attempts[0]?.reviews).toEqual([]);
          expect((await effects()).some((effect) => effect.state === "leased")).toBe(false);
          // An authenticated nonterminal provider update cannot authorize Result application.
          const checking = await hooks.deliver(hooks.mergeRequestHook(1, "checking"));
          expect(checking.status).toBe(200);
          await hooks.replay(checking);
          await client.e2e.runForgeRouting.mutate({ projectId });
          await client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["result_document_apply"],
          });
          expect((await state.results()).currentResult?.attempts[0]).toMatchObject({
            state: "submitted",
            reviews: [],
          });
          expect((await slack.canvas(live.documentId)).blocks).toEqual(ROLLOUT);
          expect(
            (await slack.mirror(live.task.id, live.documentId)).fakeSlack.canvasEditCount,
          ).toBe(editsBefore);
          expect(await revisions()).toEqual(beforeRevisions);
          expect(await sourceLinks()).toEqual(linksBefore);
        });

        await test.step("SLK-04-Provider-Merge-Applies-Canvas", async () => {
          const merged = await provider.mergeOnProvider(1);
          delivery = await hooks.deliver(hooks.mergeRequestHook(1));
          expect(delivery.status).toBe(200);
          await client.e2e.runForgeRouting.mutate({ projectId });
          const accepted = required(await waitForAcceptedResult(fixture), "Accepted Result");
          expect(accepted.attempts).toHaveLength(1);
          expect(accepted.attempts[0]?.reviews).toEqual([
            expect.objectContaining({
              decision: "provider_merge",
              ingress: "git_webhook",
              mergeSha: merged.sha,
            }),
          ]);
          acceptedReviews = accepted.attempts[0]?.reviews.length ?? 0;
          expect((await state.task())?.taskState).toMatchObject({
            phase: "closed",
            outcome: "success",
          });
          await expect
            .poll(async () => (await slack.canvas(live.documentId)).blocks, { timeout: 60_000 })
            .toEqual(proposed);
          expect(
            (await slack.mirror(live.task.id, live.documentId)).fakeSlack.canvasEditCount -
              editsBefore,
          ).toBe(1);
          const document = await client.document.get.query({
            projectId,
            documentId: live.documentId,
          });
          expect(document.body.split(/\n{2,}/).map((block) => block.trim())).toEqual(proposed);
          expect(document.version).toBeGreaterThan(live.version);
          expect((await revisions()).length).toBe(beforeRevisions.length + 1);
          await expect
            .poll(
              async () => {
                await slack.sweep(live.documentId);
                return (await slack.mirror(live.task.id, live.documentId)).binding
                  ?.appliedRevisionId;
              },
              { timeout: 90_000, intervals: [1_000] },
            )
            .toBe(document.revision.id);
          expect((await slack.mirror(live.task.id, live.documentId)).binding).toMatchObject({
            id: bindingId,
            state: "live",
            appliedRevisionId: document.revision.id,
          });
          const completed = await client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["result_document_apply"],
          });
          expect(completed).toHaveLength(1);
          expect(completed[0]).toMatchObject({ state: "succeeded", leaseToken: null });
          expect(await sourceLinks()).toEqual(linksBefore);
        });

        await test.step("SLK-04-Provider-Merge-Applies-Memory", async () => {
          const head = required(
            (await memoryChanges(fixture)).changes
              .filter((entry) => entry.source === "stage")
              .find((row) => row.seq === stagedSeq),
            "Applied rollout memory",
          );
          expect(head.status).toBe("applied");
          const shared = required(
            (await client.memory.list.query({ projectId })).items.find(
              (row) => row.seq === stagedSeq,
            ),
            "Global rollout memory",
          );
          const applied = await client.memory.get.query({ projectId, id: shared.id });
          expect(applied?.content).toBe(PAUSE);
          await hooks.replay(required(delivery, "Merge delivery"));
          expect(await client.memory.get.query({ projectId, id: shared.id })).toEqual(applied);
          expect(
            (await memoryChanges(fixture)).changes
              .filter((entry) => entry.source === "stage")
              .find((row) => row.seq === stagedSeq)?.revision,
          ).toBe(head.revision);
        });

        await test.step("SLK-04-Merge-Replay", async () => {
          const settled = await slack.mirror(live.task.id, live.documentId);
          const settledRevisions = await revisions();
          const settledEffects = await effects();
          const settledResult = required(
            (await state.results()).winningAcceptedResult,
            "Accepted Result",
          );
          const settledLinks = await sourceLinks();
          await hooks.replay(required(delivery, "Merge delivery"));
          await client.e2e.runForgeRouting.mutate({ projectId });
          await client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["result_document_apply"],
          });
          await slack.sweep(live.documentId);
          const replayed = await slack.mirror(live.task.id, live.documentId);
          expect(replayed.fakeSlack.canvasEditCount).toBe(settled.fakeSlack.canvasEditCount);
          expect(replayed.fakeSlack.canvasCreateCount).toBe(settled.fakeSlack.canvasCreateCount);
          expect(replayed.binding).toEqual(settled.binding);
          expect((await slack.canvas(live.documentId)).blocks).toEqual(proposed);
          expect(await revisions()).toEqual(settledRevisions);
          expect(await effects()).toEqual(settledEffects);
          expect(await sourceLinks()).toEqual(settledLinks);
          const accepted = required(
            (await state.results()).winningAcceptedResult,
            "Accepted Result",
          );
          expect(accepted.attempts).toHaveLength(1);
          expect(accepted.attempts[0]?.reviews).toHaveLength(acceptedReviews);
          expect(
            accepted.attempts.map(({ id, state, reviews }) => ({ id, state, reviews })),
          ).toEqual(
            settledResult.attempts.map(({ id, state, reviews }) => ({ id, state, reviews })),
          );
        });
        await assertScriptedTurns(fixture, ["coordinator"]);
        await assertScriptedTurns(fixture, ["coordinator"], live.task);
      } finally {
        await slack.close();
      }
    },
  );
});
