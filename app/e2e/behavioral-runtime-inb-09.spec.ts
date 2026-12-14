// INB-F09.
import { expect, test } from "@playwright/test";
import {
  bagRef,
  callsTool,
  crashes,
  readAgentTurns,
  responds,
  runsCommands,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { acceptInboxResult, connectInbox, inboxScenario } from "./helpers/behavioral-inbox";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { renderedAbandonActionCredentials } from "./helpers/task-action";
import { signedInboxSlack } from "./helpers/behavioral-slack-inbox";

const REQUEST = "Investigate the reconciliation failure discussed above.";
const CONTEXT =
  "Earlier human discussion: reconciliation started failing after the billing rollout.";
const PRESTART = "The complete pre-start reply includes account 42 and both failed settlement IDs.";
const FINISH = "Publish the reconciliation findings.";
const REOPEN = "Reopen this reconciliation investigation with the new evidence.";
test("INB-F09 Child mention creates the root owner, consumes frozen pre-start replies and reopens only addressed success", async ({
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
      const { client, projectId, slack } = inbox;
      const driver = signedInboxSlack(inbox, request);
      try {
        await driver.publishMention(true, true, true);
        const root = await driver.send({ text: CONTEXT });
        const mention = await driver.send({ root: root.timestamp, text: REQUEST, directed: true });
        await Promise.all([mention.replay(), mention.twin()]);
        const task = await driver.task();
        const owner = { projectId, taskId: task.id };
        const turns = () =>
          readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task));
        await test.step("INB-F09-New", async () => {
          expect(await driver.tasks()).toHaveLength(1);
          expect((await slack.coreState(task.id)).channels).toEqual([
            expect.objectContaining({
              result: true,
              coordinates: expect.objectContaining({
                channel: root.channel,
                thread_ts: root.timestamp,
              }),
            }),
          ]);
          expect(root.timestamp).not.toBe(mention.timestamp);
          await fixture.program(
            "coordinator",
            idleReplies(
              script()
                .turn(
                  callsTool("read", { ref: inbox.taskRef(task) }),
                  runsCommands(
                    `grep -Fq '${REQUEST}' "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(task.number)}/content.md"`,
                  ),
                  submitsPlan(
                    "# Plan\n\nInvestigate the reconciliation failure and report to the original thread.",
                  ),
                )
                .on(
                  PLAN_APPROVED,
                  callsTool("list_channels", {}, { saveAs: "channels" }),
                  callsTool("read_channel", { channel: bagRef("channels.channels.0.id") }),
                  callsTool("post_to_channel", {
                    channel: bagRef("channels.channels.0.id"),
                    text: "I am investigating this original human discussion.",
                  }),
                  responds("Root owner assigned."),
                )
                .on(PRESTART, responds("Consumed the complete pre-start reply once."))
                .on(
                  FINISH,
                  submitsResult({
                    command_id: "inb-f09-report",
                    summary: "Reconciliation findings are ready.",
                  }),
                  responds("Findings await acceptance."),
                )
                .on(
                  REOPEN,
                  callsTool("list_channels", {}, { saveAs: "reopened" }),
                  callsTool("post_to_channel", {
                    channel: bagRef("reopened.channels.0.id"),
                    text: "Reopened this exact original investigation.",
                  }),
                  responds("Reopened the same thread owner."),
                ),
            ).build(),
            task,
          );
        });
        await test.step("INB-F09-Existing", async () => {
          // A future revision disables replies; this existing owner's frozen profile stays enabled.
          await driver.publishMention(false, true, true);
          const reply = await driver.send({ root: root.timestamp, text: PRESTART, directed: true });
          await Promise.all([reply.replay(), reply.twin()]);
          await expect
            .poll(
              async () =>
                (await slack.coreState(task.id)).ingress.deliveries.filter(
                  (row) => row.decision === "followup",
                ).length,
              { timeout: 40000 },
            )
            .toBe(1);
          expect(await turns()).toEqual([]);
          await inbox.unpause();
          await expect
            .poll(
              async () => (await turns()).filter((turn) => turn.input.includes(PRESTART)).length,
              { timeout: 60000 },
            )
            .toBe(1);
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await slack.coreState(task.id)).messages.some(
                  (message) =>
                    message.threadTs === root.timestamp &&
                    message.text === "I am investigating this original human discussion.",
                );
              },
              { timeout: 40000 },
            )
            .toBe(true);
          const recorded = await turns();
          expect(recorded.findIndex((turn) => turn.input.includes(PRESTART))).toBeGreaterThan(0);
          expect(
            JSON.stringify(
              recorded
                .flatMap((turn) => turn.toolCalls)
                .find((call) => call.name === "read_channel")?.result,
            ),
          ).toContain(CONTEXT);
          expect(await driver.tasks()).toHaveLength(1);
        });
        await test.step("INB-F09-Terminal", async () => {
          await driver.send({ root: root.timestamp, text: FINISH });
          await fixture.navigate(task);
          await acceptInboxResult(fixture, task);
          const ambient = "Ambient closed-thread traffic is not an instruction to reopen.";
          const ignored = await driver.send({ root: root.timestamp, text: ambient });
          await expect
            .poll(
              async () =>
                (await driver.deliveries(ignored, ignored.timestamp)).some(
                  (row) => row.decision === "ignored" || row.decision === "deduped",
                ),
              { timeout: 40000 },
            )
            .toBe(true);
          expect((await client.task.snapshot.query(owner))?.taskState.phase).toBe("closed");
          const reopen = await driver.send({ root: root.timestamp, text: REOPEN, directed: true });
          await reopen.replay();
          await expect
            .poll(
              async () => (await turns()).filter((turn) => turn.input.includes(REOPEN)).length,
              { timeout: 60000 },
            )
            .toBe(1);
          expect((await client.task.snapshot.query(owner))?.taskState).toMatchObject({ cycle: 2 });
          expect((await client.task.snapshot.query(owner))?.taskState.phase).not.toBe("closed");
          expect(await driver.tasks()).toHaveLength(1);
          expect((await turns()).some((turn) => turn.input.includes(ambient))).toBe(false);
          expect((await slack.coreState(task.id)).channels[0]?.coordinates.thread_ts).toBe(
            root.timestamp,
          );
          await assertScriptedTurns(fixture, ["coordinator"], task);
        });
      } finally {
        await slack.close();
      }
    },
  );
});

