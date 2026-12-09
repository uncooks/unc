import { configureNativeForgeAutomation } from "./helpers/behavioral-forge-inbox";
// INB-F04.
import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  bagRef,
  callsTool,
  commits,
  editsFiles,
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
  connectInbox,
  inboxScenario,
  inboxSlackChannel,
  webhookLoop,
} from "./helpers/behavioral-inbox";
import { assertScriptedTurns, observeAgentCommit } from "./helpers/behavioral-result-evidence";
import { behavioralState } from "./helpers/behavioral-state";
import { createGitLabWebhooks } from "./helpers/gitlab-webhooks";

const FIRST = {
  fingerprint: "checkout-null",
  error: "Checkout dereferences a null basket",
  service: "payments",
};
const REPEAT = { ...FIRST, error: "Checkout dereferences another null basket" };
const REVIEW =
  "Please preserve the fingerprint guard and original incident evidence.\n\nReviewed with the payments team.";
const PATH = "src/checkout-null.ts";
const SUMMARY = "Guard the null basket and retain error evidence in the original thread.";
test("INB-F04 Distinct fingerprint repeats follow frozen pre-start input into a real fix PR and retain occurrence replay", async ({
  page,
  request,
}, info) => {
  test.setTimeout(600000);
  let unique = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      bindAgentPrograms: true,
      scenario: (id, provider) => {
        unique = id;
        return inboxScenario(id, provider);
      },
    },
    async (fixture) => {
      const provider = fixture.provider;
      if (!provider) throw new Error("Smart-Git provider missing");
      const inbox = await connectInbox(fixture, unique, { disconnected: true });
      const { client, projectId, slack } = inbox;
      try {
        const base = {
          name: "Fingerprint errors",
          sample: FIRST,
          config: {
            title: "Fix {payload.service}: {payload.error}",
            brief: "Fingerprint {payload.fingerprint}",
            content: "Repair {payload.error} in {payload.service}",
            product: "code" as const,
            dedupeKeyTemplate: "{payload.fingerprint}",
            channels: [inboxSlackChannel(slack)],
            followups: {
              repeats: { enabled: true, message: "Frozen repeat: {payload.error}" },
              replies: { enabled: true, message: "Error-thread reply: {event.text}" },
            },
            afterClose: { mode: "stop" as const, ttlDays: 7 },
          },
        };
        const loop = await webhookLoop(inbox, base);
        const state = () => inbox.flow(loop.id);
        const task = await test.step("INB-F04-First", async () => {
          expect((await loop.post(request, "error-one", FIRST)).status()).toBe(202);
          const task = await inbox.task(loop.id);
          const observed = await state();
          expect(
            observed.claims.filter(
              (claim) => claim.taskId === task.id && claim.keyScope.includes(loop.id),
            ),
          ).toHaveLength(1);
          expect(observed.tasks[0]).toMatchObject({
            source: "webhook",
            createdBy: inbox.runAsUserId,
          });
          expect((await client.loop.listEvents.query({ loopId: loop.id })).events[0]).toMatchObject(
            { decision: "created", taskId: task.id },
          );
          return task;
        });
        await test.step("INB-F04-Repeat", async () => {
          expect((await loop.post(request, "error-two", REPEAT)).status()).toBe(202);
          await expect.poll(async () => (await state()).mailbox.length, { timeout: 40000 }).toBe(1);
          expect((await loop.post(request, "error-two", REPEAT)).status()).toBe(202);
          expect((await state()).mailbox).toHaveLength(1);
          const head = await client.loop.get.query({ loopId: loop.id });
          const revision = head.revision;
          const subscription = head.subscription;
          if (!revision || !subscription || revision.config.action !== "create")
            throw new Error("Frozen loop missing");
          await client.loop.publish.mutate({
            loopId: loop.id,
            action: "create",
            name: base.name,
            runAsUserId: inbox.runAsUserId,
            workflowId: inbox.workflowId,
            runtimeId: slack.runtimeId,
            trigger: {
              provider: "webhook",
              eventTypes: ["request"],
              samplePayload: FIRST,
              authorityConfig: {
                authMode: "static_header",
                authHeaderName: "x-inb-secret",
                occurrenceIdSource: { kind: "header", value: "x-inb-occurrence" },
              },
            },
            config: {
              ...base.config,
              title: "Changed current intent",
              followups: {
                ...base.config.followups,
                repeats: { enabled: false, message: "Current repeats are disabled" },
              },
            },
          });
          expect(
            (
              await loop.post(request, "error-three", {
                ...FIRST,
                error: "Still frozen after editing the current head",
              })
            ).status(),
          ).toBe(202);
          await expect.poll(async () => (await state()).mailbox.length, { timeout: 40000 }).toBe(2);
          expect((await state()).tasks).toHaveLength(1);
          expect((await state()).tasks[0]?.loopRevisionId).toBe(revision.id);
        });
        const commit = fixture.gate("inb-f04-commit-observed");
        const finish = fixture.gate("inb-f04-inputs-consumed");
        await fixture.program(
          "coordinator",
          idleReplies(
            script()
              .turn(
                callsTool("read", { ref: inbox.taskRef(task) }, { saveAs: "assignment" }),
                runsCommands(
                  `grep -Fq checkout-null "$UNC_AGENT_DIR/behavioral-${unique}/task/${String(task.number)}/brief.md"`,
                ),
                submitsPlan(
                  "# Plan\n\nRepair the reported fingerprint and publish the verified fix.",
                ),
              )
              .on(
                PLAN_APPROVED,
                callsTool("list_channels", {}, { saveAs: "channels" }),
                callsTool("post_to_channel", {
                  channel: bagRef("channels.channels.0.id"),
                  text: "Investigating the null-basket fingerprint.",
                }),
                responds("Assigned the original error before repeats."),
              )
              .on(REPEAT.error, responds("Consumed the second immutable error occurrence."))
              .on(
                "Still frozen after editing the current head",
                editsFiles({
                  [PATH]:
                    "export const basketItems = (basket: { items: string[] } | null) => basket?.items ?? [];\n",
                }),
                commits("fix: guard null basket", [PATH]),
                awaitsRelease(commit, { timeoutMs: 120000 }),
                callsTool("list_channels", {}, { saveAs: "repeatChannels" }),
                callsTool("post_to_channel", {
                  channel: bagRef("repeatChannels.channels.0.id"),
                  text: "The null-basket fix is committed.",
                }),
                awaitsRelease(finish, { timeoutMs: 120000 }),
                submitsResult({ command_id: "inb-f04-fix", summary: SUMMARY }),
                responds("Fix PR awaits exact merge acceptance."),
              )
              .on(REVIEW, responds("Consumed the full authored fix review on the incident task."))
              .on(
                "Checkout null-basket fix",
                callsTool("list_channels", {}, { saveAs: "attached" }),
                callsTool("post_to_channel", {
                  channel: bagRef("attached.channels.0.id"),
                  text: "Fix publication is attached to the original incident.",
                }),
                callsTool("post_to_channel", {
                  channel: bagRef("attached.channels.1.id"),
                  text: "Fix publication is attached to the original incident.",
                }),
                responds("Consumed the authoritative PR discovery on the original task."),
              ),
          ).build(),
          task,
        );
        const owner = { projectId, taskId: task.id };
        const taskState = behavioralState({ seeded: fixture.seeded, task });
        await test.step("INB-F04-Fix", async () => {
          // Scripts and frozen pre-start repeats are ready; repository setup needs the runtime.
          await inbox.unpause();
          const hooks = createGitLabWebhooks({ provider, baseURL: info.project.use.baseURL ?? "" });
          await hooks.ensureRegistered(client, projectId);
          const forgeAuthorityConfig = await configureNativeForgeAutomation(inbox);
          await client.e2e.seedForgeWriter.mutate({
            projectId,
            provider: "gitlab",
            providerUserId: "2",
            login: "error-reviewer",
            email: `error-reviewer-${unique}@unc.invalid`,
            handle: `error-reviewer-${unique}`,
            loopbackGitlabInstance: true,
          });
          provider.setMemberAccessLevel("2", 40);
          const discoveryLoop = await client.loop.create.mutate({
            projectId,
            name: "Discover fix PR",
            action: "follow_up",
            runAsUserId: inbox.runAsUserId,
            trigger: {
              provider: "gitlab",
              eventTypes: ["gitlab.comment.created"],
              authorityConfig: forgeAuthorityConfig,
            },
            config: {
              ownerResolver: "task_code",
              messages: { "gitlab.comment.created": "Fix PR: {event.text}" },
              channelReplies: "Fix PR: {payload.title}\n\n{event.text}",
              attachAsChannel: true,
            },
          });
          const loops = await client.loop.list.query({ projectId });
          await client.loop.reorder.mutate({
            projectId,
            orderedLoopIds: [
              discoveryLoop.id,
              ...loops.filter((item) => item.id !== discoveryLoop.id).map((item) => item.id),
            ],
          });
          await fixture.waitForGate(commit);
          const observed = await observeAgentCommit(fixture, "coordinator", task);
          await fixture.release(commit);
          await fixture.waitForGate(finish);
          const turns = await readAgentTurns(
            fixture.fakeAgentDir,
            fixture.branch("coordinator", task),
          );
          expect(turns[0]?.input).toContain(inbox.taskRef(task));
          expect(
            JSON.stringify(turns[0]?.toolCalls.find((call) => call.name === "read")?.result),
          ).toContain(FIRST.error);
          expect(turns.findIndex((turn) => turn.input.includes(REPEAT.error))).toBeGreaterThan(0);
          expect(turns.filter((turn) => turn.input.includes(REPEAT.error))).toHaveLength(1);
          expect(turns.find((turn) => turn.input.includes(REPEAT.error))?.input).toContain(
            "Frozen repeat:",
          );
          await fixture.release(finish);
          await taskState.waitForAttempts(1, 90000);
          await expect
            .poll(
              async () =>
                (await taskState.results()).currentResult?.attempts.at(-1)?.publication.state,
              { timeout: 120000 },
            )
            .toBe("designated");
          const publication = (await taskState.results()).currentResult?.attempts.at(
            -1,
          )?.publication;
          expect(publication?.designation?.submittedHeadSha).toBe(observed.sha);
          expect(provider.branchHead(fixture.branch("coordinator", task))).toBe(observed.sha);
          expect(
            (await state()).channels.filter((channel) => channel.provider === "gitlab"),
          ).toEqual([]);
          const discovery = hooks.noteHook({
            id: 500,
            text: "@unc Checkout null-basket fix",
            author: { id: 2, username: "error-reviewer" },
          });
          await hooks.deliver(discovery);
          await expect
            .poll(
              async () => {
                const view = await client.e2e.inspectForge.query({ projectId });
                const ids = new Set(
                  view.inbox
                    .filter((row) => row.eventType === "gitlab.comment.created")
                    .map((row) => row.id),
                );
                const rows = view.deliveries.filter((row) => ids.has(row.inboxId));
                return rows.find((row) => row.status === "settled");
              },
              { timeout: 40000 },
            )
            .toMatchObject({ decision: "followup", reason: null, taskId: task.id });
          await expect
            .poll(
              async () =>
                (await state()).channels.filter((channel) => channel.provider === "gitlab").length,
              { timeout: 60000 },
            )
            .toBe(1);
          expect(
            (await state()).channels.filter((channel) => channel.provider === "slack"),
          ).toHaveLength(1);
          await expect
            .poll(
              async () =>
                (
                  await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task))
                ).filter((turn) => turn.input.includes("Checkout null-basket fix")).length,
              { timeout: 60000 },
            )
            .toBe(1);
          await expect
            .poll(
              async () => {
                const observed = await state();
                const prChannel = observed.channels.find(
                  (channel) => channel.provider === "gitlab",
                );
                return observed.outbox.some(
                  (op) =>
                    op.channelId === prChannel?.id && op.op === "post" && op.status === "sent",
                );
              },
              { timeout: 60000 },
            )
            .toBe(true);
          const discoveryTurn = (
            await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task))
          ).find((turn) => turn.input.includes("Checkout null-basket fix"));
          expect(discoveryTurn?.input).toContain("Fix PR:");
          expect(discoveryTurn?.input).toContain("## Channel attached");
          expect(discoveryTurn?.input).toContain("@unc Checkout null-basket fix");
          const review = await hooks.deliver(
            hooks.noteHook({
              id: 501,
              text: REVIEW,
              author: { id: 2, username: "error-reviewer" },
            }),
          );
          await hooks.replay(review);
          await expect
            .poll(
              async () =>
                (
                  await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator", task))
                ).filter((turn) => turn.input.includes(REVIEW)).length,
              { timeout: 60000 },
            )
            .toBe(1);
          expect((await state()).tasks).toHaveLength(1);
          await slack.cardPass();
          const posted = await state();
          expect(
            posted.outbox.filter(
              (op) =>
                op.op === "create_root" &&
                op.channelId ===
                  posted.channels.find((channel) => channel.provider === "slack")?.id,
            ),
          ).toHaveLength(1);
        });
        await test.step("INB-F04-Close", async () => {
          const hooks = createGitLabWebhooks({ provider, baseURL: info.project.use.baseURL ?? "" });
          await hooks.ensureRegistered(client, projectId);
          await provider.mergeOnProvider(1);
          const merged = await hooks.deliver(hooks.mergeRequestHook());
          await hooks.replay(merged);
          await taskState.waitForPhase("closed", 90000);
          // The merge closes the task first; the provider-merge acceptance is the
          // effect that close arms, so it can commit just after.
          await expect
            .poll(
              async () => (await taskState.results()).winningAcceptedResult?.attempts.at(-1)?.state,
              { timeout: 30000 },
            )
            .toBe("accepted");
          await expect
            .poll(
              async () => {
                await slack.cardPass();
                return (await slack.cardState(task.id)).messages.filter(
                  (message) =>
                    message.channel === slack.workspace.channel &&
                    message.entity?.description?.includes(SUMMARY),
                ).length;
              },
              { timeout: 60000 },
            )
            .toBe(1);
          expect((await state()).outbox.filter((op) => op.op === "create_root")).toHaveLength(1);
          await inbox.pause();
          expect((await loop.post(request, "error-one", FIRST)).status()).toBe(202);
          expect((await state()).tasks).toHaveLength(1);
          expect((await loop.post(request, "error-after-close", FIRST)).status()).toBe(202);
          const replacement = await inbox.task(loop.id, 1);
          expect(replacement.id).not.toBe(task.id);
          expect((await client.task.snapshot.query(owner))?.taskState.phase).toBe("closed");
          expect((await loop.post(request, "disabled-repeat", REPEAT)).status()).toBe(202);
          await expect
            .poll(
              async () =>
                (await state()).receipts.find(
                  (receipt) => receipt.occurrenceId === "disabled-repeat",
                )?.decision,
              { timeout: 40000 },
            )
            .toBe("deduped");
          expect(
            (await state()).mailbox.filter((entry) => entry.taskId === replacement.id),
          ).toEqual([]);
          await assertScriptedTurns(fixture, ["coordinator"], task);
          provider.assertNoErrors();
        });
      } catch (error) {
        const path = info.outputPath("INB-F04-routing.json");
        await writeFile(
          path,
          JSON.stringify(
            {
              forge: await client.e2e.inspectForge.query({ projectId }),
              requests: provider.requests,
              transportEvents: provider.transportEvents,
            },
            null,
            2,
          ),
        );
        await info.attach("INB-F04-routing", { contentType: "application/json", path });
        throw error;
      } finally {
        await page.goto("about:blank");
        await slack.close();
      }
    },
  );
});
