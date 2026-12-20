import { expect, test } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";

import type { Page } from "@playwright/test";
test.use({ viewport: { width: 1600, height: 1000 } });
async function setup(
  page: Page,
  request: Parameters<typeof seedAuthUserAndOrg>[0],
  testInfo: { project: { use: { baseURL?: string } } },
  empty = true,
) {
  test.setTimeout(90_000);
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
  await gotoResolved(page, `${origin}/api/go/task/${task.id}`);
  await page.getByRole("button", { name: "Add attachment", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "File", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "New wireframe", exact: true }).click();
  const dialog = page.getByTestId("wireframe-editor");
  await expect(dialog).toBeVisible();
  if (empty) {
    await dialog.getByLabel("Height", { exact: true }).fill("530");
    await page.locator(":focus").blur();
    await dialog.getByLabel("Name", { exact: true }).fill("Untitled wireframe");
    await page.locator(":focus").blur();
  }
  return dialog;
}
async function addButton(page: Page, dialog: ReturnType<Page["getByRole"]>, x: number, y: number) {
  const palette = await dialog.getByRole("button", { name: "Button", exact: true }).boundingBox();
  const root = await dialog.locator('[data-wireframe-id="form"]').boundingBox();
  if (!palette || !root) throw new Error("Missing bounds");
  await page.mouse.move(palette.x + palette.width / 2, palette.y + palette.height / 2);
  await page.mouse.down();
  await page.mouse.move(root.x + x, root.y + y, { steps: 12 });
  await page.mouse.up();
  return dialog
    .locator("[data-wireframe-id]")
    .filter({ has: page.locator('button:text-is("Button")') })
    .last();
}

test("vertical resizing preserves right pinning", async ({ page, request }, info) => {
  const d = await setup(page, request, info);
  const b = await addButton(page, d, 565, 120);
  await expect(b).toHaveCSS("left", "516px");
  await expect(b).toHaveCSS("width", "100px");
  const handle = await b.locator("[data-resize]").boundingBox();
  if (!handle) throw new Error("Missing resize handle");
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2 + 20, {
    steps: 12,
  });
  await page.mouse.up();
  await expect(b).toHaveCSS("width", "100px");
  await expect(b).toHaveCSS("height", "48px");
  await d.getByRole("tab", { name: "Layers", exact: true }).click();
  await d.getByRole("button", { name: "Untitled wireframe", exact: true }).click();
  await d.getByLabel("Width", { exact: true }).fill("740");
  await page.locator(":focus").blur();
  await expect(b).toHaveCSS("width", "100px");
  await expect(b).toHaveCSS("left", "616px");
  await d
    .locator("button[aria-pressed]")
    .filter({ hasText: /^Button$/ })
    .click();
});
for (const key of ["Delete", "ArrowRight", "ControlOrMeta+z"]) {
  test(`${key} during a drag is not overwritten on release`, async ({ page, request }, info) => {
    const d = await setup(page, request, info);
    const b = await addButton(page, d, 180, 120);
    await b.click({ trial: true });
    const box = await b.boundingBox();
    if (!box) throw new Error("Missing button");
    const left = await b.evaluate((el) => parseFloat((el as HTMLElement).style.left));
    await page.mouse.move(box.x + 50, box.y + 14);
    await page.mouse.down();
    await page.mouse.move(box.x + 100, box.y + 64, { steps: 12 });
    await page.keyboard.press(key);
    if (key === "ArrowRight") await expect(b).toHaveCSS("left", `${left + 1}px`);
    else await expect(b).toHaveCount(0);
    await page.mouse.move(box.x + 120, box.y + 80, { steps: 4 });
    await page.mouse.up();
    if (key === "ArrowRight") await expect(b).toHaveCSS("left", `${left + 1}px`);
    else await expect(b).toHaveCount(0);
  });
}
test("scrolling keeps a dragged element at the pointer", async ({ page, request }, info) => {
  const d = await setup(page, request, info);
  const b = await addButton(page, d, 180, 300);
  await d.getByRole("tab", { name: "Layers", exact: true }).click();
  await d.getByRole("button", { name: "Untitled wireframe", exact: true }).click();
  await d.getByLabel("Height", { exact: true }).fill("1200");
  await page.locator(":focus").blur();
  await expect(d.locator('[data-wireframe-id="form"]')).toHaveCSS("height", "1200px");
  await d
    .locator("button[aria-pressed]")
    .filter({ hasText: /^Button$/ })
    .click();
  await b.click({ trial: true });
  const box = await b.boundingBox();
  if (!box) throw new Error("Missing button");
  const pointer = { x: box.x + 50 + 30, y: box.y + 14 + 30 };
  await page.mouse.move(box.x + 50, box.y + 14);
  await page.mouse.down();
  await page.mouse.move(pointer.x, pointer.y, { steps: 12 });
  const before = await b.boundingBox();
  await page.mouse.wheel(0, 140);
  await expect
    .poll(() =>
      d
        .getByRole("group", { name: "Wireframe canvas", exact: true })
        .evaluate((el) => el.parentElement?.scrollTop ?? 0),
    )
    .toBeGreaterThan(100);
  if (!before) throw new Error("Missing drag preview");
  await expect
    .poll(async () => Math.abs(((await b.boundingBox())?.y ?? Infinity) - before.y))
    .toBeLessThan(2);
  await page.mouse.move(pointer.x + 1, pointer.y, { steps: 2 });
  const after = await b.boundingBox();
  if (!after) throw new Error("Missing button");
  expect(Math.abs(before.y - after.y)).toBeLessThan(2);
  await page.mouse.up();
  await expect
    .poll(async () => Math.abs(((await b.boundingBox())?.y ?? Infinity) - before.y))
    .toBeLessThan(2);
});

