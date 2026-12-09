// INB-F10.
import { expect, test } from "@playwright/test";
import { callsTool, responds, script, submitsPlan, submitsResult } from "./helpers/agent-script";
import {
  acceptInboxResult,
  connectInbox,
  inboxScenario,
  webhookLoop,
} from "./helpers/behavioral-inbox";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime } from "./helpers/behavioral-runtime";

test("INB-F10 Lost Result callback ACK stays unconfirmed until explicit resend preserves its operation identity", async ({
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
      const inbox = await connectInbox(fixture, unique, { disconnected: true });
      const { client, projectId, slack } = inbox;
      try {
        await client.e2e.setWebhookTransportFake.mutate({ projectId, enabled: true });
        const destination = await client.outgoingWebhooks.create.mutate({
          projectId,
          name: "Ambiguous Result receiver",
          url: `https://${projectId}.webhook.e2e.test/result`,
          enabled: true,
        });
        await client.outgoingWebhooks.update.mutate({
          id: destination.id,
          name: "Ambiguous Result receiver",
          url: `https://${projectId}.webhook.e2e.test/${destination.id}`,
          enabled: true,
        });
        const receiverScope = { projectId, destinationId: destination.id };
        const receiver = () => client.e2e.webhookReceiver.mutate(receiverScope);
        await client.e2e.webhookReceiver.mutate({ ...receiverScope, loseNextResult: true });
        const seed = await webhookLoop(inbox, {
          name: "Callback loop",
          sample: { title: "Webhook callback evidence" },
          config: {
            title: "{payload.title}",
            content: "Return the checked webhook callback Result.",
            channels: [
              {
                provider: "outgoing_webhook",
                kind: "http_webhook",
                destination: { destinationId: destination.id },
                result: true,
                triggerOrigin: false,
              },
            ],
          },
        });
        expect(
          (
            await seed.post(request, "ambiguous-webhook-create", {
              title: "Webhook callback evidence",
            })
          ).status(),
        ).toBe(202);
        const task = await inbox.task(seed.id);
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool("read", { ref: inbox.taskRef(task) }),
                submitsPlan("# Plan\n\nReturn the checked callback evidence."),
              )
              .on(
                PLAN_APPROVED,
                submitsResult({
                  command_id: "inb-f10-lost-ack-result",
                  summary: "Checked callback evidence.",
                }),
                responds("Result ready for acceptance."),
              ),
          ).build(),
          task,
        );
        await inbox.unpause();
        await fixture.navigate(task);
        await acceptInboxResult(fixture, task);
        await expect
          .poll(
            async () => {
              await slack.cardPass();
              return (await receiver()).lost;
            },
            { timeout: 120000 },
          )
          .toBe(1);
        const received = (await receiver()).calls.filter((call) => call.body.event === "result");
        expect(received).toHaveLength(1);
        const original = received[0];
        if (!original) throw new Error("Actual callback request missing");
        expect(original.body.result).toEqual({
          status: "completed",
          summary: "Checked callback evidence.",
        });
        const operation = async () =>
          (await inbox.flow(seed.id)).outbox.find(
            (op) => op.idempotencyKey === original.idempotencyKey,
          );
        await expect
          .poll(async () => (await operation())?.status, { timeout: 40000 })
          .toBe("unconfirmed");
        const frozen = await operation();
        if (!frozen) throw new Error("Ambiguous callback operation missing");
        const rows = await client.integrationOutbox.listForLoop.query({ loopId: seed.id });
        const repair = rows.find((row) => row.id === frozen.id);
        expect(repair?.actions).toMatchObject({ resend: true, checkIfSent: false, retry: false });
        for (let pass = 0; pass < 3; pass++) await slack.cardPass();
        expect((await receiver()).calls.filter((call) => call.body.event === "result")).toEqual(
          received,
        );
        expect(await operation()).toEqual(frozen);
        await client.integrationOutbox.resend.mutate({ opId: frozen.id });
        await expect
          .poll(
            async () => {
              await slack.cardPass();
              return (await operation())?.status;
            },
            { timeout: 120000 },
          )
          .toBe("sent");
        const after = (await receiver()).calls.filter((call) => call.body.event === "result");
        expect(after).toHaveLength(2);
        expect(after[1]).toEqual(original);
        expect((await operation())?.id).toBe(frozen.id);
        expect((await operation())?.lifecycleSeq).toBe(frozen.lifecycleSeq);
        expect(
          (await client.task.snapshot.query({ projectId, taskId: task.id }))?.taskState,
        ).toMatchObject({ phase: "closed", cycle: 1 });
        await assertScriptedTurns(fixture, ["coordinator"], task);
      } finally {
        await slack.close();
      }
    },
  );
});
