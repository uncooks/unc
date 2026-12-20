import { expect, test, type Locator, type Page } from "@playwright/test";
import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import type { WireframeElement } from "@/lib/wireframe/model";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";

function parityDocument(title: string, styled: boolean) {
  const elements: WireframeElement[] = [
    { id: "form", type: "container", name: title, parent: null, x: 0, y: 0, w: 760, h: 520 },
    {
      id: "panel",
      type: "container",
      name: "Control states",
      parent: "form",
      x: 24,
      y: 24,
      w: 712,
      h: 472,
      pin: "both",
      right: 24,
      pinY: "both",
      bottom: 24,
    },
    {
      id: "checked-box",
      type: "checkbox",
      parent: "panel",
      x: 24,
      y: 28,
      w: 220,
      h: 24,
      text: "Checked checkbox with clipped label text",
      checked: true,
      disabled: false,
    },
    {
      id: "disabled-box",
      type: "checkbox",
      parent: "panel",
      x: 24,
      y: 64,
      w: 180,
      h: 24,
      text: "Disabled checkbox",
      checked: false,
      disabled: true,
    },
    {
      id: "checked-radio",
      type: "radio",
      parent: "panel",
      x: 24,
      y: 105,
      w: 180,
      h: 24,
      text: "Selected radio",
      checked: true,
      disabled: false,
    },
    {
      id: "disabled-radio",
      type: "radio",
      parent: "panel",
      x: 24,
      y: 141,
      w: 180,
      h: 24,
      text: "Disabled radio",
      checked: false,
      disabled: true,
    },
    {
      id: "enabled-toggle",
      type: "toggle",
      parent: "panel",
      x: 24,
      y: 182,
      w: 190,
      h: 28,
      text: "Enabled toggle",
      checked: true,
      disabled: false,
    },
    {
      id: "disabled-toggle",
      type: "toggle",
      parent: "panel",
      x: 24,
      y: 222,
      w: 190,
      h: 28,
      text: "Disabled toggle",
      checked: false,
      disabled: true,
    },
    {
      id: "horizontal-divider",
      type: "divider",
      parent: "panel",
      x: 24,
      y: 268,
      w: 310,
      h: 24,
      orientation: "horizontal",
      pin: "both",
      right: 378,
    },
    {
      id: "clipped-link",
      type: "link",
      parent: "panel",
      x: 24,
      y: 310,
      w: 150,
      h: 24,
      text: "A deliberately long link label that clips",
      href: "/wireframes",
      disabled: false,
      textAlign: "left",
    },
    {
      id: "disabled-link",
      type: "link",
      parent: "panel",
      x: 24,
      y: 346,
      w: 150,
      h: 24,
      text: "Disabled link",
      href: "#disabled",
      disabled: true,
      textAlign: "center",
    },
    {
      id: "nested",
      type: "container",
      name: "Nested pinned controls",
      parent: "panel",
      x: 388,
      y: 24,
      w: 300,
      h: 424,
      pin: "right",
      right: 24,
      pinY: "both",
      bottom: 24,
    },
    {
      id: "vertical-divider",
      type: "divider",
      parent: "nested",
      x: 24,
      y: 24,
      w: 30,
      h: 376,
      orientation: "vertical",
      pinY: "both",
      bottom: 24,
    },
    {
      id: "neutral-badge",
      type: "badge",
      parent: "nested",
      x: 78,
      y: 36,
      w: 126,
      h: 24,
      text: "Neutral badge",
      variant: "neutral",
    },
    {
      id: "info-badge",
      type: "badge",
      parent: "nested",
      x: 78,
      y: 78,
      w: 126,
      h: 24,
      text: "Information",
      variant: "info",
    },
    {
      id: "success-badge",
      type: "badge",
      parent: "nested",
      x: 78,
      y: 120,
      w: 126,
      h: 24,
      text: "Successful",
      variant: "success",
    },
    {
      id: "warning-badge",
      type: "badge",
      parent: "nested",
      x: 78,
      y: 162,
      w: 126,
      h: 24,
      text: "Warning",
      variant: "warning",
    },
    {
      id: "destructive-badge",
      type: "badge",
      parent: "nested",
      x: 78,
      y: 204,
      w: 126,
      h: 24,
      text: "Destructive",
      variant: "destructive",
    },
    {
      id: "bottom-toggle",
      type: "toggle",
      parent: "nested",
      x: 78,
      y: 372,
      w: 190,
      h: 28,
      text: "Bottom pinned",
      checked: true,
      disabled: false,
      pinY: "bottom",
      bottom: 24,
    },
  ];
  return wireframeDocumentSchema.parse({
    version: 1,
    title,
    rootId: "form",
    elements,
    ...(styled
      ? {
          theme: {
            colors: { ink: "#172554", accent: "#7c3aed", pale: "#ede9fe" },
            typography: {
              fontFamily: "inter",
              fontSize: 14,
              fontWeight: 400,
              lineHeight: 1.4,
              letterSpacing: 0,
            },
            components: {
              root: { backgroundColor: "#f8fafc" },
              container: { backgroundColor: "#eff6ff", borderColor: "#93c5fd" },
              checkbox: { color: "$ink", borderColor: "#7c3aed" },
              "checkbox.checked": { backgroundColor: "$accent", color: "#ffffff" },
              radio: { color: "$ink", borderColor: "#2563eb" },
              "radio.checked": { backgroundColor: "#2563eb", color: "#ffffff" },
              toggle: { color: "$ink", backgroundColor: "#cbd5e1" },
              "toggle.checked": { backgroundColor: "$accent" },
              divider: { backgroundColor: "#7c3aed" },
              link: { color: "#6d28d9", fontWeight: 600 },
              badge: { borderColor: "#c4b5fd" },
              "badge.neutral": { backgroundColor: "$pale", color: "$ink" },
              "badge.info": { backgroundColor: "#dbeafe", color: "#1d4ed8" },
              "badge.success": { backgroundColor: "#dcfce7", color: "#166534" },
              "badge.warning": { backgroundColor: "#ffedd5", color: "#9a3412" },
              "badge.destructive": { backgroundColor: "#fee2e2", color: "#991b1b" },
            },
          },
        }
      : {}),
  });
}