test("component groups expose the six static controls and Layers stays separate", async ({
  page,
  request,
}, info) => {
  const dialog = await setup(page, request, info);
  for (const group of ["Layout", "Text", "Forms", "Content"]) {
    await expect(dialog.getByRole("heading", { name: group, exact: true })).toBeVisible();
  }
  for (const component of ["Checkbox", "Radio", "Toggle", "Divider", "Link", "Badge"]) {
    await expect(dialog.getByRole("button", { name: component, exact: true })).toBeVisible();
  }
  await expect(dialog.getByRole("button", { name: "Textarea", exact: true })).toHaveCount(0);
  await expect(dialog.getByText("100%", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: /zoom|fit/i })).toHaveCount(0);

  const checkboxPalette = dialog.getByRole("button", { name: "Checkbox", exact: true });
  await checkboxPalette.scrollIntoViewIfNeeded();
  const palette = await checkboxPalette.boundingBox();
  const root = await dialog.locator('[data-wireframe-id="form"]').boundingBox();
  if (!palette || !root) throw new Error("Missing checkbox palette or canvas");
  await page.mouse.move(palette.x + palette.width / 2, palette.y + palette.height / 2);
  await page.mouse.down();
  await page.mouse.move(root.x + 180, root.y + 120, { steps: 12 });
  await page.mouse.up();
  const checkbox = dialog.getByRole("checkbox", { name: "Checkbox", exact: true }).first();
  await expect(checkbox).toHaveAttribute("aria-checked", "false");
  await dialog.getByText("Checked", { exact: true }).getByRole("checkbox").check();
  await expect(checkbox).toHaveAttribute("aria-checked", "true");

  await dialog.getByRole("tab", { name: "Layers", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "Untitled wireframe", exact: true }),
  ).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Checkbox", exact: true })).toBeVisible();
});

test("image and table can be added and edited", async ({ page, request }, info) => {
  const dialog = await setup(page, request, info);
  for (const [name, x, y] of [
    ["Image", 180, 140],
    ["Table", 380, 360],
  ] as const) {
    const palette = dialog.getByRole("button", { name, exact: true });
    await palette.scrollIntoViewIfNeeded();
    await palette.click({ trial: true });
    const box = await palette.boundingBox();
    const root = await dialog.locator('[data-wireframe-id="form"]').boundingBox();
    if (!box || !root) throw new Error("Missing palette or canvas");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(root.x + x, root.y + y, { steps: 12 });
    await page.mouse.up();
    if (name === "Image") {
      await dialog.getByLabel("Description", { exact: true }).fill("Cover photo");
      await expect(dialog.getByRole("img", { name: "Cover photo" })).toBeVisible();
    }
  }
  const table = dialog.getByRole("table", { name: "Table", exact: true });
  await expect(table).toBeVisible();
  const inline = dialog.getByRole("textbox", { name: "Edit element text" });
  await table.getByRole("columnheader", { name: "Name", exact: true }).dblclick();
  await expect(inline).toBeFocused();
  await inline.fill("Member");
  await inline.press("Enter");
  await expect(table.getByRole("columnheader", { name: "Member", exact: true })).toBeVisible();
  await table.getByRole("cell", { name: "Alex Morgan", exact: true }).dblclick();
  await inline.fill("Discard");
  await inline.press("Escape");
  await expect(table.getByRole("cell", { name: "Alex Morgan", exact: true })).toBeVisible();
  await table.getByRole("cell", { name: "Alex Morgan", exact: true }).dblclick();
  await inline.fill("Inline edit");
  await inline.press("Enter");
  await expect(table.getByRole("cell", { name: "Inline edit", exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(table.getByRole("cell", { name: "Alex Morgan", exact: true })).toBeVisible();

  await dialog.getByRole("textbox", { name: "Column 1", exact: true }).fill("Person");
  await dialog.getByRole("textbox", { name: "Row 1, column 1", exact: true }).fill("Taylor");
  await expect(table.getByRole("columnheader", { name: "Person" })).toBeVisible();
  await expect(table.getByRole("cell", { name: "Taylor" })).toBeVisible();
  await dialog.getByRole("button", { name: "Add column", exact: true }).click();
  await expect(table.getByRole("columnheader")).toHaveCount(3);
  await dialog.getByRole("button", { name: "Add row", exact: true }).click();
  await expect(table.getByRole("row")).toHaveCount(4);
  await dialog.getByRole("button", { name: "Delete column 2", exact: true }).click();
  await expect(table.getByRole("columnheader")).toHaveCount(2);
  await dialog.getByRole("checkbox", { name: "Header row", exact: true }).uncheck();
  await expect(table.getByRole("columnheader")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(table.getByRole("columnheader")).toHaveCount(2);
  await dialog.getByRole("button", { name: "Delete row 3", exact: true }).click();
  await expect(table.getByRole("row")).toHaveCount(3);
  await expect(
    dialog.locator("legend").getByRole("button", { name: "Delete row 1", exact: true }),
  ).toBeVisible();
  await dialog.screenshot({ path: "/tmp/wireframe-table-editor.png" });
});
