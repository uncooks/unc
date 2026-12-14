// INB-F11. Timestamp setup uses the approved bounded DM seam.
import { expect, test } from "@playwright/test";
import { isJsonObject } from "@/lib/json-value";
import {
  bagRef,
  callsTool,
  readAgentTurns,
  responds,
  script,
  submitsResult,
} from "./helpers/agent-script";
import { connectInbox, inboxScenario, inboxSlackChannel } from "./helpers/behavioral-inbox";
import { idleReplies } from "./helpers/behavioral-programs";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime, type BehavioralTask } from "./helpers/behavioral-runtime";
import { signedInboxSlack } from "./helpers/behavioral-slack-inbox";
import { postSignedSlack, postSlackInteractivity } from "./helpers/slack-signed";
import { readInvitationToken, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { loginViaApi } from "./helpers/login";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { ACCEPTED_CARD_STATUS, submittedAttempt } from "./helpers/behavioral-slack";
import { createTrpcClient } from "./helpers/trpc-client";

const BURST = "Investigate the complete invoice reconciliation regression.";
const EXISTING_ONE = "Continue the existing invoice investigation with account 42.";
const EXISTING_TWO = "Then include both invoice IDs without reordering this input.";
const NEW_ONE = "Start a separate billing deployment investigation.";
const NEW_TWO = "Include the complete deployment timeline in the new investigation.";
const EXPIRED = "This expired chooser request must never reach an agent.";
const BOB = "Bob needs an independent payment incident investigation.";

test("INB-F11 Untouched DM defaults create privately, quote bursts, drain signed chooser outcomes across restart and resume onboarding", async ({
  page,
  request,
  browser,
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
      const inbox = await connectInbox(fixture, unique);
      const { client, projectId, slack } = inbox;
      const driver = signedInboxSlack(inbox, request);
      const aliceChannel = "D0INBALICE";
      const bobChannel = "D0INBBOB";
      const bobUser = "U0INBBOB";
      const seed = (await client.loop.list.query({ projectId })).find(
        (row) => row.systemKey === `slack:${slack.accountIntegrationId}:dm`,
      );
      if (!seed) throw new Error("Untouched DM seed missing");
      const events = async () => (await client.loop.listEvents.query({ loopId: seed.id })).events;
      const textOf = (row: Awaited<ReturnType<typeof events>>[number]) =>
        isJsonObject(row.inbox.envelope) ? row.inbox.envelope.text : null;
      const turns = (task: BehavioralTask) =>
        readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task));
      const program = (task: BehavioralTask, inputs: string[]) => {
        const composed = script().turn(
          callsTool("read", { ref: inbox.taskRef(task) }),
          callsTool("list_channels", {}, { saveAs: "channels" }),
          callsTool("read_channel", { channel: bagRef("channels.channels.0.id") }),
          responds("Assigned this private DM conversation."),
        );
        for (const input of inputs) composed.on(input, responds(`Consumed in order: ${input}`));
        return idleReplies(composed).build();
      };
      const group = async (task: BehavioralTask) => {
        const root = (await slack.coreState(task.id)).ingress.deliveries.find(
          (row) => row.taskId === task.id && !row.decisionGroupId && row.decisionGeneration > 0,
        );
        if (!root) throw new Error("Actual DM creation group missing");
        return { rootDeliveryId: root.id, expectedGeneration: root.decisionGeneration };
      };
      const chooser = async (task: BehavioralTask, text: string, stagedTexts = [text]) => {
        const rootId = async () => {
          const row = (await events()).find((row) => textOf(row) === text);
          return row?.decisionGroupId ?? row?.id;
        };
        await expect
          .poll(
            async () => {
              await slack.cardPass();
              const staged = await events();
              const root = staged.find((row) => textOf(row) === text);
              const id = root?.decisionGroupId ?? root?.id;
              // Rendering the first prompt does not prove later messages have left intake.
              const membersReady = stagedTexts.every((memberText, index) => {
                const member = staged.find((row) => textOf(row) === memberText);
                return (
                  member?.decision === "awaiting_decision" &&
                  (member.decisionGroupId ?? member.id) === id &&
                  member.decisionGeneration === root?.decisionGeneration &&
                  member.decisionSequence === index + 1
                );
              });
              const current = (await slack.coreState(task.id)).dmChoosers.find(
                (row) => row.rootDeliveryId === id,
              );
              return Boolean(membersReady && current?.messageTs && current.choices.length);
            },
            { timeout: 40000 },
          )
          .toBe(true);
        const id = await rootId();
        const current = (await slack.coreState(task.id)).dmChoosers.find(
          (row) => row.rootDeliveryId === id,
        );
        if (!current?.messageTs) throw new Error("Rendered signed chooser missing");
        return current;
      };
      const press = async (
        current: Awaited<ReturnType<typeof chooser>>,
        kind: "existing" | "new",
        user = slack.workspace.human,
      ) => {
        const choice = current.choices.find((row) => row.kind === kind);
        if (!choice) throw new Error(`Rendered ${kind} choice missing`);
        const payload = {
          type: "block_actions",
          team: { id: slack.workspace.team },
          api_app_id: slack.workspace.appId,
          user: { id: user },
          channel: { id: aliceChannel },
          message: { ts: current.messageTs },
          trigger_id: `inb-dm-${current.id}-${user}`,
          actions: [
            {
              action_id: choice.actionId,
              value: choice.value,
              action_ts: String(Date.now() / 1000),
            },
          ],
        };
        const send = () =>
          postSlackInteractivity(request, slack.workspace, slack.accountIntegrationId, payload);
        await send();
        return send;
      };
      const quoteFault = async (
        task: BehavioralTask,
        mode?: "hold_response" | "lose_response" | null,
      ) => {
        const channel = (await slack.coreState(task.id)).channels.find(
          (channel) => channel.kind === "dm",
        );
        if (!channel) throw new Error("Actual DM quote destination missing");
        return client.e2e.slackDmQuotePostFault.mutate({
          projectId,
          taskId: task.id,
          integrationId: slack.projectIntegrationId,
          channelId: channel.id,
          mode,
        });
      };
      let heldQuoteTask: BehavioralTask | undefined;
      let bobContext: Awaited<ReturnType<typeof browser.newContext>> | undefined;
      try {
        expect(seed.enabled).toBe(true);
        expect(seed.seedVersion).toBe(2);
        const first = await driver.send({ channel: aliceChannel, text: "hi" });
        const alice = await driver.task();
        await test.step("INB-F11-Direct", async () => {
          expect(
            (await client.task.snapshot.query({ projectId, taskId: alice.id }))?.task.title,
          ).toMatch(/^DM with /);
          await fixture.program(
            "coordinator",
            program(alice, [BURST, EXISTING_ONE, EXISTING_TWO]),
            alice,
          );
          heldQuoteTask = alice;
          await quoteFault(alice, "hold_response");
          const burst = await driver.send({ channel: aliceChannel, text: BURST });
          await expect
            .poll(async () => (await quoteFault(alice)).fault?.waiting ?? 0, { timeout: 40000 })
            .toBe(1);
          const burstGroup = await group(alice);
          const gated = (await events()).find((row) => row.id === burstGroup.rootDeliveryId);
          expect(gated?.activationGate?.released).toBeNull();
          expect(await turns(alice)).toEqual([]);
          await quoteFault(alice, null);
          heldQuoteTask = undefined;
          await burst.replay();
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await events()).some(
                  (row) =>
                    row.taskId === alice.id && textOf(row) === BURST && row.decision === "followup",
                );
              },
              { timeout: 40000 },
            )
            .toBe(true);
          const core = await slack.coreState(alice.id);
          expect(core.channels).toEqual([
            expect.objectContaining({
              kind: "dm",
              privacy: "private",
              result: true,
              coordinates: expect.objectContaining({
                channel: aliceChannel,
                thread_ts: first.timestamp,
              }),
            }),
          ]);
          expect(core.dmChoosers).toEqual([]);
          expect(
            core.messages.some(
              (message) => message.threadTs === first.timestamp && message.text.includes(BURST),
            ),
          ).toBe(true);
          expect(await turns(alice)).toEqual([]);
          expect(
            (await client.task.snapshot.query({ projectId, taskId: alice.id }))?.task.title,
          ).toBe(BURST);
          await inbox.unpause();
          await expect
            .poll(
              async () => (await turns(alice)).filter((turn) => turn.input.includes(BURST)).length,
              { timeout: 60000 },
            )
            .toBe(1);
          expect(
            (await turns(alice)).findIndex((turn) => turn.input.includes(BURST)),
          ).toBeGreaterThan(0);
          const anchors = await slack.ageDmTime(await group(alice), "outside_burst");
          expect(anchors.deltaMs).toBe(91000);
        });
        const secondTask = await test.step("INB-F11-Chooser", async () => {
          await fixture.shutdownRuntime();
          await driver.send({ channel: aliceChannel, text: EXISTING_ONE });
          await driver.send({ channel: aliceChannel, text: EXISTING_TWO });
          const existing = await chooser(alice, EXISTING_ONE, [EXISTING_ONE, EXISTING_TWO]);
          const before = await events();
          await press(existing, "existing", bobUser);
          expect(
            (await events()).filter(
              (row) =>
                row.taskId === alice.id &&
                (textOf(row) === EXISTING_ONE || textOf(row) === EXISTING_TWO),
            ),
          ).toEqual(
            before.filter(
              (row) =>
                row.taskId === alice.id &&
                (textOf(row) === EXISTING_ONE || textOf(row) === EXISTING_TWO),
            ),
          );
          const replay = await press(existing, "existing");
          await replay();
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await events()).filter(
                  (row) =>
                    row.taskId === alice.id &&
                    (textOf(row) === EXISTING_ONE || textOf(row) === EXISTING_TWO) &&
                    row.decision === "followup",
                ).length;
              },
              { timeout: 40000 },
            )
            .toBe(2);
          expect(
            (await turns(alice)).some(
              (turn) => turn.input.includes(EXISTING_ONE) || turn.input.includes(EXISTING_TWO),
            ),
          ).toBe(false);
          await fixture.restartRuntime();
          await expect
            .poll(
              async () =>
                (await turns(alice)).filter(
                  (turn) => turn.input.includes(EXISTING_ONE) || turn.input.includes(EXISTING_TWO),
                ).length,
              { timeout: 60000 },
            )
            .toBe(2)
            .catch(async (error: Error) => {
              console.log(
                "INB-F11 final restart evidence",
                JSON.stringify({
                  agents: await client.e2e.agentRows.query({ projectId, taskId: alice.id }),
                  effects: await client.e2e.dispatchTaskEffects.mutate({
                    projectId,
                    taskId: alice.id,
                    kinds: ["runtime_spawn", "runtime_wake", "db_repair"],
                    observe: true,
                    limit: 32,
                  }),
                }),
              );
              throw error;
            });
          const ordered = (await turns(alice)).filter(
            (turn) => turn.input.includes(EXISTING_ONE) || turn.input.includes(EXISTING_TWO),
          );
          expect(
            ordered.map((turn) => (turn.input.includes(EXISTING_ONE) ? "first" : "second")),
          ).toEqual(["first", "second"]);
          expect(await driver.tasks()).toHaveLength(1);
          await inbox.pause();
          if (!seed.revision?.workflowId) throw new Error("Default DM workflow missing");
          await client.loop.publish.mutate({
            loopId: seed.id,
            name: seed.name,
            action: "create",
            runAsUserId: inbox.runAsUserId,
            workflowId: seed.revision.workflowId,
            runtimeId: slack.runtimeId,
            trigger: {
              provider: "slack",
              eventTypes: ["slack.dm_message"],
              authorityConfig: { connectionId: slack.accountIntegrationId },
              conditions: [],
            },
            config: {
              title: "{event.text}",
              brief: "{event.text}",
              content: "{event.text}",
              dedupeKeyTemplate: "same-business-key-for-every-sender",
              followups: {
                repeats: { enabled: false, message: "" },
                replies: { enabled: true, message: "{event.text}" },
              },
              channels: [{ triggerOrigin: true, result: true }],
            },
          });
          await driver.send({ channel: aliceChannel, text: NEW_ONE });
          await driver.send({ channel: aliceChannel, text: NEW_TWO });
          const fresh = await chooser(alice, NEW_ONE, [NEW_ONE, NEW_TWO]);
          expect(fresh.id).not.toBe(existing.id);
          const newReplay = await press(fresh, "new");
          await newReplay();
          const second = await driver.task(1);
          expect(second.id).not.toBe(alice.id);
          await fixture.program("coordinator", program(second, [NEW_TWO]), second);
          await inbox.unpause();
          await expect
            .poll(
              async () =>
                (await turns(second)).filter((turn) => turn.input.includes(NEW_TWO)).length,
              { timeout: 60000 },
            )
            .toBe(1);
          expect((await turns(second))[0]?.input).not.toContain(NEW_TWO);
          expect((await slack.coreState(second.id)).channels[0]?.coordinates.thread_ts).not.toBe(
            first.timestamp,
          );
          const root = fresh.rootDeliveryId;
          const actual = (await events()).find((row) => row.id === root);
          expect(actual?.decisionState?.outcome).toMatchObject({ kind: "new", taskId: second.id });
          expect(actual?.activationGate?.released).toBe("sent");
          await slack.ageDmTime(
            { rootDeliveryId: root, expectedGeneration: fresh.generation },
            "outside_burst",
          );
          return second;
        });
        await test.step("INB-F11-Chooser-Sliding-Expiry", async () => {
          await driver.send({ channel: aliceChannel, text: EXPIRED });
          const pending = await chooser(alice, EXPIRED);
          const scope = {
            rootDeliveryId: pending.rootDeliveryId,
            expectedGeneration: pending.generation,
          };
          const aged = await slack.ageDmTime(scope, "age_awaiting_hour");
          expect(aged.deltaMs).toBe(3600000);
          await driver.send({
            channel: aliceChannel,
            text: "A second staged member extends the same two-hour chooser.",
          });
          await expect
            .poll(
              async () =>
                (await events()).find((row) => row.id === pending.rootDeliveryId)?.decisionState
                  ?.nextSequence,
              { timeout: 40000 },
            )
            .toBe(3);
          const extended = (await events()).find(
            (row) => row.id === pending.rootDeliveryId,
          )?.decisionExpiresAt;
          expect(extended?.getTime()).toBeGreaterThan(aged.after.deadline.getTime() + 3500000);
          const expiring = await chooser(alice, EXPIRED);
          const expired = await slack.ageDmTime(
            { rootDeliveryId: expiring.rootDeliveryId, expectedGeneration: expiring.generation },
            "expire_awaiting",
          );
          expect(expired.after.deadline.getTime()).toBeLessThan(expired.now.getTime());
          await press(expiring, "existing");
          await expect
            .poll(
              async () =>
                (await events()).find((row) => row.id === pending.rootDeliveryId)?.decisionState
                  ?.phase,
              { timeout: 40000 },
            )
            .toBe("settled");
          expect(await driver.tasks()).toHaveLength(2);
          for (const task of [alice, secondTask])
            expect((await turns(task)).some((turn) => turn.input.includes(EXPIRED))).toBe(false);
        });
        await test.step("INB-F11-Onboard", async () => {
          const held = await driver.send({ channel: bobChannel, user: bobUser, text: BOB });
          await held.replay();
          await expect
            .poll(
              async () =>
                (await events()).some(
                  (row) =>
                    textOf(row) === BOB &&
                    row.decision === "awaiting_identity" &&
                    row.taskId === null,
                ),
              { timeout: 40000 },
            )
            .toBe(true);
          expect(await driver.tasks()).toHaveLength(2);
          const origin = info.project.use.baseURL;
          if (!origin) throw new Error("Test origin missing");
          bobContext = await browser.newContext({ baseURL: origin });
          const bob = await seedAuthUserAndOrg(bobContext.request, {
            email: `bob-${unique}@example.com`,
            password: "password12345",
            handle: `bob-${unique}`,
            organizationHandle: `bob-${unique}`,
          });
          await client.invitation.create.mutate({
            accountId: fixture.seeded.user.accountId,
            identifier: bob.email,
            role: "member",
          });
          const bobPage = await bobContext.newPage();
          await loginViaApi(bobPage, bob);
          const bobClient = createTrpcClient(
            origin,
            (await bobContext.cookies())
              .map((cookie) => `${cookie.name}=${cookie.value}`)
              .join("; "),
          );
          await bobClient.invitation.accept.mutate({ token: await readInvitationToken(bob.email) });
          const self = await bobClient.user.getSelf.query();
          if (!self) throw new Error("Bob member missing");
          await inbox.pause();
          await client.directory.mapIdentity.mutate({
            accountIntegrationId: slack.accountIntegrationId,
            externalUserId: bobUser,
            userId: self.id,
          });
          await expect(
            client.directory.mapIdentity.mutate({
              accountIntegrationId: slack.accountIntegrationId,
              externalUserId: bobUser,
              userId: self.id,
            }),
          ).rejects.toMatchObject({ message: "already_bound" });
          const bobTask = await driver.task(2);
          await fixture.program("coordinator", program(bobTask, []), bobTask);
          await inbox.unpause();
          await expect
            .poll(async () => (await turns(bobTask)).length, { timeout: 60000 })
            .toBeGreaterThan(0);
          expect(
            (await events()).filter((row) => textOf(row) === BOB && row.decision === "created"),
          ).toHaveLength(1);
          expect(
            (await client.task.snapshot.query({ projectId, taskId: bobTask.id }))?.task.createdBy,
          ).toBe(self.id);
          await test.step("INB-F11-Visibility-Sender-Scoped-Business-Key", async () => {
            const current = (await client.loop.list.query({ projectId })).find(
              (row) => row.id === seed.id,
            );
            expect(
              current?.revision?.config.action === "create"
                ? current.revision.config.dedupeKeyTemplate
                : null,
            ).toBe("same-business-key-for-every-sender");
            expect(bobTask.id).not.toBe(secondTask.id);
            await expect(slack.coreState(bobTask.id)).rejects.toMatchObject({
              message: "Fixture channel not found",
            });
            const inventory = (await turns(bobTask))
              .flatMap((turn) => turn.toolCalls)
              .find((call) => call.name === "list_channels")?.result;
            expect(inventory).toMatchObject({
              channels: [expect.objectContaining({ privacy: "private", ownerName: self.name })],
            });
            const source = (await turns(bobTask))
              .flatMap((turn) => turn.toolCalls)
              .find((call) => call.name === "read_channel")?.result;
            expect(JSON.stringify(source)).toContain(BOB);
            expect(
              (await client.integrationOutbox.listForLoop.query({ loopId: seed.id })).filter(
                (row) => row.taskId === bobTask.id,
              ),
            ).toEqual([]);
            expect(
              (
                await bobClient.integrationOutbox.listForLoop.query({
                  loopId: seed.id,
                })
              ).filter((row) => row.taskId === bobTask.id).length,
            ).toBeGreaterThan(0);
            expect((await events()).find((row) => textOf(row) === BOB)?.taskId).toBe(bobTask.id);
          });
          expect(
            (await bobClient.task.snapshot.query({ projectId, taskId: alice.id }))?.task.id,
          ).toBe(alice.id);
          const ownerEvents = await events();
          const visibleEvents = (await bobClient.loop.listEvents.query({ loopId: seed.id })).events;
          for (const event of ownerEvents)
            expect(visibleEvents.find((row) => row.id === event.id)).toEqual(event);
          expect(JSON.stringify(visibleEvents)).not.toMatch(/xoxb-|signingSecret|response_url/);
          expect((await turns(bobTask)).some((turn) => turn.input.includes(BURST))).toBe(false);
          await assertScriptedTurns(fixture, ["coordinator"], bobTask);
        });
        await test.step("INB-F11-Visibility", async () => {
          expect(
            (await slack.coreState(alice.id)).channels.every(
              (channel) => channel.privacy === "private",
            ),
          ).toBe(true);
          for (const task of [alice, secondTask])
            await assertScriptedTurns(fixture, ["coordinator"], task);
        });
      } finally {
        if (heldQuoteTask) await quoteFault(heldQuoteTask, null);
        await bobContext?.close();
        await slack.close();
      }
    },
  );
});

