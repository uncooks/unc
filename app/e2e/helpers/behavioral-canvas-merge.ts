import { callsTool } from "./agent-script";
import { memoryClient, memoryChanges } from "./behavioral-memory";
import { required } from "./behavioral-result-cases";
import { writeFile } from "node:fs/promises";
import { expect, test, type TestInfo } from "@playwright/test";
import { screenshotPath } from "./slack-result-task";
import { assertScriptedTurns } from "./behavioral-result-evidence";
import { publishedRuntimeCanvas } from "./behavioral-canvas-publication";
import type { BehavioralRuntime } from "./behavioral-runtime";
import {
  ACCEPTED_CARD_STATUS,
  proposalThread,
  SLACK_UI_TIMEOUT,
  type BehavioralSlack,
} from "./behavioral-slack";

/** Real runtime Result application against a later human edit, with a physical provider write barrier. */
export async function runtimeCanvasMergeJourney(
  fixture: BehavioralRuntime,
  slack: BehavioralSlack,
  testInfo: TestInfo,
  stepPrefix = "SLK-01",
  fault: "hold" | "lose_response" = "hold",
  includeMemory = false,
) {
  const { client, projectId } = fixture.seeded;
  let heldDocumentId: string | undefined;
  try {
    const original = ["Tag the release.", "Check the release artifacts."];
    const rollback = "Revert the tag to roll back.";
    const humanNote = "The release owner checks the status page.";
    const proposed = [original[0], rollback, original[1]];
    const merged = [...proposed, humanNote];
    const live = await publishedRuntimeCanvas(fixture, slack, {
      title: "Release checklist",
      paragraphs: original,
      stepName: `${stepPrefix}-Published-Canvas`,
    });
    const documentScope = { projectId, documentId: live.documentId };
    const revisions = async () =>
      (await client.document.revisions.query(documentScope)).map(
        ({ id, version, contentHash }) => ({ id, version, contentHash }),
      );
    const initialRevisions = await revisions();
    const published = await slack.mirror(live.task.id, live.documentId);
    const bindingId = published.binding?.id;
    if (!bindingId) throw new Error("Published Canvas has no live binding");
    const editsBefore = published.fakeSlack.canvasEditCount;
    const linksBefore = (await slack.coreState(live.task.id)).messages.filter(({ text }) =>
      text.includes("Open live editable Canvas"),
    );
    expect(linksBefore).toHaveLength(1);
    const proposal = await proposalThread(slack, {
      text: `Add rollback to ${live.documentRef}`,
      documentRef: live.documentRef,
      body: proposed.join("\n\n"),
      commandId: `${stepPrefix.toLowerCase()}-canvas-rollback`,
      beforeSubmit: includeMemory
        ? [
            callsTool(
              "save_memory",
              { kind: "convention", description: "Release rollback convention", content: rollback },
              { expectError: "First memory write paused for reflection" },
            ),
            callsTool("save_memory", {
              kind: "convention",
              description: "Release rollback convention",
              content: rollback,
            }),
          ]
        : [],
      // The member grants edit scope through the real human document attachment API.
      prepare: async (task) => {
        await client.document.attach.mutate({
          ...documentScope,
          taskId: task.id,
          revisionId: live.revisionId,
          role: "dependency",
          agentAccess: "edit",
        });
      },
    });
    const direct = includeMemory
      ? required(
          (await memoryChanges(fixture, proposal.task)).changes.find(
            (row) => row.source === "changelog" && row.title === "Release rollback convention",
          ),
          "Direct release memory",
        )
      : null;
    if (direct)
      await test.step(`${stepPrefix}-Thread-Memory-Direct`, async () => {
        expect(direct.status).toBe("applied");
        expect(
          (await memoryChanges(fixture, proposal.task)).changes.filter(
            (row) => row.source === "stage",
          ),
        ).toEqual([]);
        expect(
          await (
            await memoryClient(fixture, proposal.task)
          ).callToolText("get_memory", { id: direct.seq }),
        ).toContain(rollback);
        expect(
          await (
            await memoryClient(fixture, live.task)
          ).callToolText("get_memory", { id: direct.seq }),
        ).toContain(rollback);
        expect(
          (await client.memory.list.query({ projectId })).items.some(
            (row) => row.seq === direct.seq,
          ),
        ).toBe(true);
      });
    const effectScope = {
      projectId,
      taskId: proposal.task.id,
      kinds: ["result_document_apply"] as const,
    };
    const effects = () =>
      client.e2e.dispatchTaskEffects.mutate({
        ...effectScope,
        kinds: [...effectScope.kinds],
        observe: true,
      });
    const accept = await slack.control(proposal.task.id, proposal.card.id, "result.accept");
    await test.step(`${stepPrefix}-Proposal-Waits-For-Accept`, async () => {
      expect((await slack.cardState(proposal.task.id)).attempts).toHaveLength(1);
      expect((await slack.cardState(proposal.task.id)).attempts[0]?.state).toBe("submitted");
      expect((await slack.canvas(live.documentId)).blocks).toEqual(original);
      expect((await slack.mirror(live.task.id, live.documentId)).fakeSlack.canvasEditCount).toBe(
        editsBefore,
      );
      expect(await revisions()).toEqual(initialRevisions);
      expect((await client.document.get.query(documentScope)).version).toBe(live.version);
      if (fault === "hold") {
        const beforeRefusal = await slack.coreState(proposal.task.id);
        // Both requests carry the actual rendered capability, but neither has its actor/channel authority.
        await slack.pressCore(accept, { user: "U_UNMAPPED_SLK01" });
        const wrongThread = await slack.pressCore(accept, { threadTs: live.task.threadTs });
        // The routing worker can claim the admitted press before its request does; that request
        // answers "still processing". Pressing again replays the decided refusal, as a human would.
        await expect
          .poll(
            async () => {
              await slack.cardPass();
              const count = (await slack.coreState(proposal.task.id)).refusedCount;
              if (count <= beforeRefusal.refusedCount) await wrongThread();
              return count;
            },
            { timeout: SLACK_UI_TIMEOUT },
          )
          .toBeGreaterThan(beforeRefusal.refusedCount);
        const refused = await slack.coreState(proposal.task.id);
        expect(refused.reviews).toEqual(beforeRefusal.reviews);
        expect((await slack.cardState(proposal.task.id)).attempts[0]?.state).toBe("submitted");
        expect((await slack.canvas(live.documentId)).blocks).toEqual(original);
        expect((await slack.mirror(live.task.id, live.documentId)).fakeSlack.canvasEditCount).toBe(
          editsBefore,
        );
        expect(await revisions()).toEqual(initialRevisions);
        expect((await effects()).some(({ state }) => state === "leased")).toBe(false);
      }
    });

    // The human changes Slack itself. Do not pull through document.get before acceptance.
    await slack.editCanvas(live.documentId, {
      operation: "insert_at_end",
      markdown: humanNote,
    });
    expect((await slack.canvas(live.documentId)).blocks).toEqual([...original, humanNote]);
    heldDocumentId = live.documentId;
    await slack.canvasEditFault(
      live.documentId,
      fault === "hold" ? { mode: "hold" } : { mode: "lose_response", remaining: 1 },
    );
    const replay = await slack.pressCore(accept);
    if (fault === "hold")
      await test.step(`${stepPrefix}-Accept-Applying-Documents`, async () => {
        await expect
          .poll(async () => (await slack.canvasEditFault(live.documentId))?.waiting ?? 0, {
            timeout: 60_000,
          })
          .toBeGreaterThan(0);
        const pending = await slack.waitForCardStatus(
          proposal.task.id,
          proposal.card,
          "Applying changes",
        );
        expect(pending.ts).toBe(proposal.card.messageTs);
        expect((await slack.cardState(proposal.task.id)).attempts[0]?.state).toBe("submitted");
        const inFlight = await effects();
        expect(inFlight).toHaveLength(1);
        expect(inFlight[0]).toMatchObject({ state: "leased" });
        expect(inFlight[0]?.leaseToken).toEqual(expect.any(String));
        // The real provider request is leased, but its body has not applied while the barrier holds.
        expect((await slack.canvas(live.documentId)).blocks).toEqual([...original, humanNote]);
        expect((await slack.mirror(live.task.id, live.documentId)).fakeSlack.canvasEditCount).toBe(
          editsBefore + 1,
        );
      });
    if (fault === "hold") {
      await slack.canvasEditFault(live.documentId, null);
      heldDocumentId = undefined;
    } else {
      await test.step(`${stepPrefix}-Lost-Write-Response-Reconciles`, async () => {
        await expect
          .poll(async () => (await slack.canvasEditFault(live.documentId))?.lost, {
            timeout: 60000,
          })
          .toBe(1);
        expect((await slack.canvas(live.documentId)).blocks).toEqual(merged);
      });
    }
    await test.step(
      fault === "lose_response"
        ? `${stepPrefix}-Read-Back-Confirms`
        : `${stepPrefix}-Accept-Merges-Human-Canvas-Edit`,
      async () => {
        const accepted = await slack
          .waitForCardStatus(proposal.task.id, proposal.card, ACCEPTED_CARD_STATUS)
          .catch(async (error: Error) => {
            const path = screenshotPath(`${stepPrefix.toLowerCase()}-application-state.json`);
            await writeFile(
              path,
              JSON.stringify(
                {
                  effects: await effects(),
                  mirror: await slack.mirror(live.task.id, live.documentId),
                  canvas: await slack.canvas(live.documentId),
                  core: await slack.coreState(proposal.task.id),
                  cards: await slack.cardState(proposal.task.id),
                },
                null,
                2,
              ),
            );
            await testInfo.attach(`${stepPrefix.toLowerCase()}-application-state`, {
              path,
              contentType: "application/json",
            });
            throw error;
          });
        expect(accepted.ts).toBe(proposal.card.messageTs);
        expect(accepted.entity?.primaryActions).toEqual([]);
        await expect
          .poll(async () => (await slack.canvas(live.documentId)).blocks, { timeout: 60_000 })
          .toEqual(merged);
        const applied = await client.document.get.query(documentScope);
        expect(applied.body.split(/\n{2,}/).map((block) => block.trim())).toEqual(merged);
        expect(applied.version).toBeGreaterThan(live.version);
        await expect
          .poll(
            async () => {
              await slack.sweep(live.documentId);
              return (await slack.mirror(live.task.id, live.documentId)).binding?.appliedRevisionId;
            },
            { timeout: 90_000, intervals: [1_000] },
          )
          .toBe(applied.revision.id);
        const mirror = await slack.mirror(live.task.id, live.documentId);
        expect(mirror.binding).toMatchObject({
          id: bindingId,
          state: "live",
          appliedRevisionId: applied.revision.id,
        });
        expect(mirror.fakeSlack.canvasEditCount).toBe(editsBefore + 1);
        expect(mirror.fakeSlack.canvasCreateCount).toBe(1);
        const settled = await client.e2e.dispatchTaskEffects.mutate({
          ...effectScope,
          kinds: [...effectScope.kinds],
        });
        expect(settled).toHaveLength(1);
        expect(settled[0]).toMatchObject({ state: "succeeded", leaseToken: null });
        const attempts = (await slack.cardState(proposal.task.id)).attempts;
        expect(attempts).toHaveLength(1);
        expect(attempts[0]?.state).toBe("accepted");
        expect((await slack.coreState(proposal.task.id)).reviews).toHaveLength(1);
      },
    );
    await test.step(
      fault === "lose_response" ? `${stepPrefix}-No-Redispatch` : `${stepPrefix}-Accept-Replay`,
      async () => {
        const beforeReplay = await slack.mirror(live.task.id, live.documentId);
        if (direct) {
          expect(
            (await memoryChanges(fixture, proposal.task)).changes.find(
              (row) => row.id === direct.id,
            )?.status,
          ).toBe("applied");
          expect((await memoryChanges(fixture, proposal.task)).changes).toEqual([direct]);
          const shared = required(
            (await client.memory.list.query({ projectId })).items.find(
              (row) => row.seq === direct.seq,
            ),
            "Applied release memory",
          );
          expect((await client.memory.get.query({ projectId, id: shared.id }))?.content).toBe(
            rollback,
          );
        }
        const settledRevisions = await revisions();
        const settledEffects = await effects();
        const settledCore = await slack.coreState(proposal.task.id);
        const settledAttempt = (await slack.cardState(proposal.task.id)).attempts;
        const sourceLinks = (await slack.coreState(live.task.id)).messages.filter(({ text }) =>
          text.includes("Open live editable Canvas"),
        );
        expect(sourceLinks).toEqual(linksBefore);
        await replay();
        await client.e2e.dispatchTaskEffects.mutate({
          ...effectScope,
          kinds: [...effectScope.kinds],
        });
        await slack.sweep(live.documentId);
        await slack.cardPass();
        const afterReplay = await slack.mirror(live.task.id, live.documentId);
        expect(afterReplay.fakeSlack.canvasEditCount).toBe(beforeReplay.fakeSlack.canvasEditCount);
        expect(afterReplay.fakeSlack.canvasCreateCount).toBe(
          beforeReplay.fakeSlack.canvasCreateCount,
        );
        expect(afterReplay.binding).toEqual(beforeReplay.binding);
        expect(afterReplay.publication?.confirmedPublicationProof).toEqual(
          beforeReplay.publication?.confirmedPublicationProof,
        );
        expect(afterReplay.noticeOutbox).toEqual(beforeReplay.noticeOutbox);
        expect((await slack.canvas(live.documentId)).blocks).toEqual(merged);
        expect(await revisions()).toEqual(settledRevisions);
        expect(await effects()).toEqual(settledEffects);
        expect((await slack.coreState(proposal.task.id)).reviews).toEqual(settledCore.reviews);
        expect((await slack.cardState(proposal.task.id)).attempts).toEqual(settledAttempt);
        expect(
          (await slack.coreState(live.task.id)).messages.filter(({ text }) =>
            text.includes("Open live editable Canvas"),
          ),
        ).toEqual(sourceLinks);
      },
    );
    await assertScriptedTurns(fixture, ["coordinator"], live.task);
    await assertScriptedTurns(fixture, ["coordinator"], proposal.task);
  } finally {
    if (heldDocumentId) await slack.canvasEditFault(heldDocumentId, null);
  }
}
