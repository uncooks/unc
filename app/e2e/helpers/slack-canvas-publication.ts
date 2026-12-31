import { createHmac, randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { isTRPCClientError } from "@trpc/client";
import { postSignedSlack, postSlackInteractivity, type SlackResultCardRef } from "./slack-signed";
import { e2eOrigin, SlackResultTaskHarness, SLACK_RESULT_UI_TIMEOUT } from "./slack-result-task";
import { unroute } from "./routes";

type CoreState = Awaited<ReturnType<SlackCanvasPublicationHarness["core"]>>;
export type PublicationModal = CoreState["modals"][number];
export type PublicationOption = PublicationModal["publicationOptions"][number];

/** Running-app transport only. Every capability and choice comes from its actual stored render. */
export class SlackCanvasPublicationHarness {
  constructor(readonly task: SlackResultTaskHarness) {}

  scope(taskId: string) {
    return {
      projectId: this.task.projectId,
      taskId,
      integrationId: this.task.projectIntegrationId,
    };
  }

  core(taskId: string) {
    return this.task.client.e2e.getSlackCoreRenderedControls.query(this.scope(taskId));
  }

  async cardPass() {
    const refresh = await this.task.client.e2e.runSlackDueWorkLane.mutate({
      projectId: this.task.projectId,
      lane: "slack-result-card-projection-refresh",
      limit: 32,
    });
    const delivery = await this.task.client.e2e.runSlackResultCardPass.mutate({
      projectId: this.task.projectId,
      limit: 32,
    });
    return {
      refreshed: refresh.handled,
      reconciled: delivery.reconciled,
      dispatched: delivery.dispatched,
    };
  }

  async canvasPass() {
    // These are production claim/dispatch/settlement jobs, not inserts or forced state transitions.
    for (const lane of [
      "slack-canvas-import",
      "slack-canvas-sync-drain",
      "slack-canvas-binding-work",
      "slack-canvas-pull",
    ] as const) {
      await this.task.client.e2e.runSlackDueWorkLane.mutate({
        projectId: this.task.projectId,
        lane,
        limit: 8,
      });
    }
    await this.cardPass();
  }

  async sweep(documentId: string) {
    try {
      await this.task.client.e2e.runCanvasMirrorSweep.mutate({
        projectId: this.task.projectId,
        documentId,
        now: new Date(Date.now() + 30_000).toISOString(),
      });
    } catch (error) {
      const code = isTRPCClientError(error) ? error.data?.code : undefined;
      if (code !== "PRECONDITION_FAILED" && code !== "CONFLICT") throw error;
    }
    await this.canvasPass();
  }

  mirror(taskId: string, documentId: string, requestId?: string) {
    return this.task.client.e2e.getCanvasMirrorState.query({
      ...this.scope(taskId),
      documentId,
      ...(requestId ? { requestId } : {}),
    });
  }

  async published(taskId: string, documentId: string, requestId: string, physicalChannel: string) {
    await expect
      .poll(
        async () => {
          await this.sweep(documentId);
          return Boolean(
            (await this.mirror(taskId, documentId, requestId)).publication
              ?.confirmedPublicationProof,
          );
        },
        { timeout: 90_000, intervals: [1_000] },
      )
      .toBe(true);
    const state = await this.mirror(taskId, documentId, requestId);
    expect(state.coreOnly).toEqual({ taskSource: "slack", coreChannelCount: expect.any(Number) });
    expect(state.coreOnly.coreChannelCount).toBeGreaterThan(0);
    expect(state.binding).toMatchObject({ state: "live", origin: "owned" });
    expect(state.publication).toMatchObject({
      requestId,
      consumed: true,
      bindingMatches: true,
      selectedAccessConfirmed: true,
      status: "published",
      linkReceiptOutboxConfirmed: true,
      linkReceiptPresent: true,
    });
    const proof = state.publication?.confirmedPublicationProof;
    if (!proof) throw new Error("Published label has no canonical publication proof");
    expect(proof).toMatchObject({
      documentPublication: { provider: "slack", requestId },
      documentId,
      documentProjectId: this.task.projectId,
      selectedPrincipal: { kind: "channel", id: physicalChannel },
      bindingId: state.binding?.id,
      channelId: state.publication?.destinationChannelId,
    });
    expect(state.noticeOutbox).toContainEqual(
      expect.objectContaining({
        id: proof.outboxId,
        status: "sent",
        confirmed: true,
        providerMessageIdPresent: true,
      }),
    );
    expect(state.accessReceipts).toContainEqual(
      expect.objectContaining({
        intent: "grant",
        status: "confirmed",
        principalKind: "channel",
        principalId: physicalChannel,
      }),
    );
    expect(state.fakeSlack.grantedPrincipals).toContainEqual(
      expect.objectContaining({
        principal: { kind: "channel", id: physicalChannel },
        accessLevel: "write",
      }),
    );
    return state;
  }

  async press(
    request: APIRequestContext,
    taskId: string,
    card: SlackResultCardRef,
    kind: "result.publish" | "result.accept",
    options: { user?: string } = {},
  ) {
    await this.cardPass();
    const projection = (await this.core(taskId)).projections.find((row) => row.id === card.id);
    const controls =
      projection?.controls.filter((row) => row.actionId === `unc_capability:${kind}`) ?? [];
    const control = controls[0];
    if (!control) throw new Error(`No actual rendered ${kind} control on ${card.id}`);
    const self = await this.task.client.user.getSelf.query();
    if (!self) throw new Error("Missing authenticated opener");
    await postSlackInteractivity(request, this.task.workspace, this.task.accountIntegrationId, {
      type: "block_actions",
      team: { id: this.task.workspace.team },
      api_app_id: this.task.workspace.appId,
      user: { id: options.user ?? this.task.workspace.human },
      trigger_id: `e2e:${self.id}:${randomUUID()}`,
      channel: { id: card.channel },
      message: { ts: card.messageTs, thread_ts: card.thread },
      actions: [
        {
          type: "button",
          action_id: control.actionId,
          value: control.value,
          action_ts: `${Math.floor(Date.now() / 1000)}.${String(Date.now() % 1_000_000).padStart(6, "0")}`,
        },
      ],
    });
  }

  async open(request: APIRequestContext, taskId: string, card: SlackResultCardRef) {
    const before = (await this.core(taskId)).modals.length;
    await this.press(request, taskId, card, "result.publish");
    await expect
      .poll(async () => (await this.core(taskId)).modals.length, {
        timeout: SLACK_RESULT_UI_TIMEOUT,
      })
      .toBeGreaterThan(before);
    const modal = (await this.core(taskId)).modals.at(-1);
    if (!modal) throw new Error("Signed Publish did not open its production modal");
    expect(modal.callbackId).toBe("result.publish_confirm");
    expect(modal.publicationOptions.length).toBeGreaterThan(0);
    expect(modal.publicationConfirmationText).toContain("Publish ");
    expect(modal.publicationConfirmationText).toContain(
      "as a live Canvas. Later edits stay in sync.",
    );
    expect(modal.publicationConfirmationText).not.toMatch(
      /audience|Cancel does not|installation|binding/i,
    );
    expect(
      (await this.task.cardState(taskId)).attempts.find((row) => row.id === card.attemptId)?.state,
    ).toBe("submitted");
    return modal;
  }

  submission(modal: PublicationModal, option: PublicationOption, user = this.task.workspace.human) {
    // Keep this entire returned object for retry: view id/hash and metadata are occurrence identity.
    return {
      type: "view_submission",
      team: { id: this.task.workspace.team },
      api_app_id: this.task.workspace.appId,
      user: { id: user },
      view: {
        id: `V_${randomUUID()}`,
        hash: randomUUID(),
        callback_id: modal.callbackId,
        private_metadata: modal.privateMetadata,
        state: {
          values: {
            publication: {
              destination: {
                type: "static_select",
                selected_option: {
                  text: { type: "plain_text", text: option.label },
                  value: option.requestId,
                },
              },
            },
          },
        },
      },
    };
  }

  async submit(
    request: APIRequestContext,
    payload: ReturnType<SlackCanvasPublicationHarness["submission"]>,
  ) {
    await postSlackInteractivity(
      request,
      this.task.workspace,
      this.task.accountIntegrationId,
      payload,
    );
    await this.cardPass();
  }

  /** The upstream server receives the signed request, but its HTTP answer is lost to the browser. */
  async loseSubmissionResponse(
    page: Page,
    payload: ReturnType<SlackCanvasPublicationHarness["submission"]>,
  ) {
    await page.goto(`${e2eOrigin()}/login`);
    const endpoint = `${e2eOrigin()}/api/integrations/slack/${this.task.accountIntegrationId}/interactivity`;
    const data = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac("sha256", this.task.workspace.signingSecret).update(`v0:${timestamp}:${data}`).digest("hex")}`;
    let reachedServer = false;
    await page.route(endpoint, async (route) => {
      const upstream = await route.fetch();
      expect(upstream.status()).toBe(200);
      reachedServer = true;
      await route.abort("failed");
    });
    try {
      const answerLost = await page.evaluate(
        async ({ endpoint, data, timestamp, signature }) => {
          try {
            await fetch(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                "x-slack-request-timestamp": timestamp,
                "x-slack-signature": signature,
              },
              body: data,
            });
            return false;
          } catch {
            return true;
          }
        },
        { endpoint, data, timestamp, signature },
      );
      expect(reachedServer).toBe(true);
      expect(answerLost).toBe(true);
    } finally {
      await unroute(page, endpoint);
    }
  }

  /** Production loop publication is configuration, not task-channel or consent seeding. */
  async configureDmAudiences(channels: readonly string[]) {
    await this.configureAudiences("dm", channels);
  }

  async configureMentionAudiences(channels: readonly string[]) {
    await this.configureAudiences("mention", channels);
  }

  private async configureAudiences(mode: "dm" | "mention", channels: readonly string[]) {
    const { client, projectId, accountIntegrationId, workspace } = this.task;
    const seed = (await client.loop.list.query({ projectId })).find(
      (row) => row.systemKey === `slack:${accountIntegrationId}:${mode}`,
    );
    if (
      !seed?.revision ||
      seed.revision.config.action !== "create" ||
      !seed.revision.workflowId ||
      !seed.revision.runtimeId
    )
      throw new Error("Missing production Slack loop");
    const config = seed.revision.config;
    const self = await client.user.getSelf.query();
    if (!self) throw new Error("Missing loop publisher");
    for (const channel of channels)
      await client.e2e.setSlackFakeChannelMembers.mutate({
        projectId,
        integrationId: this.task.projectIntegrationId,
        channel,
        members: [workspace.bot, workspace.human],
      });
    await client.loop.publish.mutate({
      loopId: seed.id,
      name: seed.name,
      action: "create",
      runAsUserId: self.id,
      workflowId: seed.revision.workflowId,
      runtimeId: seed.revision.runtimeId,
      trigger: {
        provider: "slack",
        eventTypes: [mode === "dm" ? "slack.dm_message" : "slack.mention"],
        authorityConfig: { connectionId: accountIntegrationId },
        conditions:
          mode === "mention" ? [{ path: "event.command.addressed", op: "eq", value: true }] : [],
      },
      config: {
        title: config.title,
        brief: config.brief,
        content: config.content,
        product: config.product,
        requirePlanApproval: config.requirePlanApproval,
        validationEffort: config.validationEffort,
        followups: config.followups,
        afterClose: config.afterClose,
        channels: [
          { triggerOrigin: true, result: true },
          ...channels.map((channel) => ({
            provider: "slack",
            kind: "channel",
            destination: { installationId: accountIntegrationId, channel },
            triggerOrigin: false,
            result: true,
          })),
        ],
      },
    });
    await client.loop.setEnabled.mutate({ loopId: seed.id, enabled: true });
  }

  async pasteHumanCanvas(
    request: APIRequestContext,
    input: { namespace: string; canvasId: string; title: string; bodyHtml: string; ts: string },
  ) {
    const { client, projectId, projectIntegrationId, workspace, runtime } = this.task;
    const remote = await client.e2e.seedSlackHumanCanvas.mutate({
      projectId,
      integrationId: projectIntegrationId,
      workspaceId: workspace.team,
      namespace: input.namespace,
      canvasId: input.canvasId,
      requesterExternalUserId: workspace.human,
      title: input.title,
      bodyHtml: input.bodyHtml,
    });
    expect(remote.created).toBe(true);
    const text = `<@${workspace.bot}> Edit this human Canvas: ${remote.permalink}`;
    await client.e2e.setSlackFakeThread.mutate({
      projectId,
      integrationId: projectIntegrationId,
      channelId: workspace.channel,
      rootTs: input.ts,
      messages: [{ ts: input.ts, userId: workspace.human, text }],
    });
    const before = new Set(
      (await client.task.list.query({ projectId, kinds: ["collab"] })).map((row) => row.id),
    );
    const baseline = runtime.commands().length;
    await postSignedSlack(
      request,
      workspace,
      this.task.accountIntegrationId,
      "events",
      JSON.stringify({
        type: "event_callback",
        team_id: workspace.team,
        api_app_id: workspace.appId,
        event_id: `Ev-human-canvas-${input.namespace}`,
        event: {
          type: "message",
          channel_type: "channel",
          channel: workspace.channel,
          user: workspace.human,
          ts: input.ts,
          thread_ts: input.ts,
          text,
          blocks: [
            {
              type: "rich_text",
              elements: [
                {
                  type: "rich_text_section",
                  elements: [
                    { type: "user", user_id: workspace.bot },
                    { type: "text", text: " Edit this human Canvas: " },
                    { type: "link", url: remote.permalink, text: input.title },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );
    let taskId = "";
    await expect
      .poll(
        async () => {
          taskId =
            (await client.task.list.query({ projectId, kinds: ["collab"] })).find(
              (row) => !before.has(row.id),
            )?.id ?? "";
          return taskId;
        },
        { timeout: SLACK_RESULT_UI_TIMEOUT },
      )
      .not.toBe("");
    await this.task.startNextSpawn(baseline, this.task.nextPid());
    let documentId = "";
    await expect
      .poll(
        async () => {
          await this.canvasPass();
          documentId =
            (await client.document.list.query({ projectId, taskId, placement: "task" })).items.find(
              (row) => row.title === input.title,
            )?.id ?? "";
          return documentId;
        },
        { timeout: 90_000, intervals: [1_000] },
      )
      .not.toBe("");
    const state = await this.mirror(taskId, documentId);
    expect(state.coreOnly).toEqual({ taskSource: "slack", coreChannelCount: expect.any(Number) });
    expect(state.coreOnly.coreChannelCount).toBeGreaterThan(0);
    expect(state.binding).toMatchObject({ state: "live", origin: "imported" });
    expect(state.fakeSlack.canvasCreateCount).toBe(0);
    expect(state.publication).toBeNull();
    const document = await client.document.get.query({
      projectId,
      documentId,
      actingTaskId: taskId,
    });
    expect(document.backing.kind).toBe("provider");
    expect(document.sourceTask.id).toBe(taskId);
    return { taskId, documentId, document, remote };
  }

  async dmTask(request: APIRequestContext, text: string, ts: string) {
    const { client, projectId, workspace, runtime } = this.task;
    expect(workspace.channel).toMatch(/^D/);
    await client.e2e.setSlackFakeThread.mutate({
      projectId,
      integrationId: this.task.projectIntegrationId,
      channelId: workspace.channel,
      rootTs: ts,
      messages: [{ ts, userId: workspace.human, text }],
    });
    const before = new Set(
      (await client.task.list.query({ projectId, kinds: ["collab"] })).map((row) => row.id),
    );
    const baseline = runtime.commands().length;
    await postSignedSlack(
      request,
      workspace,
      this.task.accountIntegrationId,
      "events",
      JSON.stringify({
        type: "event_callback",
        team_id: workspace.team,
        api_app_id: workspace.appId,
        event_id: `Ev-canvas-dm-${randomUUID()}`,
        event: {
          type: "message",
          channel_type: "im",
          channel: workspace.channel,
          user: workspace.human,
          ts,
          text,
        },
      }),
    );
    let taskId = "";
    await expect
      .poll(
        async () => {
          taskId =
            (await client.task.list.query({ projectId, kinds: ["collab"] })).find(
              (row) => !before.has(row.id),
            )?.id ?? "";
          return taskId;
        },
        { timeout: SLACK_RESULT_UI_TIMEOUT },
      )
      .not.toBe("");
    await this.task.startNextSpawn(baseline, this.task.nextPid());
    expect((await this.core(taskId)).coreOnly).toEqual({
      taskSource: "slack",
      coreChannelCount: expect.any(Number),
    });
    return taskId;
  }
}

/** Drive only a server-rendered immutable choice; never construct a destination or acceptance boolean. */
export async function selectPublication(
  container: Locator,
  documentTitle: string,
  physicalChannel: string,
  audienceLabel = `#channel-${physicalChannel}`,
) {
  const form = container.getByTestId("result-publication-confirmation");
  await expect(form).toBeVisible({ timeout: SLACK_RESULT_UI_TIMEOUT });
  const destination = form
    .locator("label")
    .filter({ hasText: audienceLabel })
    .getByTestId("result-publication-destination");
  await expect(destination).toHaveCount(1);
  await destination.check();
  const value = await destination.inputValue();
  const requestId = value.slice("slack:".length);
  expect(value).toMatch(/^slack:[0-9a-f-]{36}$/);
  await expect(form.getByTestId("result-publication-documents")).toContainText(documentTitle);
  await expect(form.getByTestId("result-publication-consent")).toContainText(
    "to " + audienceLabel + " as a live Canvas. Later edits stay in sync.",
  );
  await expect(form.getByTestId("result-publication-confirm")).toHaveText("Publish");
  await expect(form.getByTestId("result-publication-confirm")).toBeEnabled();
  return { form, requestId };
}

/** The confirmation and its controls remain inside a 390px viewport. */
export async function expectPublicationFitsMobile(page: Page, form: Locator) {
  expect(page.viewportSize()?.width).toBe(390);
  await expect(form.getByTestId("result-publication-confirm")).toHaveText("Publish");
  const bounds = await form.evaluate((element) => {
    const within = (node: Element) => {
      const rect = node.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= window.innerWidth;
    };
    return {
      form: within(element),
      controls: [...element.querySelectorAll("button, label, p")].every(within),
      noOverflow: element.scrollWidth <= element.clientWidth + 1,
    };
  });
  expect(bounds).toEqual({ form: true, controls: true, noOverflow: true });
}