test("INB-F11 Identity-only Home, link and validated Result-link receipts never activate tasks with the DM seed enabled or disabled", async ({
  page,
  request,
  browser,
}, info) => {
  test.setTimeout(480000);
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
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Test origin missing");
      const memberContext = await browser.newContext({ baseURL: origin });
      try {
        const member = await seedAuthUserAndOrg(memberContext.request, {
          email: `identity-${unique}@example.com`,
          password: "password12345",
          handle: `identity-${unique}`,
          organizationHandle: `identity-${unique}`,
        });
        await client.invitation.create.mutate({
          accountId: fixture.seeded.user.accountId,
          identifier: member.email,
          role: "member",
        });
        const memberPage = await memberContext.newPage();
        await loginViaApi(memberPage, member);
        const memberClient = createTrpcClient(
          origin,
          (await memberContext.cookies())
            .map((cookie) => `${cookie.name}=${cookie.value}`)
            .join("; "),
        );
        await memberClient.invitation.accept.mutate({
          token: await readInvitationToken(member.email),
        });
        const memberSelf = await memberClient.user.getSelf.query();
        if (!memberSelf) throw new Error("Identity-only member missing");
        const seed = (await client.loop.list.query({ projectId })).find(
          (row) => row.systemKey === `slack:${slack.accountIntegrationId}:dm`,
        );
        if (!seed) throw new Error("Default DM seed missing");
        expect(seed.enabled).toBe(true);
        await client.directory.setSelfServeClaimEnabled.mutate({
          accountIntegrationId: slack.accountIntegrationId,
          enabled: true,
        });
        // A real public document Result is the prerequisite for a validated Result-link intent.
        const task = await slack.startThread({
          text: "Prepare a document Result for identity-only account linking.",
          program: () =>
            idleReplies(
              script().turn(
                callsTool(
                  "create_document",
                  {
                    title: "Identity linking reference",
                    kind: GENERAL_DOCUMENT_KIND_NAME,
                    body: "Linking an account never decides this Result or activates work.",
                    rationale: "Create the requested reference.",
                  },
                  { saveAs: "document" },
                ),
                submitsResult({
                  command_id: "inb-f11-identity-result",
                  summary: "Account linking reference awaits review.",
                  include: [bagRef("document.result_ref")],
                }),
              ),
            ).build(),
        });
        const actual = await submittedAttempt(slack, task.id);
        const baseline = (await driver.tasks()).map((task) => task.id).sort();
        for (const enabled of [true, false]) {
          if (!enabled) await client.loop.setEnabled.mutate({ loopId: seed.id, enabled: false });
          for (const [index, origin] of (["home", "link", "result"] as const).entries()) {
            await test.step(`INB-F11-Identity-Only-${origin}-${enabled ? "Enabled" : "Disabled"}`, async () => {
              const actor = `U0IDENTITY${enabled ? "ON" : "OFF"}${String(index)}`;
              const triggerId = `${task.id}:identity-${origin}-${String(enabled)}`;
              let action = { action_id: "unc_identity_link", value: "" };
              if (origin === "result") {
                await postSignedSlack(
                  request,
                  slack.workspace,
                  slack.accountIntegrationId,
                  "events",
                  JSON.stringify({
                    type: "event_callback",
                    team_id: slack.workspace.team,
                    api_app_id: slack.workspace.appId,
                    event_id: `Ev-${triggerId}`,
                    event: {
                      type: "entity_details_requested",
                      user: actor,
                      trigger_id: triggerId,
                      external_ref: { id: actual.card.id, type: "result_card" },
                      channel: actual.card.channel,
                      message_ts: actual.card.messageTs,
                      thread_ts: actual.card.thread,
                      event_ts: driver.ts(),
                    },
                  }),
                );
                await expect
                  .poll(
                    async () =>
                      (await slack.coreState(task.id)).identityLinkControls.some(
                        (control) => control.triggerId === triggerId,
                      ),
                    { timeout: 40000 },
                  )
                  .toBe(true);
                const rendered = (await slack.coreState(task.id)).identityLinkControls.find(
                  (control) => control.triggerId === triggerId,
                );
                if (!rendered) throw new Error("Production Result-link control missing");
                action = { action_id: rendered.actionId, value: rendered.value };
              }
              const payload = {
                type: "block_actions",
                team: { id: slack.workspace.team },
                api_app_id: slack.workspace.appId,
                user: { id: actor },
                trigger_id: triggerId,
                ...(origin === "home"
                  ? {
                      container: { type: "view", view_id: "V0INBIDENTITY" },
                      view: { id: "V0INBIDENTITY", hash: "inb-home" },
                    }
                  : {
                      channel: { id: origin === "result" ? actual.card.channel : "D0INBIDENTITY" },
                      message: { ts: actual.card.messageTs, thread_ts: actual.card.thread },
                    }),
                actions: [{ type: "button", ...action, action_ts: driver.ts() }],
              };
              const press = () =>
                postSlackInteractivity(
                  request,
                  slack.workspace,
                  slack.accountIntegrationId,
                  payload,
                );
              await press();
              await press();
              const events = async () =>
                (await client.loop.listEvents.query({ loopId: seed.id })).events;
              const own = async () =>
                (await events()).filter(
                  (event) =>
                    event.inbox.type === "slack.identity_link" &&
                    isJsonObject(event.inbox.envelope) &&
                    isJsonObject(event.inbox.envelope.actor) &&
                    event.inbox.envelope.actor.providerUserId === actor,
                );
              await expect
                .poll(
                  async () =>
                    (await own()).some(
                      (event) => event.decision === "awaiting_identity" && event.taskId === null,
                    ),
                  { timeout: 40000 },
                )
                .toBe(true);
              expect(await own()).toHaveLength(1);
              const held = (await own())[0];
              expect(held).toMatchObject({ taskId: null, candidates: [] });
              if (!held || !isJsonObject(held.inbox.envelope))
                throw new Error("Identity-only envelope missing");
              expect(held.inbox.envelope.subject).toEqual({});
              expect(held.inbox.payload).toEqual({
                intent: "identity_link",
                origin,
                authenticatedActorProviderUserId: actor,
              });
              const linked = await client.directory.mapIdentity.mutate({
                accountIntegrationId: slack.accountIntegrationId,
                externalUserId: actor,
                userId: memberSelf.id,
              });
              await expect(
                client.directory.mapIdentity.mutate({
                  accountIntegrationId: slack.accountIntegrationId,
                  externalUserId: actor,
                  userId: memberSelf.id,
                }),
              ).rejects.toMatchObject({ message: "already_bound" });
              await press();
              await expect
                .poll(async () => (await own())[0]?.reason, { timeout: 40000 })
                .toBe("identity_linked");
              expect((await own())[0]).toMatchObject({
                status: "settled",
                decision: "ignored",
                taskId: null,
                candidates: [],
              });
              expect((await driver.tasks()).map((task) => task.id).sort()).toEqual(baseline);
              expect((await slack.cardState(task.id)).attempts.at(-1)?.state).toBe("submitted");
              expect((await slack.coreState(task.id)).reviews).toEqual([]);
              expect(JSON.stringify(await own())).not.toMatch(/xoxb-|signingSecret|response_url/);
              await client.directory.unmapIdentity.mutate({
                accountIntegrationId: slack.accountIntegrationId,
                identityId: linked.id,
              });
            });
          }
        }
        await assertScriptedTurns(fixture, ["coordinator"], task);
      } finally {
        await memberContext.close();
        await slack.close();
      }
    },
  );
});