async function screenshotSettled(locator: Locator): Promise<Buffer> {
  await expect(locator).toBeVisible();
  const markerId = await locator.evaluate(async (element) => {
    for (const animation of document.getAnimations()) animation.finish();
    const marker = document.createElement("span");
    marker.id = `parity-marker-${crypto.randomUUID()}`;
    marker.hidden = true;
    element.before(marker);
    element.dataset.paritySurface = marker.id;
    element.dataset.parityOriginalStyle = element.getAttribute("style") ?? "";
    document.body.append(element);
    // Give both routes the same paint origin, inherited typography, and compositor layer.
    Object.assign(element.style, {
      position: "fixed",
      inset: "0 auto auto 0",
      margin: "0",
      zIndex: "100",
      fontSize: "16px",
      lineHeight: "normal",
      userSelect: "auto",
      transform: "translateZ(0)",
      willChange: "transform",
      display: "none",
    });
    element.getBoundingClientRect();
    element.style.display = "";
    element.getBoundingClientRect();
    await document.fonts.load('14px "Inter Wireframe"', "Parity");
    await document.fonts.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          resolve();
        });
      });
    });
    return marker.id;
  });
  const moved = locator.page().locator(`[data-parity-surface="${markerId}"]`);
  try {
    return await moved.screenshot({ animations: "disabled", type: "png" });
  } finally {
    await moved.evaluate((element, id) => {
      const marker = document.getElementById(id);
      const originalStyle = element.dataset.parityOriginalStyle ?? "";
      delete element.dataset.parityOriginalStyle;
      delete element.dataset.paritySurface;
      element.setAttribute("style", originalStyle);
      marker?.replaceWith(element);
    }, markerId);
  }
}

