import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { expect, test, type Page } from "@playwright/test";
import { readInvitationToken, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { openProjectSettings, openQuickCreate, switchSidebarMode } from "./helpers/sidebar";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { actionReadFailure, failNextDocumentReload } from "./helpers/trpc-request-capture";
import { routeOnce, unroute } from "./helpers/routes";

function baseURL(): string {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Playwright baseURL is not set");
  return value;
}

async function expectPage(page: Page, path: string, heading: string): Promise<void> {
  const response = await page.goto(path);
  expect(response).not.toBeNull();
  expect(response?.status() ?? 500).toBeLessThan(500);
  await expect(page.getByText(heading, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText(heading, { exact: true })).toBeVisible();
}

function fixtureToken(fixture: { created: boolean; token: string | null }): string {
  expect(fixture.created).toBe(true);
  if (!fixture.token) throw new Error("expected a newly-created fixture token");
  return fixture.token;
}

async function expectNoRepositoryUi(page: Page): Promise<void> {
  await expect(
    page.getByText(/repository|base branch|worktree|pull request|merge request/i),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /branch|changes|diff|worktree|pull request|merge request/i }),
  ).toHaveCount(0);
  await expect(page.getByText("No changes", { exact: true })).toHaveCount(0);
  await expect(page.locator("nextjs-portal")).toHaveCount(0);
}

/** Expand the task brief and open the document ref it names in the live drawer. */
async function openDocumentDrawerFromBrief(page: Page, documentRef: string): Promise<void> {
  await page.getByRole("button", { name: "Expand description" }).click();
  await page.locator(`a[href="${documentRef}"]`).first().click();
  await expect(page.getByTestId("document-drawer")).toBeVisible();
}

function waitForTrpcQuery(page: Page, procedure: string) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return decodeURIComponent(url.pathname).includes(procedure) && response.ok();
  });
}