for (const variant of [
  "disabled replies",
  "fixed ceiling",
  "quote timeout",
  "count capacity",
  "byte capacity",
  "origin routing",
] as const) {
  test(`INB-F11 Signed DM ${variant} preserves bounded staging and real assignment`, async ({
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
        const channel = "D0INBBOUND";
        const seed = (await client.loop.list.query({ projectId })).find(
          (row) => row.systemKey === `slack:${slack.accountIntegrationId}:dm`,
        );
        if (!seed?.revision?.workflowId) throw new Error("Default DM workflow missing");
        const events = async () => (await client.loop.listEvents.query({ loopId: seed.id })).events;
        const textOf = (row: Awaited<ReturnType<typeof events>>[number]) =>
          isJsonObject(row.inbox.envelope) ? row.inbox.envelope.text : null;
        let held: { taskId: string; channelId: string } | undefined;
        try {
          expect(seed.enabled).toBe(true);
          if (variant === "disabled replies" || variant === "origin routing") {
            await client.loop.publish.mutate({
              loopId: seed.id,
              name: seed.name,
              action: "create",
              runAsUserId: inbox.runAsUserId,
              workflowId: seed.revision.workflowId,
              runtimeId: slack.runtimeId,
              trigger: {
                provider: "slack",
                eventTypes: ["slack.dm_message"],
                authorityConfig: { connectionId: slack.accountIntegrationId },
                conditions: [],
              },
              config: {
                title: "{event.text}",
                brief: "{event.text}",
                content: "{event.text}",
                followups: {
                  repeats: { enabled: false, message: "" },
                  replies: { enabled: variant !== "disabled replies", message: "{event.text}" },
                },
                channels: [
                  { triggerOrigin: true, result: true },
                  ...(variant === "origin routing" ? [inboxSlackChannel(slack)] : []),
                ],
              },
            });
          }
          const origin = await driver.send({
            channel,
            text: variant === "disabled replies" ? "hi" : "Original bounded DM investigation",
          });
          const task = await driver.task();
          const publicDestination =
            variant === "origin routing"
              ? (await slack.coreState(task.id)).channels.find(
                  (row) => row.coordinates.channel === slack.workspace.channel,
                )
              : undefined;
          if (variant === "origin routing" && !publicDestination)
            throw new Error("Attached public destination missing");
          await fixture.program(
            "coordinator",
            idleReplies(
              script()
                .turn(
                  callsTool("read", { ref: inbox.taskRef(task) }),
                  ...(variant === "origin routing"
                    ? [
                        callsTool("list_channels", {}, { saveAs: "channels" }),
                        callsTool("post_to_channel", {
                          channel: publicDestination?.id ?? "missing-public-destination",
                          text: "Explicit public progress without automatic private Result disclosure.",
                        }),
                        callsTool(
                          "create_document",
                          {
                            title: "Private billing findings",
                            kind: GENERAL_DOCUMENT_KIND_NAME,
                            body: "Private account-specific findings.",
                            rationale: "Answer the originating DM.",
                          },
                          { saveAs: "document" },
                        ),
                        submitsResult({
                          command_id: "inb-dm-origin-result",
                          summary: "Private billing findings ready.",
                          include: [bagRef("document.result_ref")],
                        }),
                      ]
                    : [responds("Assigned the original DM.")]),
                )
                .onEach(/BOUNDARY-INPUT:/, responds("Consumed the exact admitted boundary input.")),
            ).build(),
            task,
          );
          const turns = () =>
            readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task));
          const root = async () => {
            const value = (await events()).find(
              (row) => row.taskId === task.id && !row.decisionGroupId && row.decisionGeneration > 0,
            );
            if (!value) throw new Error("Creation group missing");
            return { rootDeliveryId: value.id, expectedGeneration: value.decisionGeneration };
          };
          const quote = async (mode?: "hold_response" | null) => {
            const actual = (await slack.coreState(task.id)).channels.find(
              (row) => row.kind === "dm",
            );
            if (!actual) throw new Error("Private quote destination missing");
            return client.e2e.slackDmQuotePostFault.mutate({
              projectId,
              taskId: task.id,
              integrationId: slack.projectIntegrationId,
              channelId: actual.id,
              mode,
            });
          };
          if (variant === "origin routing") {
            await inbox.unpause();
            const submitted = await submittedAttempt(slack, task.id);
            await expect
              .poll(
                async () => {
                  await slack.cardPass();
                  return (await slack.coreState(task.id)).messages.filter(
                    (row) =>
                      row.channel === slack.workspace.channel &&
                      row.text ===
                        "Explicit public progress without automatic private Result disclosure.",
                  ).length;
                },
                { timeout: 40000 },
              )
              .toBe(1);
            const before = await slack.coreState(task.id);
            expect(before.channels).toHaveLength(2);
            expect(before.channels.every((row) => row.result)).toBe(true);
            expect(
              before.messages.filter(
                (row) =>
                  row.channel === slack.workspace.channel &&
                  row.text ===
                    "Explicit public progress without automatic private Result disclosure.",
              ),
            ).toHaveLength(1);
            expect(
              before.messages
                .filter((row) => row.channel === slack.workspace.channel)
                .some((row) => row.text.includes("Private billing findings")),
            ).toBe(false);
            expect(submitted.card.channel).toBe(channel);
            await slack.pressCore(await slack.control(task.id, submitted.card.id, "result.accept"));
            await slack.waitForCardStatus(task.id, submitted.card, ACCEPTED_CARD_STATUS);
            const after = await slack.coreState(task.id);
            expect(after.reviews).toHaveLength(1);
            expect(
              after.messages
                .filter((row) => row.channel === slack.workspace.channel)
                .some((row) => row.text.includes("Private billing findings")),
            ).toBe(false);
            const accepted = await client.task.snapshot.query({ projectId, taskId: task.id });
            expect(accepted?.task).toMatchObject({
              kind: "collab",
            });
            expect(accepted?.taskState).toMatchObject({ phase: "execute", cycle: 1 });
            expect(
              (
                await client.task.actions.query({ projectId, taskId: task.id })
              )?.availableActions.some((action) => action.kind === "close_conversation"),
            ).toBe(true);
            expect(
              (await client.task.resultSlice.query({ projectId, taskId: task.id }))
                .winningAcceptedResult,
            ).toBeNull();
          } else if (variant === "disabled replies") {
            const title = (await client.task.snapshot.query({ projectId, taskId: task.id }))?.task
              .title;
            await driver.send({
              channel,
              text: "BOUNDARY-INPUT: substantive input with frozen Replies disabled",
            });
            await expect
              .poll(
                async () => (await events()).some((row) => row.reason === "followup_disabled"),
                { timeout: 40000 },
              )
              .toBe(true);
            expect(await driver.tasks()).toHaveLength(1);
            expect(
              (await client.task.snapshot.query({ projectId, taskId: task.id }))?.task.title,
            ).toBe(title);
            expect((await events()).filter((row) => row.decision === "followup")).toEqual([]);
            await inbox.unpause();
            await expect
              .poll(async () => (await turns()).length, { timeout: 60000 })
              .toBeGreaterThan(0);
            expect(
              (await turns()).filter((turn) => turn.input.includes("BOUNDARY-INPUT:")),
            ).toEqual([]);
          } else if (variant === "fixed ceiling" || variant === "quote timeout") {
            const actual = (await slack.coreState(task.id)).channels.find(
              (row) => row.kind === "dm",
            );
            if (!actual) throw new Error("Quote channel missing");
            held = { taskId: task.id, channelId: actual.id };
            await quote("hold_response");
            const burst = "BOUNDARY-INPUT: survives a real in-flight quote checkpoint";
            await driver.send({ channel, text: burst });
            await expect
              .poll(async () => (await quote()).fault?.waiting ?? 0, { timeout: 40000 })
              .toBe(1);
            const scope = await root();
            expect(
              (await events()).find((row) => row.id === scope.rootDeliveryId)?.activationGate
                ?.released,
            ).toBeNull();
            expect(await turns()).toEqual([]);
            if (variant === "fixed ceiling") {
              await slack.ageDmTime(scope, "outside_burst");
              await quote(null);
              held = undefined;
              await expect
                .poll(
                  async () =>
                    (await events()).some(
                      (row) =>
                        textOf(row) === burst &&
                        row.decision === "refused" &&
                        row.reason === "hard_expired",
                    ),
                  { timeout: 40000 },
                )
                .toBe(true);
              await driver.send({
                channel,
                text: "Must open a chooser beyond the immutable hard ceiling",
              });
              await expect
                .poll(
                  async () =>
                    (await slack.coreState(task.id)).dmChoosers.some(
                      (row) => row.messageTs && row.rootDeliveryId !== scope.rootDeliveryId,
                    ),
                  { timeout: 40000 },
                )
                .toBe(true);
              expect(await driver.tasks()).toHaveLength(1);
            } else {
              const aged = await slack.ageDmTime(scope, "expire_quote_gate");
              expect(aged.after.deadline.getTime()).toBeLessThan(aged.now.getTime());
              // The real scheduler reclaims the pending group; the provider operation remains held.
              await expect
                .poll(
                  async () =>
                    (await events()).find((row) => row.id === scope.rootDeliveryId)?.activationGate
                      ?.released,
                  { timeout: 40000 },
                )
                .toBe("timeout");
              expect(
                (await events()).find((row) => row.id === scope.rootDeliveryId)?.routingTrace,
              ).toContainEqual({ step: "activation_gate", reason: "quote_timeout" });
            }
            await inbox.unpause();
            if (variant === "quote timeout") {
              await expect
                .poll(
                  async () => (await turns()).filter((turn) => turn.input.includes(burst)).length,
                  { timeout: 60000 },
                )
                .toBe(1);
              expect(
                (await turns()).findIndex((turn) => turn.input.includes(burst)),
              ).toBeGreaterThan(0);
            } else {
              await expect
                .poll(async () => (await turns()).length, { timeout: 60000 })
                .toBeGreaterThan(0);
              expect((await turns()).some((turn) => turn.input.includes(burst))).toBe(false);
            }
            if (held) {
              await quote(null);
              held = undefined;
            }
            await slack.cardPass();
            expect((await turns()).filter((turn) => turn.input.includes(burst))).toHaveLength(
              variant === "quote timeout" ? 1 : 0,
            );
          } else {
            await slack.ageDmTime(await root(), "outside_burst");
            const staged =
              variant === "count capacity"
                ? Array.from(
                    { length: 11 },
                    (_, index) => `BOUNDARY-INPUT: staged ${String(index)}`,
                  )
                : ["é".repeat(20000), "é"];
            for (const text of staged) await driver.send({ channel, text });
            await expect
              .poll(
                async () =>
                  (await events()).filter((row) => row.reason === "decision_capacity_exceeded")
                    .length,
                { timeout: 40000 },
              )
              .toBe(1);
            const pending = (await events()).filter((row) => row.decision === "awaiting_decision");
            expect(pending).toHaveLength(variant === "count capacity" ? 10 : 1);
            expect(await driver.tasks()).toHaveLength(1);
            await expect
              .poll(
                async () => {
                  await slack.cardPass();
                  return (await slack.coreState(task.id)).dmNotices.some((row) =>
                    row.text.includes("10-message / 40,000-byte limit"),
                  );
                },
                { timeout: 40000 },
              )
              .toBe(true);
            // No capacity-refused content can cross the assignment barrier.
            await inbox.unpause();
            await expect
              .poll(async () => (await turns()).length, { timeout: 60000 })
              .toBeGreaterThan(0);
            expect(
              (await turns())
                .slice(1)
                .filter((turn) => staged.some((text) => turn.input.includes(text))),
            ).toEqual([]);
          }
          expect(
            (await slack.coreState(task.id)).channels.find((row) => row.kind === "dm")?.coordinates
              .thread_ts,
          ).toBe(origin.timestamp);
          await assertScriptedTurns(fixture, ["coordinator"], task);
        } finally {
          if (held)
            await client.e2e.slackDmQuotePostFault.mutate({
              projectId,
              ...held,
              integrationId: slack.projectIntegrationId,
              mode: null,
            });
          await slack.close();
        }
      },
    );
  });
}