async function differingPixels(
  page: Page,
  first: Buffer,
  second: Buffer,
): Promise<{ count: number; firstSize: string; secondSize: string }> {
  return page.evaluate(
    async ({ firstPng, secondPng }) => {
      const load = (source: string) =>
        new Promise<HTMLImageElement>((resolve, reject) => {
          const image = new Image();
          image.addEventListener(
            "load",
            () => {
              resolve(image);
            },
            { once: true },
          );
          image.addEventListener(
            "error",
            () => {
              reject(new Error("Could not decode PNG"));
            },
            { once: true },
          );
          image.src = `data:image/png;base64,${source}`;
        });
      const [a, b] = await Promise.all([load(firstPng), load(secondPng)]);
      if (a.width !== b.width || a.height !== b.height) {
        return {
          count: Number.MAX_SAFE_INTEGER,
          firstSize: `${String(a.width)}x${String(a.height)}`,
          secondSize: `${String(b.width)}x${String(b.height)}`,
        };
      }
      const canvas = document.createElement("canvas");
      canvas.width = a.width;
      canvas.height = a.height;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) throw new Error("Canvas 2D context unavailable");
      context.drawImage(a, 0, 0);
      const aPixels = context.getImageData(0, 0, a.width, a.height).data;
      context.clearRect(0, 0, a.width, a.height);
      context.drawImage(b, 0, 0);
      const bPixels = context.getImageData(0, 0, b.width, b.height).data;
      let count = 0;
      for (let index = 0; index < aPixels.length; index += 4) {
        if (
          aPixels[index] !== bPixels[index] ||
          aPixels[index + 1] !== bPixels[index + 1] ||
          aPixels[index + 2] !== bPixels[index + 2] ||
          aPixels[index + 3] !== bPixels[index + 3]
        ) {
          count++;
        }
      }
      return {
        count,
        firstSize: `${String(a.width)}x${String(a.height)}`,
        secondSize: `${String(b.width)}x${String(b.height)}`,
      };
    },
    {
      firstPng: first.toString("base64"),
      secondPng: second.toString("base64"),
    },
  );
}

async function expectExactParity(input: {
  page: Page;
  origin: string;
  linkName: string;
  capturePath: string;
}) {
  await input.page.getByRole("link", { name: input.linkName, exact: true }).click();
  const drawer = input.page.getByTestId("wireframe-drawer");
  await drawer.getByRole("button", { name: "Expand drawer", exact: true }).click();
  const viewer = drawer.locator('[data-wireframe-capture-root][data-wireframe-mode="viewer"]');
  const viewerPng = await screenshotSettled(viewer);
  const viewerRepeatPng = await screenshotSettled(viewer);

  const capturePage = await input.page.context().newPage();
  await capturePage.goto(`${input.origin}${input.capturePath}`);
  const capture = capturePage.locator(
    '[data-wireframe-capture-root][data-wireframe-mode="viewer"][data-wireframe-ready="true"]',
  );
  const capturePng = await screenshotSettled(capture);
  const captureRepeatPng = await screenshotSettled(capture);
  const diff = await differingPixels(capturePage, viewerPng, capturePng);
  const viewerRepeatDiff = await differingPixels(capturePage, viewerPng, viewerRepeatPng);
  const captureRepeatDiff = await differingPixels(capturePage, capturePng, captureRepeatPng);
  expect({ viewerRepeatDiff, captureRepeatDiff }, `${input.linkName} repeat pixels differ`).toEqual(
    {
      viewerRepeatDiff: { count: 0, firstSize: "760x520", secondSize: "760x520" },
      captureRepeatDiff: { count: 0, firstSize: "760x520", secondSize: "760x520" },
    },
  );
  expect(diff, `${input.linkName} pixels differ`).toEqual({
    count: 0,
    firstSize: "760x520",
    secondSize: "760x520",
  });
  await capturePage.close();
  await input.page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
}

