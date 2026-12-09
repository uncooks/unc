import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import { createWireframeDocument } from "@/lib/wireframe/model";
import { openPlanRegionComment, savePlanRegionComment } from "./helpers/plan-region-comment";
import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gotoResolved } from "./helpers/nav";
import { captureBackgroundErrors } from "./helpers/background-errors";

import { gateCommandProcedure } from "./helpers/command-outbox";
import {
  expectNoCommandNotices,
  expectTranscriptTail,
  localCommandRow,
} from "./helpers/command-destinations";

const UI_TIMEOUT = 20_000;

/** A long single-line paragraph, so one horizontal drag selects a real region. */
const SELECTABLE = "Stream rows in batches so that large exports never buffer fully in memory.";

const PLAN_BODY = `# Plan\n\n## Approach\n\n${SELECTABLE}\n\n${SELECTABLE}\n\nA second paragraph nobody comments on.`;

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

/** The live ranges `PlanReview` painted into the document-global highlight registry. */
async function highlightRanges(
  page: import("@playwright/test").Page,
): Promise<{ text: string; collapsed: boolean }[]> {
  return page.evaluate(() => {
    const out: { text: string; collapsed: boolean }[] = [];
    if (typeof CSS === "undefined" || !("highlights" in CSS)) return out;
    for (const [, highlight] of CSS.highlights) {
      for (const range of highlight) {
        const r = range as Range;
        out.push({ text: r.toString(), collapsed: r.collapsed });
      }
    }
    return out;
  });
}

/** Selecting only offers the chip; pressing it opens the anchored editor. */
async function pressSelectionChip(
  scope: import("@playwright/test").Page | import("@playwright/test").Locator,
) {
  await scope.getByTestId("plan-selection-comment").click({ timeout: UI_TIMEOUT });
}

/** Select live prose, press the Comment chip and type into the anchored editor. */
async function startComment(page: import("@playwright/test").Page, body: string): Promise<void> {
  const input = await openPlanRegionComment(page, "Stream rows in batches");
  await input.fill(body);
}

async function commentOnFirstParagraph(page: import("@playwright/test").Page, body: string) {
  await startComment(page, body);
  await savePlanRegionComment(page);
}

/** Viewport point inside the first painted comment highlight. */
async function firstHighlightPoint(
  page: import("@playwright/test").Page,
): Promise<[number, number]> {
  return page.evaluate(() => {
    for (const [name, value] of CSS.highlights) {
      if (name.endsWith("-hover") || name.endsWith("-active")) continue;
      for (const range of value) {
        const r = (range as Range).getClientRects()[0];
        if (r) return [r.left + 4, r.top + r.height / 2] as [number, number];
      }
    }
    throw new Error("missing highlight");
  });
}

