import { expect, test, type APIRequestContext, type Page, type TestInfo } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { createWireframeDocument } from "@/lib/wireframe/model";
import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";

async function seedComposer(
  page: Page,
  request: APIRequestContext,
  testInfo: TestInfo,
): Promise<{
  client: ReturnType<typeof createTrpcClient>;
  origin: string;
  projectId: string;
  taskId: string;
  recoverable: { ref: string; document: ReturnType<typeof wireframeDocumentSchema.parse> };
}> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `wireframe-${suffix}@example.com`,
    password: "password12345",
    handle: `wireframe-${suffix}`,
    organizationHandle: `wireframe-${suffix}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const origin = testInfo.project.use.baseURL;
  if (!origin) throw new Error("Missing base URL");
  const cookies = await page.context().cookies();
  const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `wireframe-${suffix}`,
  });
  if (!project) throw new Error("Missing project");
  const task = await client.task.create.mutate({
    projectId: project.id,
    slug: `wireframe-${suffix}`,
    title: "Wireframe editor",
    content: "Wireframe editor",
    deliverable: "answer",
    requirePlanApproval: false,
  });
  await client.e2e.setTaskStatePreset.mutate({
    projectId: project.id,
    taskId: task.id,
    preset: "executing",
  });
  const recoverable = createWireframeDocument();
  recoverable.title = "Unattached layout";
  const recoverableRoot = recoverable.elements.find((element) => element.id === recoverable.rootId);
  if (!recoverableRoot) throw new Error("Missing recoverable layout root");
  recoverableRoot.name = recoverable.title;
  const document = wireframeDocumentSchema.parse(recoverable);
  const created = await client.wireframe.create.mutate({
    projectId: project.id,
    document,
    commandId: crypto.randomUUID(),
    rationale: "Recoverable layout",
  });
  return {
    client,
    origin,
    projectId: project.id,
    taskId: task.id,
    recoverable: { ref: created.ref, document },
  };
}

test("task composer opens a local wireframe editor and retains its draft", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000);
  const { origin, taskId } = await seedComposer(page, request, testInfo);
  await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
  let uploads = 0;
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === "/api/upload") uploads++;
  });
  await page.getByRole("button", { name: "Add attachment", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "File", exact: true })).toBeVisible();
  const rootMenu = page.locator('[data-slot="dropdown-menu-content"][data-open]');
  await expect(rootMenu).toHaveAttribute("data-cover-twin", "");
  const subTrigger = page.getByRole("menuitem", { name: "Unattached wireframes", exact: true });
  await subTrigger.hover();
  const subMenu = page.locator('[data-slot="dropdown-menu-sub-content"][data-open]');
  await expect(subMenu).toHaveAttribute("data-side", /^(left|right)$/);
  await expect(subMenu.getByRole("menuitem", { name: /^Reopen/ })).toBeVisible();
  expect(await subMenu.evaluate((el) => el.hasAttribute("data-cover-twin"))).toBe(false);
  const skin = (el: Element) => {
    const style = getComputedStyle(el);
    return ["--cover-rest", "--cover-surface", "--menu-ink", "--menu-hl"].map((name) =>
      style.getPropertyValue(name).trim(),
    );
  };
  await expect
    .poll(async () => await subMenu.evaluate(skin))
    .toEqual(await rootMenu.evaluate(skin));
  await page.keyboard.press("Escape");
  await expect(subMenu).toHaveCount(0);
  await expect(rootMenu).toBeVisible();
  await page.getByRole("menuitem", { name: "New wireframe", exact: true }).click();
  const dialog = page.getByTestId("wireframe-editor");
  await expect(dialog).toBeVisible();
  const help = page.locator('[data-slot="tooltip-content"]', {
    hasText: "Drag components onto the canvas.",
  });
  await dialog.getByRole("button", { name: "Editor help", exact: true }).hover();
  await expect(help).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(help).toHaveCount(0);
  await expect(dialog.getByTestId("wireframe-unsaved")).toHaveCount(0);
  await dialog.getByLabel("Height", { exact: true }).fill("530");
  await page.locator(":focus").blur();
  await dialog.getByLabel("Name", { exact: true }).fill("Account settings");
  await dialog.getByLabel("Width", { exact: true }).click();
  // The header is titled by the root frame and has no ref before a first save.
  await expect(dialog.locator('[data-slot="dialog-title"]')).toHaveText("Account settings");
  await expect(dialog.getByTestId("wireframe-unsaved")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Copy ref", exact: true })).toHaveCount(0);
  const paletteButton = dialog.getByRole("button", { name: "Button", exact: true });
  await paletteButton.click();
  await expect(dialog.locator("[data-wireframe-id]")).toHaveCount(1);
  const paletteBox = await paletteButton.boundingBox();
  const canvasBox = await dialog.locator('[data-wireframe-id="form"]').boundingBox();
  if (!paletteBox || !canvasBox) throw new Error("Missing palette geometry");
  const start = { x: paletteBox.x + paletteBox.width / 2, y: paletteBox.y + paletteBox.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(canvasBox.x + 150, canvasBox.y + 100, { steps: 8 });
  await expect(dialog.locator("[data-wireframe-id]")).toHaveCount(2);
  await page.mouse.move(start.x, start.y, { steps: 8 });
  await page.mouse.up();
  await expect(dialog.locator("[data-wireframe-id]")).toHaveCount(1);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(canvasBox.x + 150, canvasBox.y + 100, { steps: 8 });
  await page.mouse.up();
  await expect(dialog.locator("[data-wireframe-id]")).toHaveCount(2);
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(dialog.locator("[data-wireframe-id]")).toHaveCount(1);
  await dialog.getByRole("button", { name: "Redo", exact: true }).click();
  await expect(dialog.locator("[data-wireframe-id]")).toHaveCount(2);
  await dialog.getByLabel("Label", { exact: true }).fill("Save");
  await dialog.getByLabel("Width", { exact: true }).click();
  const button = dialog
    .locator("[data-wireframe-id]")
    .filter({ has: page.locator('button:text-is("Save")') })
    .last();
  const root = dialog.locator('[data-wireframe-id="form"]');
  await button.dblclick();
  const inline = dialog.getByRole("textbox", { name: "Edit element text" });
  await expect(inline).toBeFocused();
  await inline.fill("Discard this");
  await inline.press("Escape");
  await expect(inline).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(button).toBeVisible();
  await button.dblclick();
  await inline.fill("Save changes");
  await inline.press("Enter");
  await expect(
    dialog.locator("[data-wireframe-id] button").filter({ hasText: "Save changes" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(button).toBeVisible();
  await button.dblclick();
  await inline.fill("Save draft");
  await page.locator(":focus").blur();
  await expect(inline).toHaveCount(0);
  await expect(
    dialog.locator("[data-wireframe-id] button").filter({ hasText: "Save draft" }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(button).toBeVisible();
  const rootBox = await root.boundingBox(),
    box = await button.boundingBox();
  if (!rootBox || !box) throw new Error("Missing canvas geometry");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(rootBox.x + rootBox.width - 24 - box.width / 2, box.y + box.height / 2, {
    steps: 8,
  });
  await page.mouse.up();
  await expect(button).toHaveCSS("left", "516px");
  await dialog.getByRole("tab", { name: "Layers", exact: true }).click();
  await dialog.getByRole("button", { name: "Account settings", exact: true }).click();
  await dialog.getByLabel("Width", { exact: true }).fill("480");
  await dialog.getByLabel("Height", { exact: true }).click();
  await expect(button).toHaveCSS("left", "356px");
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(root).toHaveCSS("width", "640px");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toContainText("Discard unsaved changes?");
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Account settings", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Save", exact: true }).first()).toBeVisible();
  expect(uploads).toBe(0);
  await dialog.getByRole("tab", { name: "Components", exact: true }).click();
  const headingPalette = dialog.getByRole("button", { name: "Heading", exact: true });
  const headingBox = await headingPalette.boundingBox();
  const canvasRect = await root.boundingBox();
  if (!headingBox || !canvasRect) throw new Error("Missing heading drop geometry");
  await page.mouse.move(headingBox.x + headingBox.width / 2, headingBox.y + headingBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(canvasRect.x + 220, canvasRect.y + 180, { steps: 8 });
  await page.mouse.up();
  await dialog
    .getByLabel("Content", { exact: true })
    .fill("A long heading that should wrap across several lines");
  await dialog.getByLabel("Width", { exact: true }).fill("120");
  await page.locator(":focus").blur();
  await dialog.getByRole("combobox", { name: "Level", exact: true }).selectOption("h2");
  const heading = dialog.locator("[data-wireframe-id] h2");
  await expect(heading).toBeVisible();
  const headingHeight = await heading.evaluate((el) => el.getBoundingClientRect().height);
  const containerHeight = await heading.evaluate(
    (el) => el.parentElement?.parentElement?.getBoundingClientRect().height ?? 0,
  );
  expect(headingHeight).toBeGreaterThan(26);
  expect(containerHeight).toBeGreaterThanOrEqual(headingHeight);
  expect(containerHeight - headingHeight).toBeLessThan(1);
  await dialog.getByRole("button", { name: "Save and attach", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[contenteditable="true"]')).toContainText(
    /unc:\/\/.*\/wireframe\/\d+-1/,
  );
});

test("a stale save reports in the header, and Load latest revision recovers", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(90_000);
  const { client, origin, projectId, taskId, recoverable } = await seedComposer(
    page,
    request,
    testInfo,
  );
  await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
  await page.getByRole("button", { name: "Add attachment", exact: true }).click();
  await page.getByRole("menuitem", { name: "Unattached wireframes", exact: true }).hover();
  await page.getByRole("menuitem", { name: /^Reopen/ }).click();
  const dialog = page.getByTestId("wireframe-editor");
  const title = dialog.locator('[data-slot="dialog-title"]');
  await expect(title).toHaveText("Unattached layout");
  await expect(dialog.getByText(recoverable.ref, { exact: true })).toBeVisible();

  // Someone else revises it while this editor still holds revision 1. A
  // document's title is its root frame's name.
  const revised = structuredClone(recoverable.document);
  revised.title = "Revised elsewhere";
  for (const element of revised.elements)
    if (element.id === revised.rootId) element.name = revised.title;
  const elsewhere = await client.wireframe.revise.mutate({
    projectId,
    baseRef: recoverable.ref,
    document: wireframeDocumentSchema.parse(revised),
    commandId: crypto.randomUUID(),
    rationale: "Revised elsewhere",
  });

  await dialog.getByLabel("Name", { exact: true }).fill("Edited here");
  await dialog.getByLabel("Width", { exact: true }).click();
  await expect(title).toHaveText("Edited here");
  await expect(dialog.getByTestId("wireframe-unsaved")).toBeVisible();
  await dialog.getByRole("button", { name: "Save and attach", exact: true }).click();

  // The failed save takes the ref's place, and the draft stays.
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("no longer current");
  await expect(dialog.getByText(recoverable.ref, { exact: true })).toHaveCount(0);
  await expect(dialog.getByTestId("wireframe-unsaved")).toBeVisible();

  await dialog.getByRole("button", { name: "Load latest revision", exact: true }).click();
  await expect(alert).toHaveCount(0);
  await expect(title).toHaveText("Revised elsewhere");
  await expect(dialog.getByText(elsewhere.ref, { exact: true })).toBeVisible();
  await expect(dialog.getByTestId("wireframe-unsaved")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Load latest revision" })).toHaveCount(0);

  // Clean, the X closes without asking.
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});
