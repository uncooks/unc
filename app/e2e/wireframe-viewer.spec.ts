import {
  type BrowserContext,
  expect,
  type Page,
  type APIRequestContext,
  test,
  type TestInfo,
} from "@playwright/test";
import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import { createWireframeDocument } from "@/lib/wireframe/model";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";

/**
 * A task whose description links revision 1 exactly and the wireframe's
 * current revision, which is revision 2.
 */
async function seedWireframes(
  context: BrowserContext,
  page: Page,
  request: APIRequestContext,
  testInfo: TestInfo,
  large = false,
) {
  const suffix = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `wireframe-viewer-${suffix}@example.com`,
    password: "password12345",
    handle: `wireframe-viewer-${suffix}`,
    organizationHandle: `wireframe-viewer-${suffix}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const origin = testInfo.project.use.baseURL;
  if (!origin) throw new Error("Missing base URL");
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const cookies = await page.context().cookies();
  const client = createTrpcClient(
    origin,
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `wireframe-viewer-${suffix}`,
  });
  if (!project) throw new Error("Missing project");

  const firstDocument = createWireframeDocument();
  firstDocument.title = "Settings form, first revision";
  const firstRoot = firstDocument.elements[0];
  if (!firstRoot) throw new Error("Missing wireframe root");
  firstRoot.name = firstDocument.title;
  if (large) {
    firstRoot.w = 1600;
    firstRoot.h = 1800;
  }
  const first = await client.wireframe.create.mutate({
    projectId: project.id,
    document: wireframeDocumentSchema.parse(firstDocument),
    commandId: crypto.randomUUID(),
    rationale: "First viewer revision",
  });
  const coordinatorRole = await client.role.create.mutate({
    projectId: project.id,
    name: "wireframe-reviewer",
    description: "Receives wireframe review comments",
    systemPrompt: "Review saved wireframes",
    agent: { type: "claude", model: "claude" },
  });
  if (!coordinatorRole) throw new Error("Missing coordinator role");
  const task = await client.task.create.mutate({
    projectId: project.id,
    slug: `wireframe-viewer-${suffix}`,
    title: "Review saved wireframes",
    content: `[First revision](${first.ref}) and [Current revision](${first.wire})`,
    deliverable: "answer",
    requirePlanApproval: false,
  });
  await client.e2e.setTaskStatePreset.mutate({
    projectId: project.id,
    taskId: task.id,
    preset: "executing",
  });
  await client.e2e.injectAgent.mutate({
    projectId: project.id,
    taskId: task.id,
    roleId: coordinatorRole.id,
    wireName: "coordinator",
    state: "idle",
  });
  const secondDocument = structuredClone(firstDocument);
  secondDocument.title = "Settings form, revised";
  const secondRoot = secondDocument.elements[0];
  if (!secondRoot) throw new Error("Missing revised wireframe root");
  secondRoot.name = secondDocument.title;
  const second = await client.wireframe.revise.mutate({
    projectId: project.id,
    baseRef: first.ref,
    document: wireframeDocumentSchema.parse(secondDocument),
    commandId: crypto.randomUUID(),
    rationale: "Second viewer revision",
  });

  return { origin, client, projectId: project.id, task, first, second };
}

test("wireframe refs open saved exact and current revisions", async ({
  context,
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000);
  const { origin, task, first, second } = await seedWireframes(context, page, request, testInfo);
  await gotoResolved(page, `${origin}/api/go/task/${task.id}`);
  await page.getByRole("button", { name: "Expand description" }).click();
  await page.getByRole("link", { name: "First revision", exact: true }).click();
  const drawer = page.getByTestId("wireframe-drawer");
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText(first.ref);
  await expect(drawer.locator('[data-wireframe-mode="viewer"]')).toHaveAttribute(
    "aria-label",
    "Settings form, first revision, revision 1",
  );
  await drawer.getByText(first.ref, { exact: true }).hover();
  await drawer.getByRole("button", { name: "Copy ref", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(first.ref);

  await drawer.getByRole("button", { name: "History", exact: true }).click();
  await expect(
    drawer.getByRole("complementary", { name: "Wireframe revision history" }),
  ).toContainText("Second viewer revision");
  await drawer.getByRole("button", { name: "Current revision", exact: true }).click();
  await expect(drawer).toContainText(second.ref);
  await expect(drawer.locator('[data-wireframe-mode="viewer"]')).toHaveAttribute(
    "aria-label",
    "Settings form, revised, revision 2",
  );

  await drawer.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = page.getByTestId("wireframe-editor");
  await expect(editor).toBeVisible();
  await expect(drawer).toHaveCount(0);
  await editor.getByRole("button", { name: "Close", exact: true }).click();
  await expect(editor).toHaveCount(0);
});

/** The drawer on the current revision with one note placed and focused. */
async function placeNote(page: Page, origin: string, taskId: string, currentRef: string) {
  await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
  await page.getByRole("button", { name: "Expand description" }).click();
  await page.getByRole("link", { name: "Current revision", exact: true }).click();
  const drawer = page.getByTestId("wireframe-drawer");
  await expect(drawer).toContainText(currentRef);
  await drawer.locator('[data-wireframe-id="form"]').click({ position: { x: 90, y: 70 } });
  await expect(drawer.getByTestId("wireframe-note-marker")).toHaveCount(1);
  const note = drawer.getByRole("textbox", { name: "What should change?", exact: true });
  await expect(note).toBeFocused();
  return { drawer, note };
}

function captureNoteSends(page: Page): string[] {
  const bodies: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("wireframe.submitComments")) {
      bodies.push(request.postData() ?? "");
    }
  });
  return bodies;
}

test("wireframe comments: Send closes the drawer and records the batch", async ({
  context,
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000);
  const { origin, task, second } = await seedWireframes(context, page, request, testInfo);
  const sends = captureNoteSends(page);
  const { drawer, note } = await placeNote(page, origin, task.id, second.ref);
  await note.fill("Move the primary action closer to the heading.");
  await drawer
    .getByRole("textbox", { name: "General comment", exact: true })
    .fill("Keep the layout accessible.");
  await drawer.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Wireframe comments sent", { exact: true })).toBeVisible();
  await expect(drawer).toHaveCount(0);
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain("Move the primary action closer to the heading.");
  expect(sends[0]).toContain('"feedback":"Keep the layout accessible."');
  const row = page.getByTestId("transcript-user-act-wireframe-commented");
  await expect(row).toContainText("Commented on the wireframe");
  await expect(row).toContainText("Move the primary action closer to the heading.");
  await expect(row).toContainText("Keep the layout accessible.");
  await row.getByLabel("Open wireframe").click();
  await expect(page.getByTestId("wireframe-drawer")).toContainText(second.ref);
});

test("wireframe general comment sends alone; history discards and Clear preserves it", async ({
  context,
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000);
  const { origin, task, first, second } = await seedWireframes(context, page, request, testInfo);
  const sends = captureNoteSends(page);
  const { drawer, note } = await placeNote(page, origin, task.id, second.ref);
  const general = drawer.getByRole("textbox", { name: "General comment", exact: true });
  const send = drawer.getByRole("button", { name: "Send", exact: true });
  await note.fill("Remove this anchor.");
  await note.press("Escape");
  await general.fill("Discard on revision navigation.");
  await drawer.getByRole("button", { name: "1 comment", exact: true }).click();
  await page.getByRole("button", { name: "Clear all comments", exact: true }).click();
  await expect(general).toHaveText("Discard on revision navigation.");
  await expect(drawer.getByTestId("wireframe-note-marker")).toHaveCount(0);
  await expect(send).toBeEnabled();
  await drawer.getByRole("button", { name: "History", exact: true }).click();
  await drawer.getByRole("button", { name: /First viewer revision/ }).click();
  await expect(drawer).toContainText(first.ref);
  await expect(general).toHaveText("");
  await expect(send).toBeDisabled();
  await drawer.getByRole("button", { name: "Current revision", exact: true }).click();
  await expect(drawer).toContainText(second.ref);
  await expect(general).toHaveText("");
  expect(sends).toHaveLength(0);
  await general.fill("Make this screen keyboard accessible.");
  await send.click();
  await expect(drawer).toHaveCount(0);
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain('"comments":[]');
  expect(sends[0]).toContain('"feedback":"Make this screen keyboard accessible."');
  await expect(page.getByTestId("transcript-user-act-wireframe-commented")).toContainText(
    "Make this screen keyboard accessible.",
  );
});

test("wireframe comments: Mod-Enter saves and closes a note; on the viewer it sends, never past an open note", async ({
  context,
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000);
  const { origin, task, second } = await seedWireframes(context, page, request, testInfo);
  const sends = captureNoteSends(page);
  const { drawer, note } = await placeNote(page, origin, task.id, second.ref);
  const card = drawer.getByTestId("anchored-comment-popover");
  // Mod-Enter saves and closes the note without sending the batch.
  await note.pressSequentially("Tighten the **spacing**.", { delay: 5 });
  await note.press("ControlOrMeta+Enter");
  await expect(card).toHaveCount(0);
  await expect(drawer).toBeVisible();
  expect(sends).toHaveLength(0);

  // An open note holds the shortcut, wherever focus is in its card.
  await drawer.getByTestId("wireframe-note-marker").click();
  await expect(note).toContainText("spacing");
  await card.getByRole("button", { name: "Delete comment" }).focus();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(card).toHaveCount(1);
  expect(sends).toHaveLength(0);

  // Closed, focus is back on the viewer and the shortcut sends.
  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  await expect(drawer.getByTestId("wireframe-review")).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(drawer).toHaveCount(0, { timeout: 20_000 });
  expect(sends).toHaveLength(1);
  expect(sends[0]).toContain("Tighten the **spacing**.");
  const row = page.getByTestId("transcript-user-act-wireframe-commented");
  await expect(row).toContainText("Tighten the spacing.");
  await expect(row.locator("strong", { hasText: "spacing" })).toHaveCount(1);
});

test("wireframe comments: a blank note sends nothing, and a failed send keeps the drawer and the note", async ({
  context,
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000);
  const { origin, task, second } = await seedWireframes(context, page, request, testInfo);
  const sends = captureNoteSends(page);
  const { drawer, note } = await placeNote(page, origin, task.id, second.ref);

  await expect(drawer.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await note.press("Escape");
  await expect(drawer.getByTestId("wireframe-note-marker")).toHaveCount(0);
  expect(sends).toHaveLength(0);
  await expect(drawer).toBeVisible();
  await drawer.locator('[data-wireframe-id="form"]').click({ position: { x: 90, y: 70 } });
  await expect(note).toBeFocused();
  await note.fill("Keep this note through a failure.");
  await page.route("**/api/trpc/**", async (route) => {
    if (route.request().url().includes("wireframe.submitComments")) {
      await route.abort("connectionfailed");
      return;
    }
    await route.fallback();
  });
  await drawer.getByRole("button", { name: "Send", exact: true }).click();
  await expect(drawer.getByRole("alert")).toBeVisible({ timeout: 20_000 });
  await expect(drawer).toBeVisible();
  // Pressing Send is outside the note: it saved and closed it, and the note survives.
  await expect(drawer.getByTestId("wireframe-note-marker")).toHaveCount(1);
  await drawer.getByTestId("wireframe-note-marker").click();
  await expect(note).toHaveText("Keep this note through a failure.");
  await expect.poll(() => sends.length).toBe(1);

  await page.unroute("**/api/trpc/**");
  await drawer.getByRole("button", { name: "Send", exact: true }).click();
  await expect(drawer).toHaveCount(0, { timeout: 20_000 });
  expect(sends).toHaveLength(2);
  expect(sends[1]).toContain("Keep this note through a failure.");
  // The retry reuses the failed attempt's command id.
  const commandId = (body: string | undefined) => /"commandId":"([^"]+)"/.exec(body ?? "")?.[1];
  expect(commandId(sends[1])).toBeTruthy();
  expect(commandId(sends[1])).toBe(commandId(sends[0]));
});

test("wireframe comments: scaled dots and rail track canvas scrolling and navigation", async ({
  context,
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1100, height: 680 });
  const { origin, task, second } = await seedWireframes(context, page, request, testInfo, true);
  const { drawer, note } = await placeNote(page, origin, task.id, second.ref);
  await note.fill("Keep this anchored to the canvas point.");
  await note.press("Escape");
  await expect(drawer.getByTestId("anchored-comment-popover")).toHaveCount(0);
  const dot = drawer.getByTestId("wireframe-note-marker");
  const face = dot.locator(".wireframe-comment-dot-face");
  await expect(dot).toHaveText("");
  await expect(face).toHaveCSS("width", "8px");
  const viewport = drawer.getByTestId("wireframe-viewport");
  const surface = drawer.locator('[data-wireframe-mode="viewer"]');
  await expect(surface).not.toHaveCSS("transform", "none");
  const placementScroll = await viewport.evaluate((element) => ({
    top: element.scrollTop,
    left: element.scrollLeft,
  }));
  // Browser target reveal can scroll the canvas. Start travel checks with a visible pin.
  await viewport.evaluate((element) => {
    element.scrollTo({ top: 0, left: 0 });
  });
  await expect
    .poll(() =>
      viewport.evaluate((element) => ({
        top: element.scrollTop,
        left: element.scrollLeft,
      })),
    )
    .toEqual({ top: 0, left: 0 });
  const bounds = await dot.boundingBox();
  if (!bounds) throw new Error("Missing dot bounds");
  expect(bounds.width).toBeCloseTo(28, 0);
  expect(bounds.height).toBeCloseTo(28, 0);
  const pin = drawer.locator("[data-comment-rail-pin]");
  await expect(pin).toHaveCount(1);
  await expect
    .poll(async () => {
      const current = await pin.boundingBox();
      return current
        ? Math.abs(current.y + current.height / 2 - bounds.y - bounds.height / 2)
        : Infinity;
    })
    .toBeLessThan(1);
  const pinBounds = await pin.boundingBox();
  if (!pinBounds) throw new Error("Missing rail pin bounds");
  expect(pinBounds.y + pinBounds.height / 2).toBeCloseTo(bounds.y + bounds.height / 2, 0);
  const noteId = await dot.getAttribute("data-note-id");
  expect(noteId).toBeTruthy();
  await viewport.evaluate((element) => {
    element.scrollTo({ top: 35, left: 25 });
  });
  await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBe(35);
  const scrollLeft = await viewport.evaluate((element) => element.scrollLeft);
  await expect
    .poll(async () => {
      const current = await dot.boundingBox();
      return current ? Math.abs(current.y - (bounds.y - 35)) : Infinity;
    })
    .toBeLessThan(1);
  const moved = await dot.boundingBox();
  if (!moved) throw new Error("Missing scrolled dot");
  expect(moved.x).toBeCloseTo(bounds.x - scrollLeft, 0);
  await expect
    .poll(async () => {
      const p = await pin.boundingBox();
      return p ? Math.abs(p.y + p.height / 2 - moved.y - moved.height / 2) : Infinity;
    })
    .toBeLessThan(1);
  const movedPin = await pin.boundingBox();
  if (!movedPin) throw new Error("Missing scrolled pin");
  expect(movedPin.y + movedPin.height / 2).toBeCloseTo(moved.y + moved.height / 2, 0);
  expect(movedPin.x).toBeCloseTo(pinBounds.x, 0);
  // The actual viewport decides whether fit-to-width leaves horizontal overflow.
  const horizontalRoom = await viewport.evaluate(
    (element) => element.scrollWidth - element.clientWidth,
  );
  if (horizontalRoom > 0) expect(scrollLeft).toBe(Math.min(25, horizontalRoom));
  else expect(scrollLeft).toBe(0);
  await testInfo.attach("canvas-scroll", {
    body: JSON.stringify({ placementScroll, horizontalRoom, scrollLeft, verticalDelta: 35 }),
    contentType: "application/json",
  });

  await viewport.evaluate((element) => {
    element.scrollTo({ top: 400, left: element.scrollWidth });
  });
  const above = drawer.locator('[data-comment-rail-stack="above"]');
  await expect(above).toBeVisible();
  await above.click();
  await expect(drawer.getByTestId("anchored-comment-popover")).toHaveAttribute("data-mode", "read");
  await expect(note).not.toBeFocused();
  const revealed = await dot.boundingBox();
  const view = await viewport.boundingBox();
  if (!revealed || !view) throw new Error("Missing revealed canvas point");
  expect(revealed.x).toBeGreaterThanOrEqual(view.x);
  expect(revealed.x + revealed.width).toBeLessThanOrEqual(view.x + view.width);
  await expect(dot).toHaveAttribute("data-note-id", noteId ?? "");
  await dot.click();
  await expect(drawer.getByTestId("anchored-comment-popover")).toHaveCount(0);
  await dot.click();
  await expect(drawer.getByTestId("anchored-comment-popover")).toBeVisible();
  await expect(note).not.toBeFocused();
  await note.click();
  await expect(note).toBeFocused();
  await note.press("Escape");
  await drawer.getByRole("button", { name: "1 comment", exact: true }).click();
  const clear = page.getByRole("button", { name: "Clear all comments", exact: true });
  await expect(clear).toBeVisible();
  await clear.click();
  await expect(dot).toHaveCount(0);
  await expect(drawer.locator("[data-comment-rail]")).toHaveCount(0);
});

test("wireframe comments: uploads survive Escape and stay gated until their reference lands", async ({
  context,
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000);
  const { origin, task, second } = await seedWireframes(context, page, request, testInfo);
  const sends = captureNoteSends(page);
  const { drawer, note } = await placeNote(page, origin, task.id, second.ref);
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/upload", async (route) => {
    await held;
    await route.continue();
  });
  try {
    const [picker] = await Promise.all([
      page.waitForEvent("filechooser"),
      drawer
        .getByTestId("comment-editor")
        .getByRole("button", { name: "Attach files", exact: true })
        .click(),
    ]);
    await picker.setFiles({
      name: "wireframe-feedback.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Keep this file with the canvas note."),
    });
    await expect(drawer.getByTestId("comment-card")).toHaveAttribute("aria-busy", "true");
    await note.press("Escape");
    await expect(drawer.getByTestId("anchored-comment-popover")).toHaveCount(0);
    await expect(drawer.getByTestId("wireframe-note-marker")).toHaveCount(1);
    await expect(drawer.getByRole("button", { name: /^Send/ })).toBeDisabled();
    release();
    await expect(drawer.getByRole("button", { name: "Send", exact: true })).toBeEnabled({
      timeout: 20_000,
    });
    await drawer.getByRole("button", { name: "Open comment 1", exact: true }).click();
    await expect(drawer.getByTestId("comment-card")).toContainText("wireframe-feedback.txt");
    await drawer.getByRole("button", { name: "Send", exact: true }).click();
    await expect(drawer).toHaveCount(0);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toContain("upload://");
    expect(sends[0]).toContain("wireframe-feedback.txt");
  } finally {
    release();
  }
});

test("closing the wireframe discards its draft and deletes a late general-comment upload", async ({
  context,
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000);
  const { origin, projectId, client, task, second } = await seedWireframes(
    context,
    page,
    request,
    testInfo,
  );
  const { drawer, note } = await placeNote(page, origin, task.id, second.ref);
  await note.press("Escape");
  const field = drawer.getByRole("textbox", { name: "General comment", exact: true });
  await field.fill("Discard this text.");
  const uploadCount = async () =>
    (await client.upload.list.query({ projectId, taskId: task.id })).length;
  const before = await uploadCount();
  let release: () => void = () => undefined;
  let start: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/upload", async (route) => {
    start();
    await held;
    await route.continue();
  });
  try {
    const [picker] = await Promise.all([
      page.waitForEvent("filechooser"),
      drawer.getByRole("button", { name: "Attach files", exact: true }).click(),
    ]);
    await picker.setFiles({
      name: "discarded-wireframe-file.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Delete this file after the drawer closes."),
    });
    await started;
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await page.getByRole("link", { name: "Current revision", exact: true }).click();
    await expect(field).toBeVisible();
    await expect(field).not.toContainText("Discard this text.");
    const deleted = page.waitForResponse(
      (response) => response.ok() && response.url().includes("upload.delete"),
    );
    release();
    await deleted;
    await expect(field).not.toContainText("discarded-wireframe-file.txt");
    await expect.poll(uploadCount).toBe(before);
  } finally {
    release();
  }
});
