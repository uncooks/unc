import { readInvitationToken, seedAuthUserAndOrg } from "./seed-auth-user";
import { loginViaApi } from "./login";
import { createTrpcClient } from "./trpc-client";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { postSignedSlack } from "./slack-signed";
import { gotoResolved } from "./nav";
import {
  e2eOrigin,
  screenshotPath,
  SlackResultTaskHarness,
  SLACK_RESULT_UI_TIMEOUT,
} from "./slack-result-task";
import { SlackCanvasPublicationHarness, selectPublication } from "./slack-canvas-publication";

/** Identical live-Canvas assertions through each actual human confirmation surface. */
export async function dmCanvasPublicationJourney(
  page: Page,
  request: APIRequestContext,
  surface: "card" | "web" | "embed",
) {
  const h = new SlackResultTaskHarness({
    slug: `canvas-${surface}`,
    signingSecret: `canvas-${surface}-signed-secret`,
    team: "T0PRVCANVAS",
    channel: "D0PRVCANVAS",
    bot: "U0PRVCANBOT",
    human: "U0PRVCANHUM",
    appId: "A0PRVCANVAS",
    pidBase: 7950,
  });
  const canvas = new SlackCanvasPublicationHarness(h);
  const B = "C0CANVASB";
  const C = "C0CANVASC";
  try {
    await h.setup(page, request, { agentCapacity: 4 });
    if (surface !== "card") await page.setViewportSize({ width: 390, height: 844 });
    let configuredAudiences = [B, C];
    await canvas.configureDmAudiences(configuredAudiences);
    for (const [channel, name] of [
      [B, "release-updates"],
      [C, "other-updates"],
    ] as const) {
      await postSignedSlack(
        request,
        h.workspace,
        h.accountIntegrationId,
        "events",
        JSON.stringify({
          type: "event_callback",
          team_id: h.workspace.team,
          api_app_id: h.workspace.appId,
          event_id: `Ev-canvas-name-${crypto.randomUUID()}`,
          event: {
            type: "channel_rename",
            channel: { id: channel, name },
            event_ts: "1960000000.000010",
          },
        }),
      );
    }

    const submit = async (key: string, ts: string) => {
      const taskId = await canvas.dmTask(request, `Prepare the DM ${surface} ${key} document.`, ts);
      const task = await h.createAndSubmitDocument(taskId, `Document ${key} for ${surface}.`, ts);
      const state = await h.cardState(taskId);
      const card = state.cards.find((row) => row.attemptId === task.attemptId);
      const documentId = state.items.find(
        (row) => row.attemptId === task.attemptId && row.role === "primary",
      )?.documentId;
      if (!card || !documentId) throw new Error("Missing DM document Result/card");
      const channels = (await canvas.core(taskId)).channels;
      expect(
        channels.some(
          (row) => row.privacy === "private" && row.coordinates.channel === h.workspace.channel,
        ),
      ).toBe(true);
      for (const physical of configuredAudiences)
        expect(channels).toContainEqual(
          expect.objectContaining({
            privacy: "public",
            coordinates: expect.objectContaining({ channel: physical }),
          }),
        );
      return { task, card, documentId, title: `Slack Result document ${String(task.number)}` };
    };
    const openConfirmation = async (current: Awaited<ReturnType<typeof submit>>) => {
      if (surface === "web") {
        await gotoResolved(page, `${e2eOrigin()}/api/go/task/${current.task.id}`);
        const target = new URL(page.url());
        target.searchParams.set("result", "1");
        await page.goto(target.toString());
        const drawer = page.getByRole("dialog", { name: "Result", exact: true });
        await expect(drawer).toBeVisible({ timeout: SLACK_RESULT_UI_TIMEOUT });
        await drawer.getByTestId("result-publish-primary").click();
      } else {
        const trigger = await h.requestDetails(request, {
          taskId: current.task.id,
          card: current.card,
          user: h.workspace.human,
          n: 1,
        });
        let path = "";
        await expect
          .poll(
            async () => {
              path =
                (await h.cardState(current.task.id)).presentedDetails.find(
                  (row) => row.triggerId === trigger,
                )?.previewPath ?? "";
              return path;
            },
            { timeout: SLACK_RESULT_UI_TIMEOUT },
          )
          .not.toBe("");
        await page.context().clearCookies();
        await page.goto(`${e2eOrigin()}${path}`);
        await page.getByTestId("slack-review-publish-primary").click();
      }
    };
    const accept = async (taskId: string, attemptId: string) => {
      await expect
        .poll(
          async () =>
            (await h.cardState(taskId)).attempts.find((row) => row.id === attemptId)?.state,
          { timeout: SLACK_RESULT_UI_TIMEOUT },
        )
        .toBe("accepted");
    };
    const noPublicRights = async (taskId: string, documentId: string) => {
      await canvas.canvasPass();
      const state = await canvas.mirror(taskId, documentId);
      expect(state.publication).toBeNull();
      expect(state.fakeSlack.canvasGrantCount).toBe(0);
      expect(state.fakeSlack.canvasCreateCount).toBe(0);
      expect(state.fakeSlack.linkPostCount).toBe(0);
      expect(state.accessReceipts).toEqual([]);
    };

    // Configured attachments and plain acceptance are not an explicit Publish.
    const plain = await submit("plain-accept", "1960000000.000100");
    await noPublicRights(plain.task.id, plain.documentId);
    await canvas.press(request, plain.task.id, plain.card, "result.accept");
    await accept(plain.task.id, plain.task.attemptId);
    await h.agentExited(plain.task.coordinatorAgentId);
    await noPublicRights(plain.task.id, plain.documentId);
    const libraryBefore = await h.client.document.get.query({
      projectId: h.projectId,
      documentId: plain.documentId,
    });
    expect(libraryBefore.placement).toBe("library");

    await h.closeConversation(page, plain.task.id);

    const publishing = await submit("selected-audience", "1960000100.000100");
    await noPublicRights(publishing.task.id, publishing.documentId);
    const beforeConfirmation = await canvas.core(publishing.task.id);
    expect(
      beforeConfirmation.messages
        .filter((row) => row.channel === B || row.channel === C)
        .some(
          (row) => row.text.includes(publishing.title) || row.text.includes("app.slack.com/docs"),
        ),
    ).toBe(false);
    let requestId = "";
    let terminal: ReturnType<SlackCanvasPublicationHarness["submission"]> | null = null;
    if (surface === "card") {
      const modal = await canvas.open(request, publishing.task.id, publishing.card);
      expect(modal.publicationConfirmationText).toContain(publishing.title);
      expect(modal.publicationConfirmationText).toContain(
        "to the channel or person you choose as a live Canvas. Later edits stay in sync.",
      );
      const option = modal.publicationOptions.find((row) => row.label === "#release-updates");
      const other = modal.publicationOptions.find((row) => row.label === "#other-updates");
      expect(modal.publicationOptions.map((row) => row.label)).toContain("@Fixture reviewer");
      if (!option || !other)
        throw new Error("Actual DM modal did not freeze both eligible public audiences");
      const suffix = crypto.randomUUID().slice(0, 8);
      const otherUser = await seedAuthUserAndOrg(request, {
        email: `other-member-${suffix}@example.com`,
        password: "password12345",
        handle: `other-member-${suffix}`,
        organizationHandle: `other-member-${suffix}`,
      });
      await h.client.invitation.create.mutate({
        accountId: h.seed.organizationId,
        identifier: otherUser.email,
        role: "member",
      });
      const browser = page.context().browser();
      if (!browser) throw new Error("Actor-bound request test needs a browser context");
      const context = await browser.newContext({ baseURL: e2eOrigin() });
      try {
        const otherPage = await context.newPage();
        await loginViaApi(otherPage, otherUser);
        const memberClient = createTrpcClient(
          e2eOrigin(),
          (await context.cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
        );
        await memberClient.invitation.accept.mutate({
          token: await readInvitationToken(otherUser.email),
        });
        const member = await memberClient.user.getSelf.query();
        if (!member) throw new Error("Invited different member missing");
        await h.client.directory.mapIdentity.mutate({
          accountIntegrationId: h.accountIntegrationId,
          externalUserId: "U0OTHERMEMBER",
          userId: member.id,
        });
      } finally {
        await context.close();
      }
      const before = await canvas.core(publishing.task.id);
      await canvas.submit(request, canvas.submission(modal, option, "U0OTHERMEMBER"));
      await expect
        .poll(async () => (await canvas.core(publishing.task.id)).refusedCount, {
          timeout: SLACK_RESULT_UI_TIMEOUT,
        })
        .toBeGreaterThan(before.refusedCount);
      expect((await canvas.core(publishing.task.id)).reviews).toEqual([]);
      await noPublicRights(publishing.task.id, publishing.documentId);
      requestId = option.requestId;
      terminal = canvas.submission(modal, option);
      await canvas.submit(request, terminal);
      await accept(publishing.task.id, publishing.task.attemptId);
      // Same terminal occurrence with another real frozen choice is not exact replay.
      const changedChoice = {
        ...terminal,
        view: {
          ...terminal.view,
          state: {
            values: {
              publication: {
                destination: {
                  type: "static_select",
                  selected_option: {
                    text: { type: "plain_text", text: other.label },
                    value: other.requestId,
                  },
                },
              },
            },
          },
        },
      };
      const committed = await canvas.core(publishing.task.id);
      await canvas.submit(request, changedChoice);
      await expect
        .poll(async () => (await canvas.core(publishing.task.id)).refusedCount, {
          timeout: SLACK_RESULT_UI_TIMEOUT,
        })
        .toBeGreaterThan(committed.refusedCount);
      expect((await canvas.core(publishing.task.id)).reviews).toEqual(committed.reviews);
    } else {
      await openConfirmation(publishing);
      const form = page.getByTestId("result-publication-confirmation");
      await expect(form.getByTestId("result-publication-destination")).toHaveCount(3);
      await expect(form.getByTestId("result-publication-confirm")).toBeDisabled();
      await expect(form.locator("input:checked")).toHaveCount(0);
      const selection = await selectPublication(
        page.locator("body"),
        publishing.title,
        B,
        "#release-updates",
      );
      const bounds = await form.getByTestId("result-publication-confirm").boundingBox();
      if (!bounds) throw new Error("Publication confirmation button is not visible");
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        390,
      );
      await page.screenshot({
        path: screenshotPath(`canvas-${surface}-confirmation-390.png`),
        animations: "disabled",
      });
      requestId = selection.requestId;
      await noPublicRights(publishing.task.id, publishing.documentId);
      expect(
        (await h.cardState(publishing.task.id)).attempts.find(
          (row) => row.id === publishing.task.attemptId,
        )?.state,
      ).toBe("submitted");
      await selection.form.getByTestId("result-publication-confirm").click();
      await accept(publishing.task.id, publishing.task.attemptId);
    }
    await h.agentExited(publishing.task.coordinatorAgentId);
    const shared = await canvas.published(publishing.task.id, publishing.documentId, requestId, B);
    if (surface === "web") {
      // Accepted checkpoints have no final winner until conversation close.
      // The transcript control opens this exact accepted attempt.
      await gotoResolved(page, `${e2eOrigin()}/api/go/task/${publishing.task.id}`);
      const panel = page.getByRole("dialog", { name: "Task panel", exact: true });
      if (await panel.isVisible()) await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Open Result", exact: true }).click();
    }
    if (surface === "embed") {
      // The Open Canvas link sits in the published document's expanded line.
      const row = page
        .getByTestId("slack-review-item")
        .filter({ has: page.getByText(publishing.title, { exact: true }) });
      await row.getByTestId("slack-review-item-toggle").click({ timeout: SLACK_RESULT_UI_TIMEOUT });
    }
    if (surface !== "card") {
      const link =
        surface === "web"
          ? page
              .getByRole("dialog", { name: "Result", exact: true })
              .getByTestId("result-item-open-canvas")
          : page.getByTestId("slack-review-open-canvas");
      await expect(link).toBeVisible({ timeout: SLACK_RESULT_UI_TIMEOUT });
      await expect(link).toHaveAttribute("href", /^https:\/\/app\.slack\.com\/docs\//);
    }
    expect(shared.fakeSlack.grantedPrincipals).not.toContainEqual(
      expect.objectContaining({ principal: { kind: "channel", id: C } }),
    );
    expect(shared.fakeSlack.accessCalls.filter((row) => row.principal.id === C)).toEqual([]);
    const selectedProof = shared.publication?.confirmedPublicationProof;
    if (!selectedProof)
      throw new Error("Selected channel publication has no canonical link identity");
    const delivered = await canvas.core(publishing.task.id);
    expect(delivered.messages).toContainEqual(
      expect.objectContaining({ channel: B, ts: selectedProof.providerMessageId }),
    );
    expect(
      delivered.messages.filter(
        (row) => row.channel === C && row.text.includes("Open live editable Canvas"),
      ),
    ).toEqual([]);
    expect(delivered.grants).toEqual([]);
    const acceptedDocument = await h.client.document.get.query({
      projectId: h.projectId,
      documentId: publishing.documentId,
    });
    expect(acceptedDocument.placement).toBe("library");

    // A later signed DM message attaches the promoted Canvas to another active task.
    // Its independent user audience survives withdrawal of the selected channel.
    configuredAudiences = [];
    await canvas.configureDmAudiences(configuredAudiences);
    await h.closeConversation(page, publishing.task.id);
    const ownerTask = await canvas.dmTask(
      request,
      `Update ${acceptedDocument.resultRef} with the next editing step.`,
      "1960000200.000100",
    );
    const attachment = await h.client.document.get.query({
      projectId: h.projectId,
      documentId: publishing.documentId,
      actingTaskId: ownerTask,
    });
    expect(attachment.attachment).not.toBeNull();
    await h.client.document.attach.mutate({
      projectId: h.projectId,
      documentId: publishing.documentId,
      taskId: ownerTask,
      revisionId: attachment.revision.id,
      role: "dependency",
      agentAccess: "edit",
    });
    expect(
      (
        await h.client.document.get.query({
          projectId: h.projectId,
          documentId: publishing.documentId,
          actingTaskId: ownerTask,
        })
      ).attachment,
    ).toMatchObject({ agentAccess: "edit" });
    await expect
      .poll(
        async () => {
          await canvas.sweep(publishing.documentId);
          return (await canvas.mirror(publishing.task.id, publishing.documentId, requestId))
            .fakeSlack.grantedPrincipals;
        },
        { timeout: 90_000, intervals: [1_000] },
      )
      .toContainEqual(
        expect.objectContaining({
          principal: { kind: "user", id: h.workspace.human },
          accessLevel: "write",
        }),
      );
    const laterBody =
      "# Live Canvas\n\nA later reviewer edit is visible to the confirmed channel.\n";
    const editable = await h.client.document.get.query({
      projectId: h.projectId,
      documentId: publishing.documentId,
      actingTaskId: ownerTask,
    });
    if (editable.backing.kind !== "provider" || !editable.backing.observationId)
      throw new Error("Published Canvas has no current provider observation");
    await h.client.document.providerUpdate.mutate({
      projectId: h.projectId,
      documentId: publishing.documentId,
      revisionId: editable.revision.id,
      observationId: editable.backing.observationId,
      commandId: `canvas-later-edit-${ownerTask}`,
      title: editable.title,
      body: laterBody,
      rationale: "Exercise later human edits on the explicitly published live Canvas",
    });
    const later = await h.client.document.get.query({
      projectId: h.projectId,
      documentId: publishing.documentId,
      actingTaskId: ownerTask,
    });
    expect(later.version).toBeGreaterThan(acceptedDocument.version);
    expect(later.body).toContain("A later reviewer edit is visible to the confirmed channel.");
    const remoteLater = await h.client.e2e.getSlackFakeCanvas.query({
      projectId: h.projectId,
      documentId: publishing.documentId,
    });
    expect(JSON.stringify(remoteLater.blocks)).toContain(
      "A later reviewer edit is visible to the confirmed channel.",
    );
    await canvas.published(publishing.task.id, publishing.documentId, requestId, B);
    const beforeRevoke = await canvas.mirror(publishing.task.id, publishing.documentId, requestId);
    const ownerRevokesBefore = beforeRevoke.fakeSlack.accessCalls.filter(
      (row) => row.operation === "delete" && row.principal.id === h.workspace.human,
    ).length;
    await postSignedSlack(
      request,
      h.workspace,
      h.accountIntegrationId,
      "events",
      JSON.stringify({
        type: "event_callback",
        team_id: h.workspace.team,
        api_app_id: h.workspace.appId,
        event_id: `Ev-canvas-archive-${crypto.randomUUID()}`,
        event: {
          type: "channel_archive",
          channel: B,
          user: h.workspace.human,
          event_ts: "1960000300.000100",
        },
      }),
    );
    await expect
      .poll(
        async () => {
          await canvas.sweep(publishing.documentId);
          return (
            await canvas.mirror(publishing.task.id, publishing.documentId, requestId)
          ).fakeSlack.grantedPrincipals.some(
            (row) => row.principal.kind === "channel" && row.principal.id === B,
          );
        },
        { timeout: 90_000, intervals: [1_000] },
      )
      .toBe(false);
    await expect
      .poll(
        async () => {
          await canvas.sweep(publishing.documentId);
          const mirror = await canvas.mirror(publishing.task.id, publishing.documentId, requestId);
          const core = await canvas.core(publishing.task.id);
          return (
            mirror.publication?.linkReceiptPresent === false &&
            !core.messages.some(
              (row) => row.channel === B && row.ts === selectedProof.providerMessageId,
            )
          );
        },
        { timeout: 90_000, intervals: [1_000] },
      )
      .toBe(true);
    const withdrawn = await canvas.mirror(publishing.task.id, publishing.documentId, requestId);
    expect(withdrawn.fakeSlack.grantedPrincipals).toContainEqual(
      expect.objectContaining({
        principal: { kind: "user", id: h.workspace.human },
        accessLevel: "write",
      }),
    );
    expect(withdrawn.accessReceipts).toContainEqual(
      expect.objectContaining({
        intent: "revoke",
        status: "confirmed",
        principalKind: "channel",
        principalId: B,
      }),
    );
    expect(
      withdrawn.fakeSlack.accessCalls.filter(
        (row) => row.operation === "delete" && row.principal.id === h.workspace.human,
      ),
    ).toHaveLength(ownerRevokesBefore);
    expect(withdrawn.publication?.confirmedPublicationProof).toBeNull();
    expect(withdrawn.publication?.status).not.toBe("published");
    expect(withdrawn.fakeSlack.accessCalls.filter((row) => row.principal.id === C)).toEqual([]);
    expect(
      (
        await h.client.document.get.query({
          projectId: h.projectId,
          documentId: publishing.documentId,
        })
      ).body,
    ).toBe(later.body);
    const retained = await canvas.core(publishing.task.id);
    expect(retained.grants).toEqual([]);
    if (terminal) {
      await canvas.submit(request, terminal);
      await canvas.sweep(publishing.documentId);
      const replay = await canvas.mirror(publishing.task.id, publishing.documentId, requestId);
      expect((await canvas.core(publishing.task.id)).reviews).toEqual(retained.reviews);
      expect(replay.fakeSlack.canvasGrantCount).toBe(withdrawn.fakeSlack.canvasGrantCount);
      expect(replay.fakeSlack.grantedPrincipals).toEqual(withdrawn.fakeSlack.grantedPrincipals);
    }
    if (surface !== "card") {
      const staleTask = await h.createAndSubmitDocument(
        ownerTask,
        "Prepare another document for review.",
        "1960000200.000100",
      );
      const staleState = await h.cardState(ownerTask);
      const staleCard = staleState.cards.find((row) => row.attemptId === staleTask.attemptId);
      const staleDocument = staleState.items.find(
        (row) => row.attemptId === staleTask.attemptId && row.role === "primary",
      )?.documentId;
      if (!staleCard || !staleDocument) throw new Error("Later DM Result/card missing");
      const stale = {
        task: staleTask,
        card: staleCard,
        documentId: staleDocument,
        title: `Slack Result document ${String(staleTask.number)}`,
      };
      await openConfirmation(stale);
      const form = page.getByTestId("result-publication-confirmation");
      await expect(form).toBeVisible();
      await expect(form.getByTestId("result-publication-destination")).toHaveCount(1);
      await canvas.press(request, stale.task.id, stale.card, "result.accept");
      await accept(stale.task.id, stale.task.attemptId);
      await expect(form.getByRole("alert")).toHaveCount(1);
      await expect(form.getByRole("alert")).toContainText(
        "This Result changed. Refresh to see it.",
      );
      await expect(form.getByTestId("result-publication-confirm")).toBeDisabled();
      const refresh = form.getByRole("button", { name: "Refresh", exact: true });
      await expect(refresh).toBeEnabled();
      await page.screenshot({
        path: screenshotPath(`canvas-${surface}-stale-confirmation-390.png`),
      });
      try {
        await refresh.click({ timeout: 15_000 });
      } catch (error) {
        await test.info().attach("publication-refresh-actionability", {
          contentType: "application/json",
          body:
            String(error) +
            "\n" +
            JSON.stringify(
              await page.evaluate(() => {
                const element = document.querySelector(
                  '[data-testid="result-publication-prepare-retry"]',
                );
                if (!element) return { missing: true, text: document.body.innerText };
                const style = getComputedStyle(element);
                return {
                  html: element.outerHTML,
                  rect: element.getBoundingClientRect().toJSON(),
                  transform: style.transform,
                  animation: style.animation,
                  pointerEvents: style.pointerEvents,
                  inert: element.closest("[inert]")?.outerHTML.slice(0, 500) ?? null,
                  animations: document.getAnimations().map((animation) => ({
                    playState: animation.playState,
                    currentTime: animation.currentTime,
                    effect: animation.effect?.getComputedTiming(),
                  })),
                };
              }),
            ),
        });
        throw error;
      }
      await expect(form).toBeHidden({ timeout: SLACK_RESULT_UI_TIMEOUT });
      expect((await canvas.mirror(stale.task.id, stale.documentId)).publication).toBeNull();
      await h.agentExited(stale.task.coordinatorAgentId);
    }
  } finally {
    await h.close();
  }
}