test("INB-F09 Frozen disabled Replies dedupes directed input without creating a competitor", async ({
  page,
  request,
}, info) => {
  test.setTimeout(300000);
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
      const { slack } = inbox;
      const driver = signedInboxSlack(inbox, request);
      try {
        await driver.publishMention(false);
        const root = await driver.send({
          text: "Human discussion for a frozen replies-disabled owner.",
        });
        await driver.send({
          root: root.timestamp,
          directed: true,
          text: "Create the disabled-replies investigation.",
        });
        const task = await driver.task();
        await fixture.program(
          "coordinator",
          idleReplies(
            script().turn(
              callsTool("read", { ref: inbox.taskRef(task) }),
              responds("The disabled-replies owner is assigned."),
            ),
          ).build(),
          task,
        );
        await driver.publishMention(true);
        const blockedText = "A future enabled revision cannot rewrite the frozen reply policy.";
        const blocked = await driver.send({
          root: root.timestamp,
          directed: true,
          text: blockedText,
        });
        await blocked.replay();
        await expect
          .poll(
            async () =>
              (await slack.coreState(task.id)).ingress.deliveries.some(
                (row) => row.decision === "deduped",
              ),
            { timeout: 40000 },
          )
          .toBe(true);
        expect(await driver.tasks()).toHaveLength(1);
        await inbox.unpause();
        await expect
          .poll(
            async () =>
              (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task)))
                .length,
            { timeout: 60000 },
          )
          .toBeGreaterThan(0);
        expect(
          (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task))).some(
            (turn) => turn.input.includes(blockedText),
          ),
        ).toBe(false);
        await assertScriptedTurns(fixture, ["coordinator"], task);
      } finally {
        await slack.close();
      }
    },
  );
});