test.describe("capstone browser surfaces", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  /**
   * The canonical-document baseline in this file contains a rendered timestamp,
   * so the committed PNG is only reproducible if the browser's clock zone and
   * locale are fixed. This host happens to be UTC/en-US already; pinning them
   * makes that a guarantee rather than a coincidence, and keeps the baseline
   * machine-independent. Scoped to this describe so no other spec's baseline
   * shifts underneath it.
   */
  test.use({ timezoneId: "UTC", locale: "en-US" });

  let fixtureRuntime: FakeRuntime | undefined;
  test.afterAll(async () => {
    await fixtureRuntime?.close();
  });

  const namespace = `capstone${Date.now().toString(36)}`;
  const canonicalDocumentTitle = "E2E collaboration brief";
  /**
   * A fixed instant for the canonical document's `updatedAt`. A live timestamp
   * renders at a width that changes between runs, which moves the task link
   * beside it AND the right edge of any mask placed over it — so the header can
   * only be screenshotted unmasked if this value is deterministic.
   */
  const canonicalDocumentUpdatedAt = "2026-01-02T03:04:05.000Z";
  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let invitationInvitee: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let pendingMatchingInvitationToken = "";
  let client: ReturnType<typeof createTrpcClient>;
  let resetHealth: (() => Promise<void>) | null = null;
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;
  let expectedDiagnostics: RegExp[] = [];
  let projectId = "";
  let projectSlug = "";
  let collab: Awaited<
    ReturnType<ReturnType<typeof createTrpcClient>["e2e"]["seedCollabProjectFixtures"]["mutate"]>
  >;
  let claims: Awaited<
    ReturnType<ReturnType<typeof createTrpcClient>["e2e"]["seedClaimFixtures"]["mutate"]>
  >;
  let invitations: Awaited<
    ReturnType<ReturnType<typeof createTrpcClient>["e2e"]["seedInvitationFixtures"]["mutate"]>
  >;

  test("setup: production repo-less project plus bounded capstone fixtures", async ({
    page,
    request,
  }) => {
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-${namespace}@example.com`,
      password: "password12345",
      handle: `pw-${namespace}`,
      organizationHandle: `org-${namespace}`,
    });
    invitationInvitee = await seedAuthUserAndOrg(request, {
      email: `pw-${namespace}-invitee@example.com`,
      password: "password12345",
      handle: `pw-${namespace}-invitee`,
      organizationHandle: `org-${namespace}-invitee`,
    });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookieHeader = (await page.context().cookies())
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
    client = createTrpcClient(baseURL(), cookieHeader);
    resetHealth = async () => {
      await client.e2e.setHealthOriginOverride.mutate({
        accountId: seed.organizationId,
        mode: "reset",
      });
    };
    projectSlug = `collab-${namespace}`;
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: projectSlug,
      description: "Collaboration-only acceptance fixture",
    });
    projectId = project.id;
    const coordinator = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Coordinates collaboration tasks",
      systemPrompt: "Coordinate the collaboration",
      agent: { type: "claude", model: "sonnet" },
    });
    if (!coordinator) throw new Error("failed to create coordinator role");
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "collab",
      coordinatorRoleId: coordinator.id,
      roleIds: [],
      isCollabWorkflow: true,
    });
    if (!workflow) throw new Error("failed to create collab workflow");
    collab = await client.e2e.seedCollabProjectFixtures.mutate({ projectId, namespace });
    fixtureRuntime = await connectFakeRuntime(client, baseURL(), {
      name: "Slack runtime",
      ackCommands: true,
    });
    claims = await client.e2e.seedClaimFixtures.mutate({
      runtimeId: fixtureRuntime.runtimeId,
      accountId: seed.organizationId,
      projectId,
      namespace,
    });
    invitations = await client.e2e.seedInvitationFixtures.mutate({
      accountId: seed.organizationId,
      namespace,
    });
    await client.invitation.create.mutate({
      accountId: seed.organizationId,
      identifier: invitationInvitee.email,
      role: "member",
    });
    pendingMatchingInvitationToken = await readInvitationToken(invitationInvitee.email);
  });

  test.beforeEach(({ page }) => {
    expectedDiagnostics = [];
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    try {
      await backgroundErrors.expectOnly(expectedDiagnostics);
    } finally {
      backgroundErrors.dispose();
      await resetHealth?.();
    }
  });

  test("repo-less default-user collab tasks and documents render without code assumptions", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`/${seed.organizationHandle}/${projectSlug}`);
    await expect(page).toHaveURL(new RegExp(`/${seed.organizationHandle}/${projectSlug}$`));
    // Native user-created collaboration tasks remain on the User source tab.
    await switchSidebarMode(page, "user");
    await expect(
      page.getByText("Align on the launch decision", { exact: true }).last(),
    ).toBeVisible();
    await expectNoRepositoryUi(page);
    // Something is archived: the header's archive toggle is there, revealed
    // with the row's hover.
    await expect(page.getByTestId(`sidebar-done-toggle-${projectId}`)).toBeAttached();

    await page.goto(
      `/${seed.organizationHandle}/${projectSlug}/${String(collab.activeTask.number)}`,
    );
    await expect(
      page.getByText("Align on the launch decision", { exact: true }).last(),
    ).toBeVisible();
    await expectNoRepositoryUi(page);

    await page.goto(
      `/${seed.organizationHandle}/${projectSlug}/${String(collab.completedTask.number)}`,
    );
    await expect(
      page.getByText("Document the launch decision", { exact: true }).last(),
    ).toBeVisible();
    await expectNoRepositoryUi(page);

    // The completed task created the document, so its sidebar row opens the
    // create as a revision diff: empty on the left, the whole body on the right.
    const documentRef = `unc://${projectSlug}/document/${String(collab.document.seq)}`;
    await expect(page.getByTestId("sidebar-documents")).toContainText("Documents");
    await page.getByTestId(`sidebar-document-${documentRef}`).click();
    const diffDrawer = page.getByRole("dialog").last();
    await expect(diffDrawer).toContainText(`E2E ${namespace} collaboration brief`);
    // The header names the created revision, never the bare document.
    await expect(
      diffDrawer
        .locator('[data-slot="ref-header"]')
        .getByRole("button", { name: "Copy ref", exact: true }),
    ).toHaveAttribute("data-copy-ref", `${documentRef}-1`);
    await expect(diffDrawer).toContainText("Proceed with a staged launch");
    await page.keyboard.press("Escape");
    await expect(diffDrawer).toBeHidden();

    // The brief names the document by ref; that link opens the live document
    // drawer read-only on the current revision, and Edit opens the editor.
    await openDocumentDrawerFromBrief(page, documentRef);
    const drawer = page.getByRole("dialog").last();
    await expect(drawer.getByTestId("document-view-title")).toHaveText(
      `E2E ${namespace} collaboration brief`,
    );
    await expect(drawer).toContainText("Proceed with a staged launch");
    await expect(drawer).toContainText("Product owns customer messaging");
    await expect(drawer.getByText("This document is empty.")).toHaveCount(0);
    await drawer.getByTestId("document-edit").click();
    await expect(drawer.getByLabel("Document title")).toHaveValue(
      `E2E ${namespace} collaboration brief`,
    );
    await expect(drawer.getByRole("button", { name: "Save", exact: true })).toBeVisible();
    // Provenance is in the drawer's Details disclosure — the same metadata panel
    // the document page shows in its rail, collapsed here because a drawer has
    // no rail to put it in.
    await drawer.getByRole("button", { name: "Details" }).click();
    await expect(drawer.getByTestId("document-task-link")).toBeVisible();

    await page.goto(
      `/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(collab.document.seq)}`,
    );
    await expect(page).toHaveURL(
      new RegExp(
        `/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(collab.document.seq)}$`,
      ),
    );
    await expect(page.getByTestId("document-view-title")).toHaveText(
      `E2E ${namespace} collaboration brief`,
    );
    await page.getByTestId("document-edit").click();
    await expect(page.getByTestId("document-editor").getByLabel("Document title")).toHaveValue(
      `E2E ${namespace} collaboration brief`,
    );
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();
  });

  test("repo-less no-Slack Collab quick-create opens a planless conversation draft", async ({
    page,
  }) => {
    const brief = `UI no Slack breakout ${namespace}`;
    await loginViaApi(page, { email: seed.email, password: "password12345" });
    await page.goto(`/${seed.organizationHandle}/${projectSlug}`);
    await openQuickCreate(page, projectId);

    await expect(page.getByTestId("quick-create-deliverable-code")).toHaveCount(0);
    await page.getByRole("button", { name: "Collab", exact: true }).click();
    await expect(page.getByRole("combobox", { name: "Workflow" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Collab", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const editor = page.locator('[contenteditable="true"]').last();
    await editor.click();
    await editor.pressSequentially(brief);
    await page.getByRole("button", { name: "Create & open" }).click();
    await expect(page).toHaveURL(/\/\d+$/);

    let created: Awaited<ReturnType<typeof client.task.list.query>>[number] | undefined;
    await expect
      .poll(async () => {
        const rows = await client.task.list.query({
          projectId,
          includeArchived: true,
          kinds: ["collab"],
        });
        created = rows.find((task) => task.briefExcerpt === brief);
        return created?.id ?? null;
      })
      .not.toBeNull();
    if (!created) throw new Error("UI-created collab task was not found");
    const [snapshot, taskDetail] = await Promise.all([
      client.task.snapshot.query({ projectId, taskId: created.id }),
      client.task.get.query({ projectId, id: created.id }),
    ]);
    expect(snapshot?.task).toMatchObject({
      kind: "collab",
      deliveryCode: "not_required",
      origin: "ui",
      source: "user",
    });
    expect(
      await client.task.externalConversationLink.query({ projectId, taskId: created.id }),
    ).toBeNull();
    // The snapshot carries the task entity, which has no result requirement;
    // the task detail does.
    expect(taskDetail?.resultRequirement).toBe("optional");

    // Create & open lands on the setup draft: the brief stays editable and the
    // collab workflow is preselected until the user starts it.
    await page.reload();
    await expect(page.getByTestId("task-setup-primary")).toBeVisible();
    await expect(page.locator('[contenteditable="true"]').filter({ hasText: brief })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "collab Collab workflow", exact: true }),
    ).toBeVisible();
    await expect(page.getByTestId("task-slack-link")).toHaveCount(0);
    await expectNoRepositoryUi(page);
  });

  test("owning completed task can edit and persist its document", async ({ page }) => {
    const persistedSentence = "The owning task records this durable handoff.";
    await loginViaApi(page, { email: seed.email, password: seed.password });
    // child C owns the document whose edit/save/reload persistence this test verifies.
    await page.goto(
      `/${seed.organizationHandle}/${projectSlug}/${String(collab.completedTask.number)}`,
    );
    await openDocumentDrawerFromBrief(
      page,
      `unc://${projectSlug}/document/${String(collab.document.seq)}`,
    );

    let drawer = page.getByTestId("document-drawer");
    await drawer.getByTestId("document-edit").click();
    await drawer.getByRole("button", { name: "Save", exact: true }).scrollIntoViewIfNeeded();
    await expect(drawer).toHaveScreenshot("document-drawer-editable.png", {
      animations: "disabled",
      caret: "hide",
      mask: [
        drawer.getByTestId("document-updated-at"),
        // A hidden match (a closed popover's option) would take the mask instead.
        drawer
          .getByText(new RegExp(namespace, "i"), { exact: false })
          .filter({ visible: true })
          .first(),
        // The whole editor fits the drawer, so the Title input (whose value
        // carries the per-run namespace and is not text for getByText) is in
        // the capture and must be masked separately.
        drawer.getByLabel("Document title"),
      ],
    });
    // One editor over the whole body; the sentence goes in as a new paragraph
    // after everything the document already says.
    const body = drawer.getByTestId("document-body").getByRole("textbox");
    await expect(body).toBeVisible();
    const finalParagraph = body.locator(":scope > p").last();
    // End stops at a visual line inside contenteditable. Put the selection at
    // the actual end of the final block, then let Milkdown handle Enter.
    await body.focus();
    await finalParagraph.evaluate((paragraph) => {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await body.press("Enter");
    const appendedParagraph = body.locator(":scope > p").last();
    await expect(appendedParagraph).toBeEmpty();
    await body.pressSequentially(persistedSentence);
    await expect(appendedParagraph).toHaveText(persistedSentence);
    await body.blur();
    await drawer.getByRole("button", { name: "Save", exact: true }).click();
    // Reload only after Save commits; navigation can abort a pending request.
    await expect
      .poll(
        async () =>
          (await client.document.get.query({ projectId, documentId: collab.document.id })).body,
      )
      .toContain(persistedSentence);

    await page.reload();
    await openDocumentDrawerFromBrief(
      page,
      `unc://${projectSlug}/document/${String(collab.document.seq)}`,
    );
    drawer = page.getByRole("dialog").last();
    await expect(drawer).toContainText(persistedSentence);
  });

  test("canonical document page links back to its owning task", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const current = await client.document.get.query({
      projectId,
      documentId: collab.document.id,
    });
    await client.document.update.mutate({
      projectId,
      documentId: current.id,
      version: current.version,
      title: canonicalDocumentTitle,
      kind: current.kind,
      body: current.body,
      rationale: "Stabilize the canonical document visual fixture before capture",
    });
    // Must follow the update: `document.update` stamps `updatedAt` with the
    // wall clock, so pinning has to be the last write before the capture.
    await client.e2e.pinDocumentUpdatedAt.mutate({
      projectId,
      documentId: collab.document.id,
      updatedAt: canonicalDocumentUpdatedAt,
    });
    await page.goto(
      `/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(collab.document.seq)}`,
    );
    await expect(page).toHaveURL(
      new RegExp(
        `/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(collab.document.seq)}$`,
      ),
    );
    const documentPage = page.getByTestId("document-page");
    await expect(documentPage.getByTestId("document-view-title")).toHaveText(
      canonicalDocumentTitle,
    );
    // Unscoped: `updated` and the source-task link are facts ABOUT the document,
    // so they live in the right sidebar's metadata panel now, not in the reading
    // column. Regex, not a literal: Chromium's ICU renders the AM/PM separator
    // as U+202F in newer versions. Asserting the pinned value here means an
    // unpinned environment fails with a readable message instead of a pixel diff.
    const panel = page.getByTestId("document-meta-panel");
    await expect(panel.getByTestId("document-updated-at")).toHaveText(/^1\/2\/2026, 3:04:05\s?AM$/);
    const taskLink = panel.getByTestId("document-task-link");
    await expect(taskLink).toContainText("Document the launch decision");
    await taskLink.click();
    await expect(page).toHaveURL(
      new RegExp(
        `/${seed.organizationHandle}/${projectSlug}/${String(collab.completedTask.number)}$`,
      ),
    );

    await page.goBack();
    await expect(documentPage.getByRole("textbox", { name: "General comment" })).toBeVisible();
    await expect(documentPage.getByRole("button", { name: "Create task" })).toBeDisabled();
    // No mask: with `updatedAt` pinned and the zone/locale fixed, every pixel of
    // this header is deterministic. Masking the timestamp would also hide the
    // moving edge of the mask box itself, which is what made this flake — and it
    // would cost the header the only coverage it has.
    await expect(documentPage).toHaveScreenshot("document-canonical-page.png", {
      animations: "disabled",
      caret: "hide",
    });
  });

  test("task document deletion has no user control", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(
      `/${seed.organizationHandle}/${projectSlug}/${String(collab.completedTask.number)}`,
    );
    await openDocumentDrawerFromBrief(
      page,
      `unc://${projectSlug}/document/${String(collab.document.seq)}`,
    );
    const drawer = page.getByTestId("document-drawer");
    await drawer.getByRole("button", { name: "Details" }).click();
    // Delete is offered only for a Library document; a task document's
    // actions menu offers Promote instead, and the panel says which this is.
    await expect(drawer).toContainText(/Task document/i);
    await drawer.getByTestId("document-actions").click();
    await expect(page.getByRole("menuitem", { name: "Promote to Library" })).toBeVisible();
    await expect(page.getByTestId("document-delete")).toHaveCount(0);
    await page.keyboard.press("Escape");
  });

  test("stale document save reports a conflict without overwriting the newer version", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(
      `/${seed.organizationHandle}/${projectSlug}/${String(collab.completedTask.number)}`,
    );
    await openDocumentDrawerFromBrief(
      page,
      `unc://${projectSlug}/document/${String(collab.document.seq)}`,
    );
    const drawer = page.getByTestId("document-drawer");
    await drawer.getByTestId("document-edit").click();
    const editor = drawer.getByTestId("document-body").getByRole("textbox");
    await editor.click();
    await editor.press("ControlOrMeta+End");
    await editor.pressSequentially(" This stale browser edit must not win.");

    const current = await client.document.get.query({
      projectId,
      documentId: collab.document.id,
    });
    await client.document.update.mutate({
      projectId,
      documentId: current.id,
      version: current.version,
      title: current.title,
      kind: current.kind,
      body: current.body,
      rationale: "Create a newer version while the browser holds a stale base",
    });

    expectedDiagnostics = [
      /^console: Failed to load resource: the server responded with a status of 409 \(Conflict\)$/,
      /^tRPC 409: .*\/api\/trpc\/document\.update/,
      /^tRPC error CONFLICT: .*\/api\/trpc\/document\.update/,
    ];
    await drawer.getByRole("button", { name: "Save", exact: true }).click();
    const conflict = drawer.getByTestId("document-conflict");
    await expect(conflict).toContainText(/changed|conflict/i);
    await expect(conflict).toBeInViewport({ ratio: 1 });
    const scrollerBox = await drawer.getByTestId("document-editor-body").boundingBox();
    const bodyBox = await drawer.getByTestId("document-body").boundingBox();
    const conflictBox = await conflict.boundingBox();
    const saveBox = await drawer.getByTestId("document-save-bar").boundingBox();
    if (!scrollerBox || !bodyBox || !conflictBox || !saveBox)
      throw new Error("Missing conflict editor layout box");
    const scrollerBottom = scrollerBox.y + scrollerBox.height;
    const visibleBodyBottom = Math.min(bodyBox.y + bodyBox.height, scrollerBottom);
    expect(conflictBox.y).toBeGreaterThanOrEqual(scrollerBottom);
    expect(conflictBox.y).toBeGreaterThanOrEqual(visibleBodyBottom);
    expect(conflictBox.y + conflictBox.height).toBeLessThanOrEqual(saveBox.y);
    expectedDiagnostics.push(/^tRPC error INTERNAL_SERVER_ERROR: .*\/api\/trpc\/document\.get/);
    const failedRead = await failNextDocumentReload(page, current.id);
    try {
      await conflict.getByRole("button", { name: "Reload latest" }).click();
      const toast = page.locator("[data-sonner-toast]").filter({
        hasText: actionReadFailure().error.json.message,
      });
      await expect(toast).toHaveCount(1);
      await expect(conflict.getByRole("button", { name: "Reload latest" })).toBeEnabled();
      await expect(editor).toContainText("This stale browser edit must not win.");
    } finally {
      await failedRead.dispose();
    }
    const latest = await client.document.get.query({ projectId, documentId: current.id });
    expect(latest.body).not.toContain("This stale browser edit must not win.");
  });

  test("Slack settings: healthy origin preserves project integration inventory", async ({
    page,
  }) => {
    await client.e2e.setHealthOriginOverride.mutate({
      accountId: seed.organizationId,
      mode: "healthy",
    });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`/${seed.organizationHandle}/${projectSlug}`);
    const projectIntegrationsResponse = waitForTrpcQuery(page, "directory.listProjectIntegrations");
    await openProjectSettings(page, projectId, "integrations");
    await projectIntegrationsResponse;
    const directory = await client.directory.listProjectIntegrations.query({ projectId });
    const slackIntegrations = directory.integrations.filter(
      (integration) => integration.provider === "slack",
    );
    expect(slackIntegrations).toHaveLength(3);

    const projectIntegrations = page.getByTestId("settings-project-integrations");
    await expect(
      projectIntegrations.locator('[data-testid^="settings-project-integration-row-"]:visible'),
    ).toHaveCount(3);
    for (const integration of slackIntegrations) {
      const row = projectIntegrations.getByTestId(
        `settings-project-integration-row-${integration.id}`,
      );
      await expect(row).toContainText(integration.externalWorkspaceId ?? "");
      if (integration.bindingStatus === "enabled") {
        expect(integration.runtimeName).not.toBeNull();
        expect(integration.workflowName).not.toBeNull();
        if (integration.status === "connected") {
          await expect(row).toContainText(
            `${integration.runtimeName ?? ""} · ${integration.workflowName ?? ""}`,
          );
        }
      }
      if (integration.status !== "connected") {
        const statusLabel = {
          unchecked: "Not checked",
          credentials_invalid: "Credentials invalid",
          oauth_disconnected: "Reconnect",
          uninstalled: "Uninstalled",
          suspended: "Suspended",
          sync_failed: "Sync failed",
          tokens_revoked: "Credentials revoked",
          disconnected: "Disconnected",
          token_expired: "Token expired",
          binding_disabled: "Project binding disabled",
          binding_unconfigured: "Project setup required",
        }[integration.status];
        await expect(row).toContainText(statusLabel);
      }
    }
    // The wake-bot detail is prose in a table-width box under `TableCell`'s
    // nowrap: unwrapped it ran past the table and scrolled the container
    // sideways, clipping the identity column. Chromium hides that because the
    // global `p { text-wrap: pretty }` re-enables wrapping on paragraphs;
    // Safari keeps the inherited nowrap. So the box itself must wrap.
    const firstRow = projectIntegrations
      .locator('[data-testid^="settings-project-integration-row-"]:visible')
      .first();
    await firstRow.click();
    await expect(
      projectIntegrations.locator('[data-testid^="settings-project-integration-detail-"]'),
    ).toContainText("Wake bots");
    expect(
      await projectIntegrations
        .locator('[data-testid^="settings-project-integration-detail-"] > td > div')
        .evaluate((box) => getComputedStyle(box).whiteSpace),
    ).toBe("normal");
    expect(
      await projectIntegrations
        .getByTestId("settings-project-integrations-table")
        .evaluate((table) => {
          const container = table.parentElement ?? table;
          return container.scrollWidth <= container.clientWidth;
        }),
    ).toBe(true);
    await firstRow.click();
    await expect(
      projectIntegrations.locator('[data-testid^="settings-project-integration-detail-"]'),
    ).toHaveCount(0);
    const organizationSettings = projectIntegrations.getByRole("button", {
      name: "Organization settings",
    });
    await organizationSettings.focus();
    await expect(organizationSettings).toBeFocused();
    await projectIntegrations.evaluate((element) => {
      element.style.width = "768px";
    });
    await expect(projectIntegrations).toHaveScreenshot("slack-settings-healthy.png", {
      animations: "disabled",
      caret: "hide",
      mask: [projectIntegrations.locator("p").first(), projectIntegrations.locator("table")],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/home?projectId=${projectId}&settings=integrations`);
    const mobileProjectIntegrations = page.getByTestId("settings-project-integrations");
    await expect(mobileProjectIntegrations).toBeVisible({ timeout: 20_000 });
    const mobileOrganizationSettings = mobileProjectIntegrations.getByRole("button", {
      name: "Organization settings",
    });
    await mobileOrganizationSettings.focus();
    await expect(mobileOrganizationSettings).toBeFocused();
    const actionBox = await mobileOrganizationSettings.boundingBox();
    if (!actionBox) throw new Error("organization settings action is not visible at 390px");
    expect(actionBox.x).toBeGreaterThanOrEqual(0);
    expect(actionBox.x + actionBox.width).toBeLessThanOrEqual(390);
    await expect(
      mobileProjectIntegrations.locator(
        '[data-testid^="settings-project-integration-row-"]:visible',
      ),
    ).toHaveCount(3);
    await expect(mobileProjectIntegrations).toHaveScreenshot("slack-settings-healthy-390.png", {
      animations: "disabled",
      caret: "hide",
      mask: [
        mobileProjectIntegrations.locator("p").first(),
        mobileProjectIntegrations.locator("table"),
      ],
    });

    const accountIntegrationsResponse = waitForTrpcQuery(page, "directory.listAccountIntegrations");
    await mobileOrganizationSettings.click();
    await accountIntegrationsResponse;
    const accountIntegrations = page.getByTestId("settings-account-integrations");
    // The row is the control, so what an admin must see is that every row is a
    // focus stop announcing its one action — there is no button column.
    for (const integration of slackIntegrations) {
      await expect(
        accountIntegrations.getByTestId(`settings-integration-row-${integration.id}`),
      ).toHaveAttribute("tabindex", "0");
    }
  });

  test("Slack settings: unusable origin preserves project integration inventory", async ({
    page,
  }) => {
    await client.e2e.setHealthOriginOverride.mutate({
      accountId: seed.organizationId,
      mode: "unusable",
    });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`/${seed.organizationHandle}/${projectSlug}`);
    const projectIntegrationsResponse = waitForTrpcQuery(page, "directory.listProjectIntegrations");
    await openProjectSettings(page, projectId, "integrations");
    await projectIntegrationsResponse;
    const directory = await client.directory.listProjectIntegrations.query({ projectId });
    const slackIntegrations = directory.integrations.filter(
      (integration) => integration.provider === "slack",
    );
    expect(slackIntegrations).toHaveLength(3);
    const projectIntegrations = page.getByTestId("settings-project-integrations");
    await expect(
      projectIntegrations.locator('[data-testid^="settings-project-integration-row-"]:visible'),
    ).toHaveCount(3);
    await projectIntegrations.evaluate((element) => {
      element.style.width = "768px";
    });
    await expect(projectIntegrations).toHaveScreenshot("slack-settings-unusable.png", {
      animations: "disabled",
      caret: "hide",
      mask: [projectIntegrations.locator("p").first(), projectIntegrations.locator("table")],
    });
  });

  test("claim pages: invalid, terminal, disabled, signed, and redemption branches", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const invalidResponse = await page.goto(`/claim/${claims.invalid.token}`);
    expect(invalidResponse?.status() ?? 500).toBeLessThan(500);
    await expect(page.getByText("Link not valid", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText("Link not valid", { exact: true })).toBeVisible();
    await expectPage(page, `/claim/${fixtureToken(claims.consumed)}`, "Link already used");
    await expectPage(page, `/claim/${fixtureToken(claims.expired)}`, "Link expired");
    await expectPage(
      page,
      `/claim/${fixtureToken(claims.selfServeDisabled)}`,
      "Self-serve linking is off",
    );
    await expectPage(
      page,
      `/claim/${fixtureToken(claims.integrationDisabled)}`,
      "Slack connection unavailable",
    );
    await expectPage(page, `/claim/${fixtureToken(claims.wrongAccount)}`, "Wrong account");

    const matchingPath = `/claim/${fixtureToken(claims.openMatching)}`;
    await expectPage(page, matchingPath, `Join ${seed.organizationHandle} and connect Slack`);
    await expect(page.getByTestId("claim-confirm-submit")).toBeEnabled();
    await page.getByTestId("claim-confirm-submit").click();
    await expect(page).toHaveURL("/home");
    // Durable DB-visible outcome: after the explicit redeem mutation succeeds,
    // the same signed token resolves through the server as consumed. This goes
    // red if the button loses its handler or redemption stops updating state.
    await expectPage(page, matchingPath, "Link already used");
  });

  test("claim pages: logged-out existing redirects and new user gets fixed-email signup", async ({
    page,
  }) => {
    await page.context().clearCookies();
    const existingPath = `/claim/${fixtureToken(claims.loggedOutExisting)}`;
    await page.goto(existingPath);
    await expect(page).toHaveURL(`/login?next=${encodeURIComponent(existingPath)}`);
    await page.goto(existingPath);
    await expect(page).toHaveURL(`/login?next=${encodeURIComponent(existingPath)}`);

    const newPath = `/claim/${fixtureToken(claims.loggedOutNew)}`;
    await page.goto(newPath);
    await expect(page.getByText("Create your unc account", { exact: true })).toBeVisible();
    const email = page.locator("#claim-email");
    await expect(email).toBeDisabled();
    await expect(email).toHaveValue(`e2e-${namespace}-new@example.test`);
    await expect(page.getByTestId("claim-signup-submit")).toBeEnabled();
    await page.reload();
    await expect(page.getByTestId("claim-signup-form")).toBeVisible();
  });

  test("invitation pages: invalid and terminal branches are non-consuming", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const invalidResponse = await page.goto(`/invitations/${invitations.invalid.token}`);
    expect(invalidResponse?.status() ?? 500).toBeLessThan(500);
    await expect(page.getByText("Invitation not found", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText("Invitation not found", { exact: true })).toBeVisible();
    await expectPage(
      page,
      `/invitations/${fixtureToken(invitations.accepted)}`,
      "Invitation already used",
    );
    await expectPage(
      page,
      `/invitations/${fixtureToken(invitations.revoked)}`,
      "Invitation revoked",
    );
    await expectPage(
      page,
      `/invitations/${fixtureToken(invitations.otherNonpending)}`,
      "Invitation no longer pending",
    );
    await expectPage(
      page,
      `/invitations/${fixtureToken(invitations.expired)}`,
      "Invitation expired",
    );
    await expectPage(
      page,
      `/invitations/${fixtureToken(invitations.wrongAccount)}`,
      "Wrong account",
    );
    await expectPage(
      page,
      `/invitations/${fixtureToken(invitations.wrongAccount)}`,
      "Wrong account",
    );
  });

  test("invitation pages: logged-out existing redirects and new user gets fixed-email signup", async ({
    page,
  }) => {
    await page.context().clearCookies();
    const existingPath = `/invitations/${fixtureToken(invitations.loggedOutExisting)}`;
    await page.goto(existingPath);
    await expect(page).toHaveURL(`/login?next=${encodeURIComponent(existingPath)}`);
    await page.goto(existingPath);
    await expect(page).toHaveURL(`/login?next=${encodeURIComponent(existingPath)}`);

    const newPath = `/invitations/${fixtureToken(invitations.loggedOutNew)}`;
    await page.goto(newPath);
    await expect(page.getByText("Accept invitation", { exact: true })).toBeVisible();
    const email = page.locator("#invite-email");
    await expect(email).toBeDisabled();
    await expect(email).toHaveValue(`e2e-${namespace}-new-invite@example.test`);
    await expect(page.getByTestId("invite-signup-submit")).toBeEnabled();
    await page.reload();
    await expect(page.getByTestId("invite-signup-form")).toBeVisible();
  });

  test("invitation pages: signed matching GET stays pending until explicit acceptance", async ({
    page,
  }) => {
    await loginViaApi(page, {
      email: invitationInvitee.email,
      password: invitationInvitee.password,
    });
    const path = `/invitations/${pendingMatchingInvitationToken}`;
    await page.goto(path);
    await expect(page).toHaveURL(path);
    await expect(page.getByText("Accept invitation", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText("Accept invitation", { exact: true })).toBeVisible();

    const acceptButton = page.getByTestId("invitation-confirm-submit");
    expectedDiagnostics.push(
      /console: Failed to load resource: net::ERR_FAILED/,
      /console: Failed to load resource: net::ERR_FAILED/,
    );
    await page.route("**/api/trpc/**", async (route) => {
      if (route.request().url().includes("invitation.accept")) {
        await route.abort();
        return;
      }
      await route.continue();
    });
    await acceptButton.click();
    await expect(page.getByText("Could not accept invitation", { exact: true })).toBeVisible();
    await expect(acceptButton).toBeEnabled();
    await unroute(page, "**/api/trpc/**");

    let markMutationStarted: (() => void) | undefined;
    const mutationStarted = new Promise<void>((resolve) => {
      markMutationStarted = resolve;
    });
    let releaseMutation: (() => void) | undefined;
    const mutationReleased = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });
    await page.route("**/api/trpc/**", async (route) => {
      if (route.request().url().includes("invitation.accept")) {
        markMutationStarted?.();
        await mutationReleased;
      }
      await route.continue();
    });
    await routeOnce(page, "**/api/account/ensure-active", async (route) => {
      await route.abort();
    });

    const click = acceptButton.click();
    await mutationStarted;
    await expect(acceptButton).toBeDisabled();
    releaseMutation?.();
    await click;
    await expect(page).toHaveURL("/home");
    await unroute(page, "**/api/trpc/**");

    await expectPage(page, path, "Invitation already used");
  });
});