test("saved viewer and private capture render exact revisions pixel-for-pixel", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(120_000);
  const suffix = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `wireframe-parity-${suffix}@example.com`,
    password: "password12345",
    handle: `wireframe-parity-${suffix}`,
    organizationHandle: `wireframe-parity-${suffix}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const origin = testInfo.project.use.baseURL;
  if (!origin) throw new Error("Missing base URL");
  const cookies = await page.context().cookies();
  const client = createTrpcClient(
    origin,
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `wireframe-parity-${suffix}`,
  });
  if (!project) throw new Error("Missing project");
  const role = await client.role.create.mutate({
    projectId: project.id,
    name: "parity-renderer",
    description: "Seeds styled wireframe revisions",
    systemPrompt: "Create the styled parity fixture",
    agent: { type: "claude", model: "claude" },
  });
  if (!role) throw new Error("Missing role");
  const task = await client.task.create.mutate({
    projectId: project.id,
    slug: `wireframe-parity-${suffix}`,
    title: "Compare saved and captured wireframes",
    content: "Parity fixtures pending",
    deliverable: "answer",
    requirePlanApproval: false,
  });
  const { agentId } = await client.e2e.injectAgent.mutate({
    projectId: project.id,
    taskId: task.id,
    roleId: role.id,
    wireName: "coordinator",
    state: "idle",
  });

  const neutralV1 = await client.wireframe.create.mutate({
    projectId: project.id,
    sourceTaskId: task.id,
    document: parityDocument("Neutral controls, original", false),
    commandId: crypto.randomUUID(),
    rationale: "Neutral parity fixture",
  });
  const neutralV2Document = parityDocument("Neutral controls, current", false);
  const oldLabel = neutralV2Document.elements.find((element) => element.id === "checked-box");
  if (oldLabel?.type === "checkbox") oldLabel.text = "Current revision label";
  const neutralV2 = await client.wireframe.revise.mutate({
    projectId: project.id,
    baseRef: neutralV1.ref,
    document: neutralV2Document,
    commandId: crypto.randomUUID(),
    rationale: "Advance the neutral head",
  });
  const styled = await client.e2e.seedStyledWireframe.mutate({
    projectId: project.id,
    taskId: task.id,
    agentId,
    document: parityDocument("Styled controls", true),
  });
  await client.task.update.mutate({
    projectId: project.id,
    taskId: task.id,
    content: [
      `[Neutral old](${neutralV1.ref})`,
      `[Neutral current](${neutralV2.ref})`,
      `[Styled](${styled.ref})`,
    ].join("\n\n"),
  });
  await client.e2e.setTaskStatePreset.mutate({
    projectId: project.id,
    taskId: task.id,
    preset: "executing",
  });

  const captures = await Promise.all(
    [neutralV1.ref, neutralV2.ref, styled.ref].map((ref) =>
      client.e2e.registerWireframeCapture.mutate({ projectId: project.id, ref }),
    ),
  );
  const oldCapture = captures[0];
  const currentCapture = captures[1];
  const styledCapture = captures[2];
  if (!oldCapture || !currentCapture || !styledCapture) {
    throw new Error("Missing private capture fixture");
  }
  await page.goto(`${origin}${oldCapture.path}`);
  const captureRoot = page.locator('[data-wireframe-capture-root][data-wireframe-ready="true"]');
  await expect(captureRoot).toHaveCount(1);
  await gotoResolved(page, `${origin}/api/go/task/${task.id}`);
  await page.getByRole("button", { name: "Expand description" }).click();
  await expectExactParity({
    page,
    origin,
    linkName: "Neutral old",
    capturePath: oldCapture.path,
  });
  await expectExactParity({
    page,
    origin,
    linkName: "Neutral current",
    capturePath: currentCapture.path,
  });
  await expectExactParity({
    page,
    origin,
    linkName: "Styled",
    capturePath: styledCapture.path,
  });
});