for (const disposition of ["cancelled", "failed"] as const) {
  test(`INB-F09 Terminal ${disposition} releases routing without letting source mutations reopen`, async ({
    page,
    request,
  }, info) => {
    test.setTimeout(300000);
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
          await driver.publishMention(true);
          const root = await driver.send({ text: "Human discussion before terminal disposition." });
          const original = await driver.send({
            root: root.timestamp,
            text: "Own this terminal-disposition investigation.",
            directed: true,
          });
          const task = await driver.task();
          const taskScope = { projectId, taskId: task.id };
          const crash = fixture.gate("inb09-terminal-crash");
          await fixture.program(
            "coordinator",
            idleReplies(
              script().turn(
                callsTool("read", { ref: inbox.taskRef(task) }),
                ...(disposition === "failed"
                  ? [crashes({ gate: crash, exitCode: 23 })]
                  : [responds("Assigned the investigation before cancellation.")]),
              ),
            ).build(),
            task,
          );
          await inbox.unpause();
          if (disposition === "failed") {
            await fixture.waitForGate(crash);
            await fixture.release(crash);
          } else {
            await expect
              .poll(
                async () =>
                  (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task)))
                    .length,
                { timeout: 60000 },
              )
              .toBeGreaterThan(0);
            await client.task.updateStatus.mutate({
              projectId,
              id: task.id,
              ...(await renderedAbandonActionCredentials(client, projectId, task.id)),
            });
          }
          await test.step(`INB-F09-Terminal-${disposition}`, async () => {
            await expect
              .poll(async () => (await client.task.snapshot.query(taskScope))?.taskState, {
                timeout: 40000,
              })
              .toMatchObject({
                phase: "closed",
                outcome: disposition === "failed" ? "error" : "abandoned",
              });
            await inbox.pause();
            const edit = await original.edit("An edit alone cannot reopen or create work.");
            const deletion = await original.delete();
            await Promise.all([edit.replay(), deletion.replay()]);
            await expect
              .poll(
                async () =>
                  (await slack.coreState(task.id)).ingress.deliveries.filter(
                    (row) => row.status === "settled",
                  ).length,
                { timeout: 40000 },
              )
              .toBe(3);
            expect(await driver.tasks()).toHaveLength(1);
            expect((await client.task.snapshot.query(taskScope))?.taskState.phase).toBe("closed");
            // Routed failures do not block unrelated tasks or require a shared resume.
            const next = await driver.send({
              root: root.timestamp,
              text: "Start a new investigation after terminal disposition.",
              directed: true,
            });
            await Promise.all([next.replay(), next.twin()]);
            const replacement = await driver.task(1);
            expect(replacement.id).not.toBe(task.id);
            await fixture.program(
              "coordinator",
              idleReplies(
                script().turn(
                  callsTool("read", { ref: inbox.taskRef(replacement) }),
                  responds("Assigned the replacement investigation."),
                ),
              ).build(),
              replacement,
            );
            await inbox.unpause();
            await expect
              .poll(
                async () =>
                  (
                    await readAgentTurns(
                      fixture.fakeAgentDir,
                      fixture.branch("coordinator", replacement),
                    )
                  ).length,
                { timeout: 60000 },
              )
              .toBeGreaterThan(0);
            expect(await driver.tasks()).toHaveLength(2);
            expect((await client.task.snapshot.query(taskScope))?.taskState).toMatchObject({
              phase: "closed",
              cycle: 1,
            });
            expect((await slack.coreState(replacement.id)).channels[0]?.coordinates.thread_ts).toBe(
              root.timestamp,
            );
            await assertScriptedTurns(fixture, ["coordinator"], replacement);
          });
        } finally {
          await slack.close();
        }
      },
    );
  });
}