test.describe("Plan region comments — select to comment", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let taskId = "";
  let planId = "";
  let drawerTaskId = "";
  let mentionToken = "";
  let documentRef = "";
  let mentionTaskRef = "";
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;

  test.beforeEach(({ page }) => {
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    await backgroundErrors.expectNone();
    backgroundErrors.dispose();
  });

  test.beforeAll(async ({ request }, testInfo) => {
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-planrc-${unique}@example.com`,
      password: "password12345",
      handle: `pwplanrc-${unique}`,
      organizationHandle: `planrc-e2e-org-${unique}`,
    });
  });

  test("setup: a task with a plan pending approval", async ({ page }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);

    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;

    const projectResult = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `plan-regions-${unique}`,
    });
    if (!projectResult) throw new Error("Failed to create project");
    const projectId = projectResult.id;
    mentionToken = `Zephyr${unique.slice(-6)}`;

    const coordinatorResult = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinatorResult) throw new Error("Failed to create coordinator role");

    const workflowResult = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: coordinatorResult.id,
      roleIds: [],
    });
    if (!workflowResult) throw new Error("Failed to create workflow");

    const taskResult = await client.task.create.mutate({
      projectId,
      workflowId: workflowResult.id,
      slug: `task-planrc-${unique.slice(0, 12)}`,
      title: `${mentionToken} task for plan region comments`,
      content: "Test task content",
      requirePlanApproval: true,
      deliverable: "answer",
    });
    taskId = taskResult.id;
    mentionTaskRef = `unc://${projectResult.slug}/task/${String(taskResult.number)}`;
    await client.document.createKind.mutate({
      projectId,
      name: "plan-review",
      description: "Review resources",
    });
    const doc = await client.document.create.mutate({
      projectId,
      placement: "library",
      title: `${mentionToken} handbook`,
      kind: "plan-review",
      body: "Handbook body.",
      rationale: "Mention target",
    });
    documentRef = `unc://${projectResult.slug}/document/${String(doc.seq)}`;
    const wireframe = createWireframeDocument();
    wireframe.title = `${mentionToken} screen`;
    const root = wireframe.elements[0];
    if (!root) throw new Error("Wireframe root missing");
    root.name = wireframe.title;
    await client.wireframe.create.mutate({
      projectId,
      document: wireframeDocumentSchema.parse(wireframe),
      commandId: crypto.randomUUID(),
      rationale: "Mention target",
    });

    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId,
      preset: "plan_authoring",
    });

    await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId,
      content: "# Plan\n\nAn earlier approach.",
      approvalStatus: "rejected",
    });
    const pending = await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId,
      content: PLAN_BODY,
      approvalStatus: "pending",
    });
    planId = pending.planId;
    const drawerTask = await client.task.create.mutate({
      projectId,
      workflowId: workflowResult.id,
      slug: `drawer-planrc-${unique.slice(0, 12)}`,
      title: "Drawer rejection",
      content: "Review this plan",
      requirePlanApproval: true,
      deliverable: "answer",
    });
    drawerTaskId = drawerTask.id;
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: drawerTaskId,
      preset: "plan_authoring",
    });
    await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId: drawerTaskId,
      content: PLAN_BODY,
    });
  });

  test("the Comment chip opens editing; Escape saves; highlight hover and click toggle without changing prose", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    const prose = page.getByTestId("plan-comment-content").locator(".md-prose");
    const before = await prose.innerHTML();
    await commentOnFirstParagraph(page, "Batch size, please.");
    await expect(page.getByTestId("region-comment-list")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Comment", exact: true })).toBeVisible();
    const ranges = await highlightRanges(page);
    expect(ranges).toHaveLength(1);
    expect(ranges[0]?.collapsed).toBe(false);
    expect(SELECTABLE).toContain(ranges[0]?.text.trim());
    expect(await prose.innerHTML()).toBe(before);
    const point = await page.evaluate(() => {
      for (const [name, value] of CSS.highlights) {
        if (name.endsWith("-hover") || name.endsWith("-active")) continue;
        for (const range of value) {
          const r = (range as Range).getClientRects()[0];
          if (r) return { x: r.left + 4, y: r.top + r.height / 2 };
        }
      }
      throw new Error("missing highlight");
    });
    await page.mouse.move(point.x, point.y);
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...CSS.highlights]
            .filter(([key]) => key.endsWith("-hover"))
            .some(([, h]) => h.size === 1),
        ),
      )
      .toBe(true);
    await page.mouse.click(point.x, point.y);
    const popup = page.getByTestId("anchored-comment-popover");
    await expect(popup).toHaveAttribute("data-mode", "read");
    await expect(page.getByRole("textbox", { name: "What should change?" })).not.toBeFocused();
    await page.mouse.click(point.x, point.y);
    await expect(popup).toHaveCount(0);
  });

  test("the formatting toolbar in a comment card is whole and usable", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await startComment(page, "Batch size, please.");
    const input = page.getByRole("textbox", { name: "What should change?" });
    await input.press("End");
    for (let index = 0; index < 7; index++) await input.press("Shift+ArrowLeft");
    // The card and its editor scroll; a fixed toolbar is clipped by neither.
    const toolbar = page
      .getByTestId("anchored-comment-popover")
      .locator('.milkdown-selection-toolbar[data-show="true"]');
    await expect(toolbar).toHaveCSS("position", "fixed");
    await expect
      .poll(() =>
        toolbar.evaluate((element) =>
          [...element.querySelectorAll<HTMLElement>("button")].map((button) => {
            const box = button.getBoundingClientRect();
            const hit = document.elementFromPoint(
              box.left + box.width / 2,
              box.top + box.height / 2,
            );
            return !!hit && button.contains(hit);
          }),
        ),
      )
      .toEqual([true, true]);
    await toolbar.getByRole("button", { name: "Add link" }).click();
    await expect(toolbar.getByPlaceholder("Paste link...")).toBeVisible();
  });

  test("identical quotes keep the exact selected Range", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    const paragraphs = page.locator(".md-prose p", { hasText: SELECTABLE });
    await expect(paragraphs).toHaveCount(2);
    for (const index of [1, 0]) {
      await paragraphs.nth(index).evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });
      await pressSelectionChip(page);
      const input = page.getByRole("textbox", { name: "What should change?" });
      await expect(input).toBeFocused({ timeout: UI_TIMEOUT });
      await input.fill(`Comment on occurrence ${String(index + 1)}`);
      await input.press("Escape");
    }
    const distinct = await page.evaluate(() => {
      const parents = new Set<Node>();
      for (const [name, highlight] of CSS.highlights) {
        if (name.endsWith("-hover") || name.endsWith("-active")) continue;
        for (const range of highlight) parents.add((range as Range).startContainer);
      }
      return parents.size;
    });
    expect(distinct).toBe(2);
    await expect(page.locator("[data-comment-rail-pin]")).toHaveCount(2);
  });

  test("navigator-only comments keep independent editors after Discuss and reopen", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    const paragraphs = page.locator(".md-prose p", { hasText: SELECTABLE });
    for (const [index, body] of [
      "First independent comment",
      "Second independent comment",
    ].entries()) {
      await paragraphs.nth(index).evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });
      await pressSelectionChip(page);
      const input = page.getByRole("textbox", { name: "What should change?" });
      await expect(input).toBeFocused({ timeout: UI_TIMEOUT });
      await input.fill(body);
      await input.press("Escape");
    }
    await page.getByRole("button", { name: "Discuss", exact: true }).click();
    await expect(page.getByTestId("plan-comment-content")).toHaveCount(0);
    await page.getByTestId("plan-review-open-primary").click();
    await expect(page.getByTestId("plan-comment-content")).toBeVisible();
    // Reopening retains the lifted draft, but has no live Ranges to attach it to.
    await expect(page.locator("[data-comment-rail-pin]")).toHaveCount(0);
    const reveal = async (label: string) => {
      await page.getByRole("button", { name: "2 comments", exact: true }).click();
      await page.locator("[data-comment-id]", { hasText: label }).click();
    };
    await reveal("First independent comment");
    const editor = page
      .getByRole("dialog", { name: "Comment", exact: true })
      .getByRole("textbox", { name: "What should change?" });
    await expect(editor).toContainText("First independent comment");
    // Switch identities while A's editor is still mounted.
    await reveal("Second independent comment");
    await expect(editor).toContainText("Second independent comment");
    await expect(editor).not.toContainText("First independent comment");
    await editor.click();
    await editor.press("ControlOrMeta+End");
    await editor.pressSequentially(" edited", { delay: 25 });
    // Let debounced Markdown propagate to the lifted draft and rerender the host.
    await page.waitForTimeout(500);
    await expect(editor).toBeFocused();
    await page.keyboard.type(" independently", { delay: 25 });
    await page.waitForTimeout(500);
    await expect(editor).toBeFocused();
    await expect(editor).toHaveText("Second independent comment edited independently");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editor).toHaveCount(0);
    await reveal("First independent comment");
    await expect(editor).toContainText("First independent comment");
    await expect(editor).not.toContainText("edited independently");
    await reveal("Second independent comment edited independently");
    await expect(editor).toContainText("Second independent comment edited independently");
    await editor.press("Escape");
  });

  /**
   * Pins, the open card and the selection chip live in the scroll content, so
   * a scroll moves them in the same frame as the prose. Each check reads the
   * layout synchronously right after setting scrollTop: a scroll-handler
   * placement would still show the pre-scroll offset there.
   */
  test("Save closes the card; pins, card and chip scroll natively with the prose", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    const content = page.getByTestId("plan-comment-content");
    await expect(content).toBeVisible({ timeout: UI_TIMEOUT });
    await content.evaluate((el) => {
      el.style.paddingBottom = "1600px";
      const viewport = el.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
      if (!viewport) throw new Error("scroll viewport missing");
      viewport.style.height = "360px";
      viewport.scrollTop = 0;
    });
    await commentOnFirstParagraph(page, "Keep me after Save.");
    expect(await highlightRanges(page)).toHaveLength(1);
    const pin = page.locator("[data-comment-rail-pin]");
    await expect(pin).toHaveCount(1);

    const scrollOffsets = (selector: string) =>
      content.evaluate((el, target) => {
        const viewport = el.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
        const node = document.querySelector(target);
        if (!viewport || !node) throw new Error("missing scroll viewport or target");
        const highlight = () => {
          for (const [name, value] of CSS.highlights) {
            if (name.endsWith("-hover") || name.endsWith("-active")) continue;
            for (const range of value) {
              const r = (range as Range).getClientRects()[0];
              if (r) return r;
            }
          }
          throw new Error("missing highlight");
        };
        const offset = () => {
          const anchor = highlight();
          const box = node.getBoundingClientRect();
          return { x: box.left - anchor.left, y: box.top - anchor.top, anchorY: anchor.top };
        };
        const before = offset();
        viewport.scrollTop += 24;
        const after = offset();
        return { inside: viewport.contains(node), before, after };
      }, selector);

    const pinned = await scrollOffsets("[data-comment-rail-pin]");
    expect(pinned.inside).toBe(true);
    expect(pinned.after.anchorY).toBeLessThan(pinned.before.anchorY);
    expect(Math.abs(pinned.after.y - pinned.before.y)).toBeLessThan(1);
    expect(Math.abs(pinned.after.x - pinned.before.x)).toBeLessThan(1);
    // The compact lane keeps the marker clear of the text it points at.
    expect(pinned.after.x + 24).toBeLessThanOrEqual(-4);

    await content.evaluate((el) => {
      const viewport = el.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
      if (viewport) viewport.scrollTop = 0;
    });
    const [x, y] = await firstHighlightPoint(page);
    await page.mouse.click(x, y);
    const popup = page.getByTestId("anchored-comment-popover");
    await expect(popup).toHaveAttribute("data-mode", "read");
    await expect(popup).toHaveCSS("visibility", "visible");
    const card = await scrollOffsets('[data-testid="anchored-comment-popover"]');
    expect(card.inside).toBe(true);
    expect(Math.abs(card.after.y - card.before.y)).toBeLessThan(1);
    await popup.press("Escape");
    await expect(popup).toHaveCount(0);

    await content.evaluate((el) => {
      const viewport = el.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
      if (viewport) viewport.scrollTop = 0;
      const paragraph = el.querySelectorAll(".md-prose p")[1];
      if (!paragraph) throw new Error("second paragraph missing");
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    const chip = page.getByTestId("plan-selection-comment");
    await expect(chip).toBeVisible({ timeout: UI_TIMEOUT });
    const scrolledPast = await content.evaluate((el) => {
      const viewport = el.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
      const button = document.querySelector('[data-testid="plan-selection-comment"]');
      if (!viewport || !button) throw new Error("missing scroll viewport or chip");
      const view = viewport.getBoundingClientRect();
      const sticky = () => {
        const box = button.getBoundingClientRect();
        return box.top >= view.top && box.bottom <= view.bottom;
      };
      viewport.scrollTop += 40;
      const nearSelection = sticky();
      viewport.scrollTop += 1200;
      return { inside: viewport.contains(button), nearSelection, farPast: sticky() };
    });
    expect(scrolledPast).toEqual({ inside: true, nearSelection: true, farPast: false });
  });

  test("drawer and panel ranges are isolated, with docked rail navigation", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await commentOnFirstParagraph(page, "Panel comment");
    const panelRanges = await highlightRanges(page);
    const url = new URL(page.url());
    url.searchParams.set("planId", planId);
    // Client-side navigation keeps the chat plan panel mounted beneath the drawer.
    await page.evaluate((next) => {
      window.history.pushState(null, "", next);
    }, url.toString());
    const drawer = page.locator('[data-slot="drawer-content"]').last();
    await expect(drawer).toBeVisible();
    await drawer
      .locator(".md-prose p", { hasText: "Stream rows" })
      .first()
      .evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });
    await pressSelectionChip(drawer);
    const popup = drawer.getByTestId("anchored-comment-popover");
    await expect(popup).toHaveAttribute("data-mode", "edit");
    await popup.getByRole("textbox", { name: "What should change?" }).fill("Drawer comment");
    await popup.getByRole("textbox", { name: "What should change?" }).press("Escape");
    const all = await highlightRanges(page);
    expect(all.length).toBe(panelRanges.length + 1);
    expect(all.every((range) => !range.collapsed)).toBe(true);
    const root = drawer.locator('[data-slot="scroll-area-viewport"]').last();
    await root.evaluate((el) => {
      el.style.height = "60px";
      el.scrollTop = el.scrollHeight;
    });
    const stack = drawer.locator('[data-comment-rail-stack="above"]');
    await expect(stack).toBeVisible();
    await stack.click();
    await expect(popup).toHaveAttribute("data-mode", "read");
  });

  test("multiline bottom selection stays visible above an offset visual viewport sheet", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await page.evaluate(() => {
      const vv = window.visualViewport;
      if (!vv) throw new Error("visual viewport unavailable");
      Object.defineProperties(vv, {
        height: { configurable: true, value: 430 },
        offsetTop: { configurable: true, value: 42 },
      });
      vv.dispatchEvent(new Event("resize"));
    });
    await page
      .locator(".md-prose p", { hasText: "A second paragraph" })
      .first()
      .evaluate((el) => {
        const range = document.createRange();
        range.setStart(el.previousElementSibling?.firstChild ?? el.firstChild ?? el, 0);
        range.setEnd(el, el.childNodes.length);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });
    await pressSelectionChip(page);
    const popup = page.getByTestId("anchored-comment-popover");
    await expect(popup).toHaveAttribute("data-narrow", "true");
    await expect
      .poll(async () => {
        const box = await popup.boundingBox();
        return !!box && box.y >= 42 && box.y + box.height <= 472;
      })
      .toBe(true);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const sheet = document
            .querySelector('[data-testid="anchored-comment-popover"]')
            ?.getBoundingClientRect();
          for (const [name, h] of CSS.highlights) {
            if (!name.endsWith("-active")) continue;
            for (const range of h) {
              const last = [...(range as Range).getClientRects()].at(-1);
              if (last && sheet) return last.top >= 42 && last.bottom <= sheet.top;
            }
          }
          return false;
        }),
      )
      .toBe(true);
  });

  /**
   * The whole point of the split. Clicking Comment must send the comments and
   * leave the plan approvable — the button it replaced rejected the plan, and a
   * test that only checks the label would not notice if it still did.
   */
  test("a held mouse drag shows nothing until it is released, then only the chip", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    const paragraph = page.locator(".md-prose p", { hasText: "Stream rows in batches" }).first();
    await expect(paragraph).toBeVisible({ timeout: UI_TIMEOUT });
    const box = await paragraph.boundingBox();
    if (!box) throw new Error("paragraph missing");
    await page.mouse.move(box.x + 6, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2, { steps: 8 });
    // Well past the 200ms settle: a paused drag is still choosing.
    await page.waitForTimeout(400);
    await expect(page.getByTestId("anchored-comment-popover")).toHaveCount(0);
    await expect(page.getByTestId("plan-selection-comment")).toHaveCount(0);
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect(page.getByTestId("plan-selection-comment")).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByTestId("anchored-comment-popover")).toHaveCount(0);
    await pressSelectionChip(page);
    await expect(page.getByRole("textbox", { name: "What should change?" })).toBeFocused({
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByTestId("anchored-comment-popover")).toHaveCount(1);
  });

  /**
   * Selecting must never author: copying needs the selection to survive, and
   * browser find-in-page moves the document selection on every typed letter.
   */
  test("selections keep the native selection for copy and find; nothing commits without the chip", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    const paragraph = page.locator(".md-prose p", { hasText: "Stream rows in batches" }).first();
    await expect(paragraph).toBeVisible({ timeout: UI_TIMEOUT });
    const box = await paragraph.boundingBox();
    if (!box) throw new Error("paragraph missing");
    await page.mouse.move(box.x + 6, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    const chip = page.getByTestId("plan-selection-comment");
    await expect(chip).toBeVisible({ timeout: UI_TIMEOUT });
    const quote = await page.evaluate(() => document.getSelection()?.toString().trim() ?? "");
    expect(quote.length).toBeGreaterThan(0);
    await page.waitForTimeout(400);
    await expect(page.getByTestId("anchored-comment-popover")).toHaveCount(0);
    expect(await page.evaluate(() => document.getSelection()?.toString().trim())).toBe(quote);

    // Find-in-page: each typed letter moves the selection to a longer match.
    for (const length of [1, 2, 3, 4, 5, 6]) {
      await paragraph.evaluate((el, to) => {
        const text = el.firstChild;
        if (!text) throw new Error("text missing");
        const range = document.createRange();
        range.setStart(text, 0);
        range.setEnd(text, to);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }, length);
      await page.waitForTimeout(250);
    }
    await expect(chip).toBeVisible();
    await expect(page.getByTestId("anchored-comment-popover")).toHaveCount(0);
    await expect(page.locator("[data-comment-rail-pin]")).toHaveCount(0);
    expect(await highlightRanges(page)).toHaveLength(0);

    // Collapsing the selection hides the chip.
    await page.evaluate(() => {
      document.getSelection()?.removeAllRanges();
    });
    await expect(chip).toHaveCount(0);
  });

  test("outside presses close the popover; the comment list counts as outside", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    const popup = page.getByTestId("anchored-comment-popover");
    // Above the anchored paragraph: the card opens below it.
    const elsewhere = page.locator(".md-prose h1").first();

    // Editing: an outside press saves the draft, then closes.
    await startComment(page, "Saved by an outside press.");
    await page.getByRole("textbox", { name: "What should change?" }).press("End");
    await page.getByRole("textbox", { name: "What should change?" }).pressSequentially(" @");
    const mentions = page.getByTestId("mention-popover");
    await expect(mentions).toBeVisible({ timeout: UI_TIMEOUT });
    // The editor's own layers are inside the card.
    await mentions.click({ position: { x: 4, y: 4 } });
    await expect(popup).toHaveCount(1);
    await page.getByRole("textbox", { name: "What should change?" }).press("Backspace");
    await page.getByRole("textbox", { name: "What should change?" }).press("Backspace");
    await elsewhere.click();
    await expect(popup).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Comment", exact: true })).toBeVisible();

    // Reading: the same.
    await page.mouse.click(...(await firstHighlightPoint(page)));
    await expect(popup).toHaveAttribute("data-mode", "read");
    await elsewhere.click();
    await expect(popup).toHaveCount(0);

    // The comment list is outside the card: opening it closes the card.
    await page.mouse.click(...(await firstHighlightPoint(page)));
    await expect(popup).toHaveAttribute("data-mode", "read");
    await page.getByRole("button", { name: "1 comment", exact: true }).click();
    await expect(popup).toHaveCount(0);
    const list = page.getByRole("dialog", { name: "Comments" });
    await expect(list.getByText("Saved by an outside press.")).toBeVisible();
  });

  test("wheel over the popover scrolls the plan", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await commentOnFirstParagraph(page, "Wheel check.");
    // The fixture plan is short: give its scroll root somewhere to go.
    await page.getByTestId("plan-comment-content").evaluate((el) => {
      el.style.paddingBottom = "1500px";
    });
    await page.mouse.click(...(await firstHighlightPoint(page)));
    const popup = page.getByTestId("anchored-comment-popover");
    await expect(popup).toHaveAttribute("data-mode", "read");
    const root = page
      .getByTestId("plan-comment-content")
      .locator('xpath=ancestor::*[@data-slot="scroll-area-viewport"][1]');
    await expect
      .poll(() => root.evaluate((el) => el.scrollHeight > el.clientHeight + 40))
      .toBe(true);
    const start = await root.evaluate((el) => el.scrollTop);
    const box = await popup.boundingBox();
    if (!box) throw new Error("popup missing");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height - 6);
    await page.mouse.wheel(0, 120);
    await expect.poll(() => root.evaluate((el) => el.scrollTop)).toBeGreaterThan(start);
    expect(await popup.evaluate((el) => el.scrollTop)).toBe(0);
    expect(await popup.evaluate((el) => getComputedStyle(el).overflowY)).toBe("hidden");
  });

  test("touch selections stay adjustable and commit from the Comment chip", async ({ browser }) => {
    const context = await browser.newContext({
      baseURL: projectBaseURL(),
      hasTouch: true,
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    try {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
      const paragraph = page.locator(".md-prose p", { hasText: "Stream rows in batches" }).first();
      await expect(paragraph).toBeVisible({ timeout: UI_TIMEOUT });
      const box = await paragraph.boundingBox();
      if (!box) throw new Error("paragraph missing");
      await page.touchscreen.tap(box.x + 6, box.y + box.height / 2);
      const select = (end: number) =>
        paragraph.evaluate((el, to) => {
          const text = el.firstChild;
          if (!text) throw new Error("text missing");
          const range = document.createRange();
          range.setStart(text, 0);
          range.setEnd(text, to);
          const selection = document.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        }, end);
      await select("Stream rows".length);
      const chip = page.getByTestId("plan-selection-comment");
      await expect(chip).toBeVisible({ timeout: UI_TIMEOUT });
      await page.waitForTimeout(400);
      await expect(page.getByTestId("anchored-comment-popover")).toHaveCount(0);
      expect(await page.evaluate(() => document.getSelection()?.toString())).toBe("Stream rows");

      // Handles move; the chip follows and nothing commits.
      await select("Stream rows in batches".length);
      await expect(chip).toBeVisible();
      await page.waitForTimeout(400);
      await expect(page.getByTestId("anchored-comment-popover")).toHaveCount(0);

      // A selection on the last visible line keeps the chip inside the plan, above it.
      const edge = await paragraph.evaluate((el) => {
        let scroller = el.parentElement;
        while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) {
          scroller = scroller.parentElement;
        }
        if (!scroller) throw new Error("plan scroller missing");
        const prose = el.closest<HTMLElement>(".md-prose");
        if (prose) prose.style.paddingTop = `${String(scroller.clientHeight)}px`;
        const range = document.getSelection()?.getRangeAt(0);
        if (!range) throw new Error("selection missing");
        const view = scroller.getBoundingClientRect();
        const bottom = Math.min(view.bottom, window.innerHeight);
        scroller.scrollTop += range.getBoundingClientRect().bottom - (bottom - 4);
        const line = range.getBoundingClientRect();
        return { bottom, lineTop: line.top, lineBottom: line.bottom };
      });
      expect(edge.lineBottom).toBeLessThanOrEqual(edge.bottom);
      await select("Stream rows in batches".length);
      await expect
        .poll(async () => {
          const box = await chip.boundingBox();
          if (!box) return false;
          return box.y + box.height <= edge.lineTop && box.y >= edge.lineTop - box.height - 16;
        })
        .toBe(true);

      const chipBox = await chip.boundingBox();
      if (!chipBox) throw new Error("chip missing");
      await page.touchscreen.tap(chipBox.x + chipBox.width / 2, chipBox.y + chipBox.height / 2);
      await expect(page.getByTestId("anchored-comment-popover")).toHaveAttribute(
        "data-mode",
        "edit",
      );
      await expect(chip).toHaveCount(0);
      const ranges = await highlightRanges(page);
      expect(ranges.map((range) => range.text.trim())).toContain("Stream rows in batches");
    } finally {
      await context.close();
    }
  });

  /**
   * An open popover must not drive per-frame work. The halo stands in for the
   * sidebar's `animate-ping` dots: per-frame anchor polling forced a style and
   * layout flush every frame, pulling those animations onto the main thread.
   */
  test("an idle open popover does not poll or force a flush every frame", async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as Window & { __rafCount?: number };
      w.__rafCount = 0;
      const raf = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (callback) =>
        raf((now) => {
          w.__rafCount = (w.__rafCount ?? 0) + 1;
          callback(now);
        });
    });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await commentOnFirstParagraph(page, "Idle check.");
    await page.evaluate(() => {
      const halo = document.createElement("span");
      halo.className = "animate-ping";
      halo.style.cssText =
        "position:fixed;left:4px;top:4px;width:8px;height:8px;border-radius:50%;background:currentColor";
      document.body.append(halo);
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const metrics = async () => {
      const { metrics: list } = await cdp.send("Performance.getMetrics");
      const value = (name: string) => list.find((m) => m.name === name)?.value ?? 0;
      return {
        recalcs: value("RecalcStyleCount"),
        layouts: value("LayoutCount"),
        rafs: await page.evaluate(
          () => (window as Window & { __rafCount?: number }).__rafCount ?? 0,
        ),
      };
    };
    /** Counts over one idle second, after the UI settles. */
    const idleSecond = async () => {
      await page.waitForTimeout(500);
      const before = await metrics();
      await page.waitForTimeout(1_000);
      const after = await metrics();
      return {
        recalcs: after.recalcs - before.recalcs,
        layouts: after.layouts - before.layouts,
        rafs: after.rafs - before.rafs,
      };
    };
    await page.mouse.move(2, 400);
    const closed = await idleSecond();
    await page.mouse.click(...(await firstHighlightPoint(page)));
    await expect(page.getByTestId("anchored-comment-popover")).toHaveAttribute("data-mode", "read");
    await page.mouse.move(2, 400);
    const open = await idleSecond();
    test.info().annotations.push({
      type: "idle-1s",
      description: JSON.stringify({ closed, open }),
    });
    await expect(page.getByTestId("anchored-comment-popover")).toBeVisible();
    // An open popover adds no per-frame rAF, style recalc or layout.
    expect(open.rafs).toBeLessThanOrEqual(closed.rafs + 5);
    expect(open.recalcs).toBeLessThanOrEqual(closed.recalcs + 5);
    expect(open.layouts).toBeLessThanOrEqual(closed.layouts + 5);
  });

  test("Comment sends the comments without rejecting the plan", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    await commentOnFirstParagraph(page, "Which batch size?");
    const gate = await gateCommandProcedure(page, "task.commentOnPlan");
    try {
      // The list attaches to the whole Comment split, so Comment stays
      // pressable over it: one press closes the list and sends, once.
      await page.getByRole("button", { name: "1 comment", exact: true }).click();
      const listed = page.locator("[data-comment-id]", { hasText: "Which batch size?" });
      await expect(listed).toBeVisible();
      await page.getByRole("button", { name: "Comment", exact: true }).click();
      await expect(listed).toBeHidden();
      await expect.poll(() => gate.calls.length).toBe(1);
      await expect(page.getByText("Select any part of the plan to comment on it.")).toHaveCount(0);
      const pending = localCommandRow(page, "commentOnPlan");
      await expect(pending).toBeVisible();
      await expect(pending.locator(".chat-bubble.unsent")).toHaveCount(1);
      await expectTranscriptTail(pending);
      await expectNoCommandNotices(page);
    } finally {
      await gate.dispose();
    }

    // Sending closes the panel onto the transcript, which records the comments.
    await expect(page.getByText("Select any part of the plan to comment on it.")).toBeHidden();
    const commented = page.getByTestId("transcript-user-act-plan-commented");
    await expect(commented).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(commented).toHaveCount(1);
    await expect(localCommandRow(page, "commentOnPlan")).toHaveCount(0);
    await expectNoCommandNotices(page);
    await expect(commented.getByText("Which batch size?")).toBeVisible();
    await expect(page.getByTestId("transcript-user-act-plan-rejected")).toHaveCount(0);

    // The draft is gone and the gate is still a gate: Approve is back, which it
    // would not be on a rejected plan.
    await page.getByTestId("plan-review-open-primary").click();
    await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByRole("button", { name: "Comment", exact: true })).toBeHidden();
  });

  test("Mod-Enter saves a comment; on the plan it sends Comment, never Reject nor past an open card or list", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    const decisions: string[] = [];
    page.on("request", (request) => {
      const url = request.url();
      if (
        request.method() === "POST" &&
        (url.includes("task.commentOnPlan") || url.includes("task.rejectPlan"))
      )
        decisions.push(url);
    });

    // Mod-Enter in the card saves and closes it.
    await startComment(page, "Shortcut batch size?");
    const card = page.getByTestId("anchored-comment-popover");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(card).toHaveCount(0);
    expect(decisions).toHaveLength(0);

    // The rail sits 4px into the prose gutter, with its pins on the same lane.
    const pin = page.locator("[data-comment-rail-pin]");
    await expect(pin).toHaveCount(1);
    const docks = page.locator('[data-comment-rail="left"][data-comment-rail-docks]');
    await expect(docks).toHaveCSS("left", "4px");
    const [pinBox, docksBox] = await Promise.all([pin.boundingBox(), docks.boundingBox()]);
    if (!pinBox || !docksBox) throw new Error("rail geometry missing");
    expect(Math.abs(pinBox.x - docksBox.x)).toBeLessThanOrEqual(1);

    // An open card holds the shortcut, even with focus off its editor.
    await pin.click();
    await expect(card).toHaveCount(1);
    await card.getByRole("button", { name: "Save", exact: true }).focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(card).toHaveCount(1);
    await card.getByRole("button", { name: "Save", exact: true }).click();
    await expect(card).toHaveCount(0);

    // So does the open comment list.
    await page.getByRole("button", { name: "1 comment", exact: true }).click();
    const listed = page.locator("[data-comment-id]", { hasText: "Shortcut batch size?" });
    await expect(listed).toBeVisible();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(listed).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(listed).toBeHidden();

    // Reject's own list also holds the shortcut.
    await page.getByRole("button", { name: "1 comment sent with rejection" }).click();
    await expect(listed).toBeVisible();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(listed).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(listed).toBeHidden();
    expect(decisions).toHaveLength(0);

    // Collapsed into the chat and reopened, the plan takes the shortcut without a click.
    await page.getByRole("button", { name: "Discuss", exact: true }).click();
    await expect(page.getByTestId("plan-comment-content")).toHaveCount(0);
    await page.getByTestId("plan-review-open-primary").click();
    await expect(page.getByTestId("plan-comment-content")).toBeVisible();
    await expect(page.locator("[data-plan-owner-id]")).toBeFocused();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(
      page.getByTestId("transcript-user-act-plan-commented").filter({
        hasText: "Shortcut batch size?",
      }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toContain("task.commentOnPlan");
    await expect(page.getByTestId("transcript-user-act-plan-rejected")).toHaveCount(0);
  });

  test("Reject is open with or without comments; with them, Old and Changes only return to New", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    const reject = page.getByRole("button", { name: "Reject", exact: true });
    await expect(reject).toBeEnabled();
    await openPlanRegionComment(page, "Stream rows in batches");
    await expect(reject).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(reject).toBeEnabled();
    await commentOnFirstParagraph(page, "Revise the batching boundary.");
    await expect(reject).toBeEnabled();

    const footerButtons = page.locator("[data-plan-owner-id] button").filter({
      hasText: /^(Approve|Reject|Discuss|Comment)/,
    });
    await expect(footerButtons).toHaveText([/^Approve$/, /^Reject/, /^Discuss$/, /^Comment/]);
    const requests: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("task.rejectPlan"))
        requests.push(request.url());
    });
    for (const mode of ["old", "changes"]) {
      await page.getByTestId(`content-mode-${mode}`).click();
      await expect(page.getByTestId(`content-mode-${mode}`)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(page.getByRole("button", { name: "Comment", exact: true })).toBeHidden();
      await reject.click();
      await expect(page.getByTestId("content-mode-new")).toHaveAttribute("aria-selected", "true");
      await expect(reject).toBeEnabled();
      expect(requests).toHaveLength(0);
    }
  });

  test("drawer Reject sends the anchored comment without a second confirmation", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${drawerTaskId}`);
    await page.getByRole("button", { name: "Discuss", exact: true }).click();
    await page.getByTestId("sidebar-plan-open-latest").click();
    const drawer = page.locator('[data-slot="drawer-content"]').last();
    const reject = drawer.getByRole("button", { name: "Reject", exact: true });
    await expect(reject).toBeEnabled();
    const editor = await openPlanRegionComment(page, "Stream rows in batches", drawer);
    await editor.pressSequentially(`Change the drawer plan. See #${mentionToken}`);
    const popover = drawer.getByTestId("mention-popover");
    const taskRow = page.getByTestId(`mention-task-${mentionTaskRef}`);
    await expect(page.getByTestId(`mention-document-${documentRef}`)).toBeVisible();
    await expect(taskRow).toBeVisible();
    await expect(
      popover
        .locator('[data-testid^="mention-wireframe-"]')
        .filter({ hasText: `${mentionToken} screen` }),
    ).toBeVisible();
    await taskRow.click();
    await expect(editor.locator(`a.md-ref[href="${mentionTaskRef}"]`)).toHaveAttribute(
      "data-ref-kind",
      "task",
    );
    await expect(popover).toBeHidden();
    const requests: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("task.rejectPlan"))
        requests.push(request.postData() ?? "");
    });
    await editor.press("ControlOrMeta+Enter");
    await expect(drawer.getByTestId("anchored-comment-popover")).toHaveCount(0);
    await expect(drawer).toBeVisible();
    expect(requests).toHaveLength(0);
    await expect(reject).toBeEnabled();
    await reject.click();
    await expect(drawer).toBeHidden();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain(mentionTaskRef);
    expect(requests[0]).not.toContain('"feedback"');
    await expect(page.getByTestId("transcript-user-act-plan-rejected")).toContainText(
      "Change the drawer plan.",
    );
  });

  /** The other half: the primary button still rejects. */
  test("Reject directly sends anchored comments from New", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    // A short line occupies only a fraction of the plan's wide prose box.
    // The helper selects the actual contents, not the neighbouring panels.
    const quote = "A second paragraph nobody comments on.";
    const editor = await openPlanRegionComment(page, quote);
    await editor.fill("This needs a rethink.");
    await savePlanRegionComment(page);
    await expect.poll(() => highlightRanges(page)).toEqual([{ text: quote, collapsed: false }]);
    const gate = await gateCommandProcedure(page, "task.rejectPlan");
    try {
      await page.getByRole("button", { name: "Reject", exact: true }).click();
      await expect.poll(() => gate.calls.length).toBe(1);
      expect(gate.calls[0]?.input.comments).toEqual([{ quote, body: "This needs a rethink." }]);
      expect(gate.calls[0]?.input).not.toHaveProperty("feedback");
      await expect(page.getByText("Select any part of the plan to comment on it.")).toHaveCount(0);
      const pending = localCommandRow(page, "rejectPlan");
      await expect(pending).toBeVisible();
      await expect(pending.locator(".chat-bubble.unsent")).toHaveCount(1);
      // The plan panel stays open, marked with the pending rejection, until it is accepted;
      // the pending row renders in the local queue above it, outside the transcript.
      await expect(page.locator('[data-decision-pending="rejectPlan"]')).toBeVisible();
      await expectNoCommandNotices(page);
    } finally {
      await gate.dispose();
    }
    // The panel closes once the rejection is accepted.
    await expect(page.locator("[data-plan-owner-id]")).toBeHidden({ timeout: UI_TIMEOUT });

    const rejected = page.getByTestId("transcript-user-act-plan-rejected");
    await expect(rejected).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(rejected).toHaveCount(1);
    await expect(localCommandRow(page, "rejectPlan")).toHaveCount(0);
    await expectNoCommandNotices(page);
    await expect(rejected.getByText("This needs a rethink.")).toBeVisible();
    await expect(page.getByText("Select any part of the plan to comment on it.")).toBeHidden();
  });
});