test("INB-F11 Signed chooser mutations preserve newest bytes, tombstones and assignment order", async ({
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
      const channel = "D0INBMUTATE";
      const original = "Original staged invoice mutation request.";
      const corrected = "CURRENT-DM-MUTATION: use the newest corrected invoice IDs.";
      const removed = "This deleted staged payment request must not activate.";
      const seed = (await client.loop.list.query({ projectId })).find(
        (row) => row.systemKey === `slack:${slack.accountIntegrationId}:dm`,
      );
      if (!seed) throw new Error("Untouched DM seed missing");
      const events = async () => (await client.loop.listEvents.query({ loopId: seed.id })).events;
      const textOf = (row: Awaited<ReturnType<typeof events>>[number]) =>
        isJsonObject(row.inbox.envelope) ? row.inbox.envelope.text : null;
      try {
        await driver.send({ channel, text: "Original private invoice investigation." });
        const task = await driver.task();
        const sourceEvidence = () =>
          client.e2e.getSlackDmSourceEvidence.query({
            projectId,
            taskId: task.id,
            integrationId: slack.projectIntegrationId,
          });
        const turns = () =>
          readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task));
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool("read", { ref: inbox.taskRef(task) }),
                responds("Assigned the original private request."),
              )
              .onEach(/CURRENT-DM-MUTATION:/, responds("Consumed the corrected private request."))
              .onEach(
                /source message deleted/,
                responds("The private source message was deleted."),
              ),
          ).build(),
          task,
        );
        await expect
          .poll(
            async () => {
              const row = (await events()).find(
                (row) => row.taskId === task.id && !row.decisionGroupId,
              );
              return row?.status === "settled" && row.decisionClaimToken === null;
            },
            { timeout: 40000 },
          )
          .toBe(true);
        const initial = (await events()).find(
          (row) => row.taskId === task.id && !row.decisionGroupId,
        );
        if (!initial) throw new Error("Creation group missing");
        await slack.ageDmTime(
          { rootDeliveryId: initial.id, expectedGeneration: initial.decisionGeneration },
          "outside_burst",
        );
        const first = await driver.send({ channel, text: original });
        const second = await driver.send({ channel, text: removed });
        await expect
          .poll(
            async () => {
              await slack.cardPass();
              return (await slack.coreState(task.id)).dmChoosers.some((row) =>
                row.choices.some((choice) => choice.kind === "existing"),
              );
            },
            { timeout: 40000 },
          )
          .toBe(true);
        const leader = (await events()).find((row) => textOf(row) === original);
        const chooser = (await slack.coreState(task.id)).dmChoosers.find(
          (row) => row.rootDeliveryId === (leader?.decisionGroupId ?? leader?.id),
        );
        const choice = chooser?.choices.find((row) => row.kind === "existing");
        if (!chooser?.messageTs || !choice)
          throw new Error("Rendered existing-task chooser missing");
        await test.step("INB-F11-Race-Mutation-Before-Activation", async () => {
          const older = driver.ts();
          const newer = driver.ts();
          const edit = await first.edit(corrected, newer);
          await first.edit("Stale invoice correction must not win.", older);
          const deletion = await second.delete();
          await Promise.all([edit.replay(), deletion.replay(), first.replay(), second.replay()]);
          await expect
            .poll(
              async () =>
                (await sourceEvidence()).receipts.filter((row) => row.status === "settled").length,
              { timeout: 40000 },
            )
            .toBe(3);
          const source = await sourceEvidence();
          expect(source.subjects.filter((row) => row.tombstone)).toHaveLength(1);
          expect(
            source.subjects.some((row) => row.winningRevision === newer && !row.tombstone),
          ).toBe(true);
          expect(await driver.tasks()).toHaveLength(1);
          expect(await turns()).toEqual([]);
          const payload = {
            type: "block_actions",
            team: { id: slack.workspace.team },
            api_app_id: slack.workspace.appId,
            user: { id: slack.workspace.human },
            channel: { id: channel },
            message: { ts: chooser.messageTs },
            trigger_id: `inb-mutation-${chooser.id}`,
            actions: [
              {
                action_id: choice.actionId,
                value: choice.value,
                action_ts: String(Date.now() / 1000),
              },
            ],
          };
          await postSlackInteractivity(
            request,
            slack.workspace,
            slack.accountIntegrationId,
            payload,
          );
          await postSlackInteractivity(
            request,
            slack.workspace,
            slack.accountIntegrationId,
            payload,
          );
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await events()).find((row) => row.id === leader?.id)?.decision;
              },
              { timeout: 40000 },
            )
            .toBe("followup");
          expect(await turns()).toEqual([]);
          await inbox.unpause();
          await expect
            .poll(
              async () => (await turns()).filter((row) => row.input.includes(corrected)).length,
              { timeout: 60000 },
            )
            .toBe(1);
          const recorded = await turns();
          expect(recorded.findIndex((row) => row.input.includes(corrected))).toBeGreaterThan(0);
          expect(
            recorded.some(
              (row) =>
                row.input.includes(original) ||
                row.input.includes(removed) ||
                row.input.includes("Stale invoice correction"),
            ),
          ).toBe(false);
        });
        await test.step("INB-F11-Race-Mutation-After-Activation", async () => {
          const before = await client.task.snapshot.query({ projectId, taskId: task.id });
          const edit = await first.edit(
            "CURRENT-DM-MUTATION: the activated source has a later human correction.",
          );
          const deletion = await first.delete();
          await Promise.all([edit.replay(), deletion.replay()]);
          await expect
            .poll(
              async () =>
                (await sourceEvidence()).receipts.filter((row) => row.status === "settled").length,
              { timeout: 40000 },
            )
            .toBe(5);
          await expect
            .poll(
              async () =>
                (await turns()).filter((row) => row.input.includes("source message deleted"))
                  .length,
              { timeout: 40000 },
            )
            .toBe(1);
          const finalSource = await sourceEvidence();
          expect(finalSource.subjects.filter((row) => row.tombstone)).toHaveLength(2);
          expect(
            finalSource.subjects.some(
              (row) => row.winningRevision === deletion.revision && row.tombstone,
            ),
          ).toBe(true);
          expect(await driver.tasks()).toHaveLength(1);
          expect(
            (await client.task.snapshot.query({ projectId, taskId: task.id }))?.taskState,
          ).toMatchObject({ phase: before?.taskState.phase, cycle: before?.taskState.cycle });
          expect(
            (await turns()).filter((row) => row.input.includes("Run `read unc://")),
          ).toHaveLength(1);
          expect(JSON.stringify(await events())).not.toMatch(/xoxb-|signingSecret|response_url/);
          await assertScriptedTurns(fixture, ["coordinator"], task);
        });
      } finally {
        await slack.close();
      }
    },
  );
});