for (const boundary of ["inside_success_ttl", "outside_success_ttl"] as const) {
  test(`INB-F09 Signed mention ${boundary} follows the exact seven-day success disposition`, async ({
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
        const continuation = `The signed ${boundary} request includes new reconciliation evidence.`;
        try {
          await driver.publishMention(true, true, true);
          const root = await driver.send({
            text: "Human reconciliation discussion before the success deadline.",
          });
          await driver.send({
            root: root.timestamp,
            directed: true,
            text: "Complete this reconciliation investigation.",
          });
          const task = await driver.task();
          const owner = { projectId, taskId: task.id };
          const turns = () =>
            readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task));
          await fixture.program(
            "coordinator",
            idleReplies(
              script()
                .turn(
                  callsTool("read", { ref: inbox.taskRef(task) }),
                  submitsPlan("# Plan\n\nReport the reconciliation finding to this thread."),
                )
                .on(
                  PLAN_APPROVED,
                  submitsResult({
                    command_id: `inb09-${boundary}`,
                    summary: "The reconciliation finding is ready.",
                  }),
                )
                .on(
                  continuation,
                  responds("Consumed this within-TTL continuation on the original owner."),
                ),
            ).build(),
            task,
          );
          await inbox.unpause();
          await fixture.navigate(task);
          await acceptInboxResult(fixture, task);
          await inbox.pause();
          const created = (await slack.coreState(task.id)).ingress.deliveries.find(
            (row) => row.taskId === task.id && row.decision === "created",
          );
          if (!created) throw new Error("Actual signed thread creation delivery missing");
          await test.step(`INB-F09-Terminal-${boundary}`, async () => {
            const before = await client.task.snapshot.query(owner);
            expect(before?.taskState).toMatchObject({
              phase: "closed",
              outcome: "success",
              cycle: 1,
            });
            const aged = await client.e2e.ageSlackDmFixtureTime.mutate({
              projectId,
              integrationId: slack.projectIntegrationId,
              rootDeliveryId: created.id,
              expectedCycle: 1,
              mode: boundary,
            });
            expect(aged.mode).toBe(boundary);
            expect(aged.after.deadline.getTime() - aged.now.getTime()).toBe(
              boundary === "inside_success_ttl" ? 60000 : -60000,
            );
            expect((await client.task.snapshot.query(owner))?.taskState).toMatchObject({
              phase: "closed",
              outcome: "success",
              cycle: 1,
            });
            const mention = await driver.send({
              root: root.timestamp,
              directed: true,
              text: continuation,
            });
            await Promise.all([mention.replay(), mention.twin()]);
            if (boundary === "inside_success_ttl") {
              await expect
                .poll(async () => (await client.task.snapshot.query(owner))?.taskState.cycle, {
                  timeout: 40000,
                })
                .toBe(2);
              await inbox.unpause();
              await expect
                .poll(
                  async () =>
                    (await turns()).filter((row) => row.input.includes(continuation)).length,
                  { timeout: 60000 },
                )
                .toBe(1);
              expect(await driver.tasks()).toHaveLength(1);
              expect((await client.task.snapshot.query(owner))?.taskState.phase).not.toBe("closed");
              await assertScriptedTurns(fixture, ["coordinator"], task);
            } else {
              const replacement = await driver.task(1);
              expect(replacement.id).not.toBe(task.id);
              expect((await client.task.snapshot.query(owner))?.taskState).toMatchObject({
                phase: "closed",
                outcome: "success",
                cycle: 1,
              });
              expect((await turns()).some((row) => row.input.includes(continuation))).toBe(false);
              await fixture.program(
                "coordinator",
                idleReplies(
                  script()
                    .turn(
                      callsTool("read", { ref: inbox.taskRef(replacement) }),
                      submitsPlan("# Plan\n\nInvestigate the fresh after-TTL request."),
                    )
                    .on(PLAN_APPROVED, responds("Assigned the fresh after-TTL investigation.")),
                ).build(),
                replacement,
              );
              await inbox.unpause();
              await expect
                .poll(
                  async () =>
                    (
                      await readAgentTurns(
                        fixture.fakeAgentDir,
                        fixture.branch("coordinator", replacement),
                      )
                    ).length,
                  { timeout: 60000 },
                )
                .toBeGreaterThan(0);
              expect(await driver.tasks()).toHaveLength(2);
              expect(
                (await slack.coreState(replacement.id)).channels[0]?.coordinates.thread_ts,
              ).toBe(root.timestamp);
              await assertScriptedTurns(fixture, ["coordinator"], replacement);
            }
          });
        } finally {
          await slack.close();
        }
      },
    );
  });
}
