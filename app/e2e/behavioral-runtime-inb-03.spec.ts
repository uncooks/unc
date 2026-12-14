// INB-F03 and DORM-07 schedule/retention integration.
import { expect, test } from "@playwright/test";
import {
  bagRef,
  awaitsRelease,
  callsTool,
  readAgentTurns,
  responds,
  runsCommands,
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

const REPORT = "Daily service report: all checks are healthy.";
test("INB-F03 Periodic reports keep durable overlap identity after payload retention and create successors only on a tick", async ({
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
        return inboxScenario(id);
      },
    },
    async (fixture) => {
      const inbox = await connectInbox(fixture, unique);
      const { client, projectId, slack } = inbox;
      try {
        const loop = await client.loop.create.mutate({
          projectId,
          name: "Daily report",
          action: "create",
          runAsUserId: inbox.runAsUserId,
          workflowId: inbox.workflowId,
          runtimeId: slack.runtimeId,
          trigger: {
            provider: "schedule",
            eventTypes: ["tick"],
            authorityConfig: {
              cron: "0 9 * * *",
              timezone: "Europe/London",
              overlapPolicy: "skip",
            },
          },
          config: {
            title: "Daily report {payload.nominalFireAt}",
            brief: "Prepare schedule {payload.scheduleId}",
            content: "Report for {payload.nominalFireAt}",
            channels: [inboxSlackChannel(slack)],
          },
        });
        const scope = { projectId, loopId: loop.id };
        const state = () => inbox.flow(loop.id);
        const firstFire = (await state()).subscription.nextFireAt;
        if (!firstFire) throw new Error("Schedule cursor missing");
        const task = await test.step("INB-F03-Tick", async () => {
          const attempts = await Promise.allSettled([
            client.e2e.runScheduleTick.mutate({ ...scope, now: firstFire.toISOString() }),
            client.e2e.runScheduleTick.mutate({ ...scope, now: firstFire.toISOString() }),
          ]);
          expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
          const loser = attempts.find((attempt) => attempt.status === "rejected");
          expect(loser?.status === "rejected" ? String(loser.reason) : null).toContain(
            "No due schedule delivery",
          );
          const task = await inbox.task(loop.id);
          const observed = await state();
          expect(observed.tasks).toHaveLength(1);
          expect(observed.receipts).toHaveLength(1);
          expect(observed.tasks[0]).toMatchObject({
            id: task.id,
            source: "schedule",
            kind: "regular",
            createdBy: inbox.runAsUserId,
          });
          expect(observed.receipts[0]?.occurrenceId).toBe(
            `${observed.subscription.id}:${firstFire.toISOString()}`,
          );
          expect(observed.subscription.nextFireAt?.getTime()).toBeGreaterThan(firstFire.getTime());
          expect((await client.loop.listEvents.query({ loopId: loop.id })).events[0]).toMatchObject(
            { decision: "created", taskId: task.id },
          );
          return task;
        });
        const completion = fixture.gate("inb-f03-completion");
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool("read", { ref: inbox.taskRef(task) }, { saveAs: "assignment" }),
                runsCommands(
                  `grep -Fq ${JSON.stringify(loop.subscriptionId)} "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(task.number)}/brief.md"`,
                ),
                submitsPlan("# Plan\n\nCompose and publish the scheduled service report."),
              )
              .on(
                PLAN_APPROVED,
                callsTool("list_channels", {}, { saveAs: "channels" }),
                callsTool("post_to_channel", {
                  channel: bagRef("channels.channels.0.id"),
                  text: REPORT,
                }),
                awaitsRelease(completion, { timeoutMs: 120000 }),
                submitsResult({ command_id: "inb-f03-report", summary: REPORT }),
                responds("The scheduled report awaits acceptance."),
              ),
          ).build(),
          task,
        );
        await test.step("INB-F03-Report", async () => {
          await inbox.unpause();
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await slack.coreState(task.id)).messages.some((message) =>
                  message.text.includes(REPORT),
                );
              },
              { timeout: 60000 },
            )
            .toBe(true);
          const turns = await readAgentTurns(
            fixture.fakeAgentDir,
            fixture.branch("coordinator", task),
          );
          expect(turns[0]?.input).toContain(inbox.taskRef(task));
          const read = turns[0]?.toolCalls.find((call) => call.name === "read");
          expect(turns[0]?.steps).toContain("runsCommands");
          expect(turns[0]?.error).toBeNull();
          expect(JSON.stringify(read?.result)).toContain(firstFire.toISOString());
          expect(turns[0]?.input).not.toContain("payload.severity");
          expect((await state()).outbox.filter((op) => op.op === "create_root")).toHaveLength(1);
        });
        await test.step("INB-F03-Overlap", async () => {
          const second = await client.e2e.runScheduleTick.mutate(scope);
          expect(second).toMatchObject({ decision: "refused", taskId: null });
          const observed = await state();
          expect(observed.tasks).toHaveLength(1);
          expect(
            observed.deliveries.some((delivery) => delivery.reason === "skipped: prior run open"),
          ).toBe(true);
          expect(observed.outbox.filter((op) => op.op === "create_root")).toHaveLength(1);
        });
        await test.step("INB-F03-Retention", async () => {
          const before = await state();
          const original = before.receipts.find((receipt) => receipt.taskId === task.id);
          const future = new Date(firstFire.getTime() + 40 * 86400000);
          await client.e2e.pruneInboxFlow.mutate({ ...scope, now: future.toISOString() });
          const pruned = await state();
          expect(pruned.receipts).toEqual(before.receipts);
          expect(pruned.deliveries.map((delivery) => delivery.taskId)).toEqual([task.id]);
          expect(pruned.inbox).toHaveLength(1);
          expect(pruned.receipts.find((receipt) => receipt.id === original?.id)?.taskId).toBe(
            task.id,
          );
          expect(
            (await client.task.snapshot.query({ projectId, taskId: task.id }))?.taskState.phase,
          ).not.toBe("closed");
          const coalesced = await client.e2e.runScheduleTick.mutate({
            ...scope,
            now: future.toISOString(),
          });
          expect(coalesced.decision).toBe("refused");
          await fixture.waitForGate(completion);
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await state()).outbox.every(
                  (op) => op.status === "sent" || op.status === "superseded",
                );
              },
              { timeout: 60000 },
            )
            .toBe(true);
          const after = await state();
          expect(after.tasks).toHaveLength(1);
          expect(after.subscription.nextFireAt?.getTime()).toBeGreaterThan(future.getTime());
          const cursor = after.subscription.nextFireAt;
          if (!cursor) throw new Error("Coalesced cursor missing");
          const preview = await client.loop.testMatch.mutate({
            loopId: loop.id,
            payload: { scheduleId: loop.subscriptionId, nominalFireAt: cursor.toISOString() },
          });
          expect(preview).toMatchObject({ decision: "refused", reason: "skipped: prior run open" });
          expect(await state()).toEqual(after);
        });
        let cursor: Date | null = null;
        await test.step("INB-F03-Close", async () => {
          cursor = (await state()).subscription.nextFireAt;
          await fixture.navigate(task);
          await fixture.release(completion);
          await acceptInboxResult(fixture, task);
          await slack.cardPass();
          const closed = await state();
          expect(closed.tasks).toHaveLength(1);
          expect(closed.subscription.nextFireAt).toEqual(cursor);
          await assertScriptedTurns(fixture, ["coordinator"], task);
        });
        await test.step("INB-F03-Next", async () => {
          await inbox.pause();
          const next = await client.e2e.runScheduleTick.mutate(scope);
          expect(next.decision).toBe("created");
          const second = await inbox.task(loop.id, 1);
          expect(second.id).not.toBe(task.id);
          expect(
            (await state()).receipts.filter((receipt) => receipt.taskId === second.id),
          ).toHaveLength(1);
          expect((await state()).subscription.nextFireAt?.getTime()).toBeGreaterThan(
            cursor?.getTime() ?? 0,
          );
          await fixture.program(
            "coordinator",
            idleReplies(
              script()
                .turn(submitsPlan("# Plan\n\nPublish the next distinct report."))
                .on(
                  PLAN_APPROVED,
                  callsTool("list_channels", {}, { saveAs: "channels" }),
                  callsTool("post_to_channel", {
                    channel: bagRef("channels.channels.0.id"),
                    text: "Distinct next daily report.",
                  }),
                  responds("Next report is prepared."),
                ),
            ).build(),
            second,
          );
          await inbox.unpause();
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await state()).outbox.filter(
                  (op) => op.op === "create_root" && op.status === "sent",
                ).length;
              },
              { timeout: 60000 },
            )
            .toBe(2);
          const roots = (await state()).outbox.filter((op) => op.op === "create_root");
          expect(new Set(roots.map((root) => root.providerMessageId)).size).toBe(2);
          expect(new Set(roots.map((root) => root.channelId)).size).toBe(2);
          await assertScriptedTurns(fixture, ["coordinator"], second);
        });
        await test.step("INB-F03-Race-DST-Preview", async () => {
          await inbox.pause();
          const dst = await client.loop.create.mutate({
            projectId,
            name: "Spring gap report",
            action: "create",
            runAsUserId: inbox.runAsUserId,
            workflowId: inbox.workflowId,
            runtimeId: slack.runtimeId,
            trigger: {
              provider: "schedule",
              eventTypes: ["tick"],
              authorityConfig: {
                cron: "30 2 * * *",
                timezone: "America/New_York",
                overlapPolicy: "parallel",
              },
            },
            config: {
              title: "Gap report {payload.nominalFireAt}",
              content: "Prepare the DST report.",
              channels: [inboxSlackChannel(slack)],
            },
          });
          const nominal = "2030-03-10T07:30:00.000Z";
          const before = await inbox.flow(dst.id);
          const preview = await client.loop.testMatch.mutate({
            loopId: dst.id,
            payload: { scheduleId: dst.subscriptionId, nominalFireAt: nominal },
          });
          expect(preview).toMatchObject({ decision: "created", winningLoopId: dst.id });
          expect(await inbox.flow(dst.id)).toEqual(before);
          const gap = await client.e2e.runScheduleTick.mutate({
            projectId,
            loopId: dst.id,
            now: nominal,
          });
          expect(gap.decision).toBe("created");
          const observed = await inbox.flow(dst.id);
          expect(observed.receipts).toHaveLength(1);
          expect(observed.receipts[0]?.occurrenceId).toBe(`${dst.subscriptionId}:${nominal}`);
          expect(observed.subscription.nextFireAt).toEqual(new Date("2030-03-11T06:30:00Z"));
          expect(observed.tasks).toHaveLength(1);
          await expect(
            client.e2e.runScheduleTick.mutate({
              projectId,
              loopId: dst.id,
              now: nominal,
            }),
          ).rejects.toThrow("No due schedule delivery");
          expect(await inbox.flow(dst.id)).toEqual(observed);
        });
      } finally {
        await slack.close();
      }
    },
  );
});
