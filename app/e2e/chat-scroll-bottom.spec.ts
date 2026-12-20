import { createE2eMcpClient } from "./helpers/mcp";
import { holdCacheNetwork } from "./helpers/cache-first";
import { test, expect, type Page, type Locator } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { expectCoordinatorFilter, gotoResolved } from "./helpers/nav";

/**
 * Entering a chat lands on the newest message — by URL, from the sidebar, or by
 * tapping the mobile top bar back down.
 *
 * What this pins: `ChatTranscript` keeps its stick-to-bottom flag through
 * `scrollTop` drops the reader did not make. The backlog replay drops
 * `scrollTop` all by itself every time rows fold (activity clusters, delta
 * merges, tool-call dedupe), and a click that shrinks the tail (an answered
 * question) clamps it inside the click's gesture window. The longer the
 * transcript the more folds, which is why the fixture here is large.
 */

const ROWS = 1000;
/** Rendered content settles asynchronously; this is "at the bottom" in px. */
const BOTTOM_SLACK = 4;

interface ScrollState {
  top: number;
  height: number;
  scrollHeight: number;
  /** Distance from the bottom, in px. */
  fromBottom: number;
}

async function scrollState(page: Page): Promise<ScrollState | null> {
  return page.evaluate(() => {
    const vp = document.querySelector<HTMLElement>(
      '.chat-transcript-scroll [data-slot="scroll-area-viewport"]',
    );
    if (!vp) return null;
    return {
      top: vp.scrollTop,
      height: vp.clientHeight,
      scrollHeight: vp.scrollHeight,
      fromBottom: vp.scrollHeight - vp.clientHeight - vp.scrollTop,
    };
  });
}

/** Adjacent mounted rows that overlap. */
async function rowOverlaps(page: Page): Promise<string[]> {
  return page.locator("[data-transcript-index]").evaluateAll((rows) => {
    const rects = new Map(
      rows.map((row) => [
        Number(row.getAttribute("data-transcript-index")),
        row.getBoundingClientRect(),
      ]),
    );
    const overlaps: string[] = [];
    for (const [index, rect] of rects) {
      const next = rects.get(index + 1);
      if (next && rect.bottom > next.top + 1)
        overlaps.push(`${String(index)}: ${String(rect.bottom)} > ${String(next.top)}`);
    }
    return overlaps;
  });
}

/**
 * Mounted rows whose rendered height differs from the size the virtualizer has cached for them
 * (`data-transcript-size`). Rows sit in flow, so a stale size does not paint a row over its
 * successor; it misplaces the rows around it once the window moves.
 */
async function rowSizeDrift(page: Page): Promise<string[]> {
  return page.locator("[data-transcript-index]").evaluateAll((rows) =>
    rows.flatMap((row) => {
      const cached = Number(row.getAttribute("data-transcript-size"));
      const height = row.getBoundingClientRect().height;
      return Math.abs(height - cached) > 1
        ? [
            `${String(row.getAttribute("data-transcript-index"))}: ${String(height)} ≠ ${String(cached)}`,
          ]
        : [];
    }),
  );
}

/** Every pair of adjacent mounted rows stacks without overlapping, at its cached size. */
async function expectRowsSettled(page: Page, timeout = 5_000): Promise<void> {
  await expect
    .poll(async () => [...(await rowOverlaps(page)), ...(await rowSizeDrift(page))], { timeout })
    .toEqual([]);
}

/** Native paging settles before reversal so each key acts on measured row geometry. */
async function pressSettledPageKey(
  page: Page,
  viewport: Locator,
  key: string,
  expectUpwardMovement = false,
): Promise<void> {
  const scrollEnd = await viewport.evaluateHandle((element) => {
    let ended = false;
    const onEnd = () => {
      ended = true;
    };
    element.addEventListener("scrollend", onEnd, { once: true });
    return {
      get ended() {
        return ended;
      },
      cleanup: () => {
        element.removeEventListener("scrollend", onEnd);
      },
    };
  });
  try {
    await viewport.press(key);
    if (expectUpwardMovement) {
      await expect.poll(async () => (await scrollState(page))?.fromBottom ?? 0).toBeGreaterThan(10);
    }
    await expect
      .poll(() => scrollEnd.evaluate((state) => state.ended), { timeout: 5_000 })
      .toBe(true);
    await expectRowsSettled(page);
  } finally {
    // A key that does not scroll fails the bounded poll and still releases its observer.
    try {
      await scrollEnd.evaluate((state) => {
        state.cleanup();
      });
    } finally {
      await scrollEnd.dispose();
    }
  }
}

/** Wheels the transcript up, over the transcript itself rather than the sidebar. */
async function wheelUpOverTranscript(page: Page, dy: number): Promise<void> {
  await page.locator(".chat-transcript-scroll").first().hover();
  await page.mouse.wheel(0, -dy);
}

/** Waits for the transcript to be present, scrollable, and pinned to the end. */
async function expectPinnedToBottom(page: Page): Promise<void> {
  await expect(page.locator(".chat-row").first()).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(async () => (await scrollState(page))?.scrollHeight ?? 0, { timeout: 60_000 })
    .toBeGreaterThan(2000);
  // Poll rather than sample once: the backlog is still arriving, and the point
  // is that every one of those commits ends at the bottom.
  await expect
    .poll(async () => (await scrollState(page))?.fromBottom ?? Number.NaN, { timeout: 30_000 })
    .toBeLessThanOrEqual(BOTTOM_SLACK);
  // ...and it is still there once the replay has settled.
  await page.waitForTimeout(2_000);
  const settled = await scrollState(page);
  expect(settled).not.toBeNull();
  expect(settled?.fromBottom ?? Number.NaN).toBeLessThanOrEqual(BOTTOM_SLACK);
}

test.describe("chat entry lands at the bottom", () => {
  test.describe.configure({ mode: "serial" });
  test.setTimeout(180_000);

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let taskAId = "";
  let taskANumber = 0;
  let taskBId = "";
  let goalId = "";
  let workflowId = "";

  function projectBaseURL(): string {
    const base = test.info().project.use.baseURL;
    if (!base) throw new Error("Playwright baseURL is not set");
    return base;
  }

  test.beforeAll(async ({ request }, testInfo) => {
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-chatscroll-${unique}@example.com`,
      password: "password12345",
      handle: `pwchatscroll${unique.slice(0, 8)}`,
      organizationHandle: `chat-scroll-e2e-org-${unique}`,
    });
  });

  test("setup: two tasks with long transcripts", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);

    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `chat-scroll-${unique}`,
    });
    if (!project) throw new Error("Failed to create project");
    projectId = project.id;

    const role = await client.role.create.mutate({
      projectId: project.id,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Failed to create role");
    const workflow = await client.workflow.create.mutate({
      projectId: project.id,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    workflowId = workflow.id;

    for (const label of ["a", "b"]) {
      const task = await client.task.create.mutate({
        projectId: project.id,
        workflowId: workflow.id,
        slug: `chat-scroll-${label}-${unique.slice(0, 10)}`,
        title: `Long transcript ${label.toUpperCase()}`,
        content: "Fixture for the scroll-to-bottom behaviour.",
        deliverable: "answer",
        requirePlanApproval: false,
      });
      await client.task.update.mutate({
        projectId: project.id,
        taskId: task.id,
        brief: `Original brief for long transcript ${label.toUpperCase()}.`,
      });
      await client.e2e.setTaskStatePreset.mutate({
        projectId: project.id,
        taskId: task.id,
        preset: "executing",
      });
      const { agentId } = await client.e2e.injectAgent.mutate({
        projectId: project.id,
        taskId: task.id,
        roleId: role.id,
        wireName: "coordinator",
      });
      await client.e2e.seedLargeTranscript.mutate({
        projectId: project.id,
        taskId: task.id,
        agentId,
        count: label === "a" ? ROWS : ROWS * 2,
      });
      if (label === "a") {
        taskAId = task.id;
        taskANumber = task.number;
      } else taskBId = task.id;
    }
    const goal = await client.e2e.seedGoalWithChildren.mutate({ projectId, childStatuses: [] });
    goalId = goal.goalTaskId;
    const { agentId } = await client.e2e.injectAgent.mutate({
      projectId,
      taskId: goalId,
      roleId: role.id,
      wireName: "coordinator",
    });
    await client.e2e.seedLargeTranscript.mutate({
      projectId,
      taskId: goalId,
      agentId,
      count: ROWS,
    });
  });

  test("opening a task by URL lands on the newest message", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskAId}`);
    await expectPinnedToBottom(page);
  });

  test("minimap supports expanded hover, pointer end controls and keyboard focus", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1920, height: 1000 });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskAId}`);
    await expectPinnedToBottom(page);
    const minimap = page.getByTestId("transcript-minimap");
    await page.mouse.move(1400, 20);
    await expect(minimap).toHaveCSS("opacity", "0");
    // The nav ignores the pointer until the transcript settles, and a pointer
    // that does not move is not re-hovered once it starts listening.
    await expect(minimap).toHaveCSS("pointer-events", "auto");
    const box = await minimap.boundingBox();
    if (!box) throw new Error("Minimap missing");
    await page.mouse.move(box.x - 8, box.y + box.height / 2);
    await expect(minimap).toHaveCSS("opacity", "1");
    const top = minimap.getByRole("button", { name: "Scroll to top", exact: true });
    const bottom = minimap.getByRole("button", {
      name: "Scroll to bottom",
      exact: true,
      includeHidden: true,
    });
    await top.click({ timeout: 10_000 });
    await expect.poll(async () => (await scrollState(page))?.top).toBeLessThanOrEqual(BOTTOM_SLACK);
    await bottom.click({ timeout: 10_000 });
    await expectPinnedToBottom(page);
    await bottom.blur();
    await page.mouse.move(1400, 20);
    await expect(minimap).toHaveCSS("opacity", "0");
    await top.focus();
    await expect(minimap).toHaveCSS("opacity", "1");
    await top.press("Enter");
    await expect.poll(async () => (await scrollState(page))?.top).toBeLessThanOrEqual(BOTTOM_SLACK);
  });

  test("the native viewport stays focusable and keyboard scrolling unsticks it", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskAId}`);
    await expectPinnedToBottom(page);

    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    await expect(viewport).toHaveAttribute("tabindex", "0");
    await expect(
      page.locator('.chat-transcript-scroll [data-slot="scroll-area-scrollbar"]'),
    ).toHaveCount(0);

    await viewport.focus();
    await expect(viewport).toBeFocused();
    await page.keyboard.press("PageUp");
    await expect
      .poll(async () => (await scrollState(page))?.fromBottom ?? 0, { timeout: 10_000 })
      .toBeGreaterThan(100);

    const before = await scrollState(page);
    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);
    await client.e2e.injectSystemInput.mutate({
      projectId,
      taskId: taskAId,
      kind: "assignment",
      text: "arrived while reading after PageUp",
    });

    await expect
      .poll(async () => (await scrollState(page))?.scrollHeight ?? 0, { timeout: 30_000 })
      .toBeGreaterThan(before?.scrollHeight ?? 0);
    expect((await scrollState(page))?.fromBottom ?? 0).toBeGreaterThan(100);
  });

  test("task header keeps disclosure, brief, details, and title editing", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskAId}`);
    await expectPinnedToBottom(page);

    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    await viewport.focus();
    await page.keyboard.press("Home");
    await expect.poll(async () => (await scrollState(page))?.top).toBeLessThanOrEqual(2);
    await page.getByRole("button", { name: "Expand description" }).click();
    await expect(page.getByText("Fixture for the scroll-to-bottom behaviour.")).toBeVisible();

    await page.getByRole("button", { name: "Show original brief" }).click();
    await expect(page.getByText("Original brief for long transcript A.")).toBeVisible();
    await page.getByRole("button", { name: "Show details" }).click();
    await expect(page.getByText("Fixture for the scroll-to-bottom behaviour.")).toBeVisible();

    const title = page.getByRole("textbox", { name: "Task title" });
    await title.fill("Renamed long transcript A");
    await title.press("Tab");
    await expect(title).toHaveValue("Renamed long transcript A");

    await page.getByRole("button", { name: "Collapse description" }).click();
    await expect(page.getByText("Fixture for the scroll-to-bottom behaviour.")).toBeHidden();
  });

  test("switching tasks from the sidebar lands on the newest message", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskAId}`);
    await expectPinnedToBottom(page);

    // Scroll task A up first: the stale flag has to be re-armed by the
    // navigation, not inherited from wherever the previous chat was left.
    await wheelUpOverTranscript(page, 4000);
    await expect
      .poll(async () => (await scrollState(page))?.fromBottom ?? 0, { timeout: 10_000 })
      .toBeGreaterThan(500);

    await page.getByTestId(`sidebar-task-link-${taskBId}`).first().click();
    await expect(page).toHaveURL(/\/\d+$/, { timeout: 15_000 });
    await expectPinnedToBottom(page);

    const rscRequests: string[] = [];
    page.on("request", (request) => {
      if (request.headers().rsc === "1" && !request.headers()["next-router-prefetch"])
        rscRequests.push(request.url());
    });
    const held = await holdCacheNetwork(page);
    try {
      await page.getByTestId(`sidebar-task-link-${taskAId}`).first().click();
      await expectPinnedToBottom(page);
      await expect(page.getByText("Step 998", { exact: true })).toBeVisible();
      expect(rscRequests).toEqual([]);
    } finally {
      await held.dispose();
    }
  });

  test("a scroll it did not cause never unsticks it", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskAId}`);
    await expectPinnedToBottom(page);

    const before = await scrollState(page);
    expect(before).not.toBeNull();

    // This is what a fold does: `scrollTop` moves with no gesture behind it.
    // Read as the reader scrolling up, it would stop following the
    // conversation from then on. The rows it uncovers can
    // re-pin the tail at once, so the move is read where it is written.
    const moved = await page.evaluate(() => {
      const vp = document.querySelector<HTMLElement>(
        '.chat-transcript-scroll [data-slot="scroll-area-viewport"]',
      );
      if (!vp) return 0;
      vp.scrollTop = Math.max(0, vp.scrollTop - 400);
      return vp.scrollHeight - vp.clientHeight - vp.scrollTop;
    });
    expect(moved).toBeGreaterThan(100);

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);
    await client.e2e.injectSystemInput.mutate({
      projectId,
      taskId: taskAId,
      kind: "assignment",
      text: "arrived after the clamp",
    });

    // The new row lands and the transcript follows it, because nothing the
    // reader did said otherwise.
    await expect
      .poll(async () => (await scrollState(page))?.scrollHeight ?? 0, { timeout: 30_000 })
      .toBeGreaterThan(before?.scrollHeight ?? 0);
    await expect
      .poll(async () => (await scrollState(page))?.fromBottom ?? Number.NaN, { timeout: 15_000 })
      .toBeLessThanOrEqual(BOTTOM_SLACK);
  });

  test("a click followed by a shrink that clamps at the bottom keeps following", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskAId}`);
    await expectPinnedToBottom(page);
    const before = await scrollState(page);

    // Answering a question or collapsing a row is a click followed by the content shrinking
    // under a reader at the bottom: the browser clamps `scrollTop` inside the click's intent
    // window. The clamp lands on the bottom, so nothing the reader did left the tail.
    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    await viewport.evaluate((element) => {
      element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      element.style.height = `${String(element.clientHeight + 40)}px`;
      // Reading layout clamps `scrollTop` inside this task, the way a React commit's own
      // layout reads do, so the clamp's scroll event lands before any ResizeObserver re-pin.
      void element.scrollHeight;
    });
    await page.waitForTimeout(300);
    await viewport.evaluate((element) => {
      element.style.height = "";
    });

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);
    await client.e2e.injectSystemInput.mutate({
      projectId,
      taskId: taskAId,
      kind: "assignment",
      text: "arrived after the click and clamp",
    });
    await expect
      .poll(async () => (await scrollState(page))?.scrollHeight ?? 0, { timeout: 30_000 })
      .toBeGreaterThan(before?.scrollHeight ?? 0);
    await expect
      .poll(async () => (await scrollState(page))?.fromBottom ?? Number.NaN, { timeout: 15_000 })
      .toBeLessThanOrEqual(BOTTOM_SLACK);
  });

  test("a same-frame row swap under a short tail keeps following after a re-pin", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, seed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `chat-scroll-short-${crypto.randomUUID().slice(0, 8)}`,
      title: "Short transcript",
      content: "Fixture for a tail that barely overflows.",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    await client.e2e.setTaskStatePreset.mutate({ projectId, taskId: task.id, preset: "executing" });
    for (const text of ["first short row", "second short row", "third short row"])
      await client.e2e.injectSystemInput.mutate({
        projectId,
        taskId: task.id,
        kind: "assignment",
        text,
      });
    await page.clock.install({ time: new Date() });
    await gotoResolved(page, `${origin}/api/go/task/${task.id}`);
    const rows = page.locator("[data-transcript-index]");
    await expect(rows.nth(2)).toBeVisible({ timeout: 60_000 });
    await expectRowsSettled(page);

    // A first row taller by `extra` makes the tail overflow by 80px, the way an expanded card
    // does, so moving that height to a later row passes through a `scrollTop` below zero.
    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    const extra = await viewport.evaluate((element) => {
      const first = element.querySelector('[data-transcript-index="0"]');
      if (!first) throw new Error("First row missing");
      const spacer = document.createElement("div");
      spacer.dataset.e2eSpacer = "";
      spacer.style.height = `${String(element.clientHeight)}px`;
      first.appendChild(spacer);
      const content = element.scrollHeight - element.clientHeight;
      const height = element.clientHeight - content + 80;
      spacer.style.height = `${String(height)}px`;
      return height;
    });
    await expect.poll(async () => (await scrollState(page))?.top ?? 0).toBeGreaterThan(70);
    await expect
      .poll(async () => (await scrollState(page))?.fromBottom ?? Number.NaN)
      .toBeLessThanOrEqual(BOTTOM_SLACK);
    await expectRowsSettled(page);
    expect((await scrollState(page))?.top ?? Number.NaN).toBeLessThan(extra);

    // Frames stop here, so nothing the virtualizer schedules per frame retires a scroll command.
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 60_000);
    // A shorter viewport re-pins from above the bottom.
    await viewport.evaluate((element) => {
      element.style.height = `${String(element.clientHeight - 20)}px`;
    });
    await expect
      .poll(async () => (await scrollState(page))?.fromBottom ?? Number.NaN)
      .toBeLessThanOrEqual(BOTTOM_SLACK);

    // One row collapses while a later one expands by the same height in the same frame: the
    // content keeps its height, so only the virtualizer's own compensation can hold the tail.
    await viewport.evaluate((element) => {
      const spacer = element.querySelector("[data-e2e-spacer]");
      const last = [...element.querySelectorAll("[data-transcript-index]")].at(-1);
      if (!spacer || !last) throw new Error("Swap rows missing");
      last.appendChild(spacer);
    });
    await expectRowsSettled(page);
    await expect
      .poll(async () => (await scrollState(page))?.fromBottom ?? Number.NaN)
      .toBeLessThanOrEqual(BOTTOM_SLACK);
  });

  test("wheeling back to the bottom restores following", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskAId}`);
    await expectPinnedToBottom(page);

    await wheelUpOverTranscript(page, 3000);
    await expect
      .poll(async () => (await scrollState(page))?.fromBottom ?? 0, { timeout: 10_000 })
      .toBeGreaterThan(500);

    // Back down the way a trackpad does it: many small steps, mounting and measuring rows on
    // the way, whose corrections write `scrollTop` under the gesture.
    for (let step = 0; step < 200; step++) {
      const state = await scrollState(page);
      if (state && state.fromBottom <= 0.5) break;
      await page.mouse.wheel(0, 60);
      await page.waitForTimeout(16);
    }
    await expect
      .poll(async () => (await scrollState(page))?.fromBottom ?? Number.NaN, { timeout: 10_000 })
      .toBeLessThanOrEqual(BOTTOM_SLACK);
    await page.waitForTimeout(1_500);
    const before = await scrollState(page);

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);
    await client.e2e.injectSystemInput.mutate({
      projectId,
      taskId: taskAId,
      kind: "assignment",
      text: "arrived after wheeling back down",
    });
    await expect
      .poll(async () => (await scrollState(page))?.scrollHeight ?? 0, { timeout: 30_000 })
      .toBeGreaterThan(before?.scrollHeight ?? 0);
    await expect
      .poll(async () => (await scrollState(page))?.fromBottom ?? Number.NaN, { timeout: 15_000 })
      .toBeLessThanOrEqual(BOTTOM_SLACK);
  });

  test("scrolling up by hand keeps the transcript where the reader put it", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskAId}`);
    await expectPinnedToBottom(page);

    await wheelUpOverTranscript(page, 3000);
    // The wheel event and the scroll it causes are asynchronous — poll rather
    // than sample the frame the event was dispatched in.
    await expect
      .poll(async () => (await scrollState(page))?.fromBottom ?? 0, { timeout: 10_000 })
      .toBeGreaterThan(500);

    // A new message arriving must not yank a reader who is looking at history.
    const editor = page.locator('[contenteditable="true"]').last();
    await editor.click();
    await page.waitForTimeout(600);
    await editor.pressSequentially("A message while reading history", { delay: 10 });
    await page.waitForTimeout(400);
    await page.getByTestId("task-chat-send").click();

    await page.waitForTimeout(2_000);
    const after = await scrollState(page);
    expect(after?.fromBottom ?? 0).toBeGreaterThan(300);
  });

  test("gentle upward scrolling with an ask_user panel survives layout updates", async ({
    page,
  }) => {
    await loginViaApi(page, seed);
    const mcp = await createE2eMcpClient(projectBaseURL(), {
      projectId,
      task: `task_${String(taskANumber)}`,
      sub: "coordinator",
      role: "coordinator",
      executionGeneration: 0,
    });
    await mcp.callToolText("ask_user", {
      user: seed.handle,
      questions: [{ content: "Scroll without answering yet?", choices: ["Continue", "Stop"] }],
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskAId}`);
    await expect(
      page.getByText("Scroll without answering yet?", { exact: true }).first(),
    ).toBeVisible();
    await expectPinnedToBottom(page);
    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    // Keep the motion below the 80px following slack and force a layout update
    // after its scroll event, reproducing late editor/row measurements.
    await viewport.evaluate((element) => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -24, bubbles: true }));
      element.scrollTop -= 24;
    });
    await expect.poll(async () => (await scrollState(page))?.fromBottom ?? 0).toBeGreaterThan(10);
    await page.waitForTimeout(100);
    await viewport.evaluate((element) => {
      element.style.height = `${String(element.clientHeight - 4)}px`;
    });
    await page.waitForTimeout(500);
    expect((await scrollState(page))?.fromBottom ?? 0).toBeGreaterThan(10);
    await viewport.evaluate((element) => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true }));
      element.scrollTop = element.scrollHeight;
    });
    await expectPinnedToBottom(page);
    await viewport.evaluate((element) => {
      element.style.height = "";
    });
    await expectPinnedToBottom(page);
    // Native keyboard paging must replace the preceding upward intent.
    for (const up of ["ArrowUp", "Shift+Space"]) {
      await viewport.focus();
      await pressSettledPageKey(page, viewport, up, true);
      await pressSettledPageKey(page, viewport, "Space");
      await expectPinnedToBottom(page);
      // A smaller viewport increases the tail distance: only a following
      // transcript pins again, rather than merely remaining at its old offset.
      await viewport.evaluate((element) => {
        element.style.height = `${String(element.clientHeight - 16)}px`;
      });
      await expectPinnedToBottom(page);
      await viewport.evaluate((element) => {
        element.style.height = "";
      });
      await expectPinnedToBottom(page);
    }
    await page.getByRole("button", { name: "1 Continue", exact: true }).click();
    await page.getByRole("button", { name: "Answer", exact: true }).click();
    await expect(page.getByRole("button", { name: "Answer", exact: true })).toHaveCount(0);
    // The answered panel leaves the status line right after the click: the shrink it causes
    // must not cost the reader following the conversation. Rows, not `scrollHeight`, show the
    // new message landed: the collapse is still shrinking the content while it arrives.
    const list = page.locator("[data-transcript-items]");
    await page.waitForTimeout(1_000);
    const rowsBefore = Number(await list.getAttribute("data-transcript-items"));
    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    await createTrpcClient(projectBaseURL(), cookieHeader).e2e.injectSystemInput.mutate({
      projectId,
      taskId: taskAId,
      kind: "assignment",
      text: "arrived after answering",
    });
    await expect
      .poll(async () => Number(await list.getAttribute("data-transcript-items")), {
        timeout: 30_000,
      })
      .toBeGreaterThan(rowsBefore);
    await expect
      .poll(async () => (await scrollState(page))?.fromBottom ?? Number.NaN, { timeout: 15_000 })
      .toBeLessThanOrEqual(BOTTOM_SLACK);
  });

  test("window bounds remain small across doubled history, resizing and offscreen mark jumps", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1920, height: 1000 });
    await loginViaApi(page, seed);
    const mounted = [];
    for (const taskId of [taskAId, taskBId]) {
      await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
      await expectPinnedToBottom(page);
      const count = await page.locator("[data-transcript-index]").count();
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(100);
      mounted.push(count);
    }
    expect(mounted[1] ?? 0).toBeLessThan((mounted[0] ?? 0) * 1.5);
    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    await viewport.evaluate((element) => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000, bubbles: true }));
      element.scrollTop = element.scrollHeight / 2;
    });
    await page.waitForTimeout(250);
    const minimap = page.getByTestId("transcript-minimap");
    const mark = minimap.getByRole("button", { name: /^Question / }).first();
    await expect(mark).toBeAttached();
    const title = await mark.getAttribute("aria-label");
    if (!title) throw new Error("Expected logical history mark");
    const targetMark = minimap.getByRole("button", { name: title, exact: true });
    await targetMark.focus();
    await targetMark.press("Enter");
    await expect(page.locator(".chat-row").filter({ hasText: title }).first()).toBeInViewport();
    await expect(page.locator("[data-transcript-index]").first()).toBeAttached();
    expect(await page.locator("[data-transcript-index]").count()).toBeLessThan(100);
    const logicalCount = await page
      .locator("[data-transcript-items]")
      .getAttribute("data-transcript-items");
    const agentChip = page
      .locator('[data-testid^="sidebar-agent-row-"] .agent-chip')
      .filter({ hasText: /coordinator/i })
      .first();
    await expect(agentChip).toHaveClass(/sel/);
    await agentChip.click();
    await expect(agentChip).not.toHaveClass(/sel/);
    await expect(page.locator("[data-transcript-items]")).toHaveAttribute(
      "data-transcript-items",
      logicalCount ?? "",
    );
    expect(await page.locator("[data-transcript-index]").count()).toBeLessThan(100);
    await agentChip.click();
    await expect(agentChip).toHaveClass(/sel/);
    // Width changes above the capped reading column leave every row's size unchanged.
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.waitForTimeout(500);
    await expectRowsSettled(page);
    // The same change while the reader is mid-scroll.
    await viewport.evaluate((element) => {
      let step = 0;
      const nudge = window.setInterval(() => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
        element.scrollTop += step++ % 2 ? 40 : -40;
      }, 30);
      window.setTimeout(() => {
        window.clearInterval(nudge);
      }, 600);
    });
    await page.setViewportSize({ width: 1500, height: 1000 });
    await page.waitForTimeout(1_000);
    await expectRowsSettled(page);
    await page.setViewportSize({ width: 900, height: 700 });
    await page.waitForTimeout(500);
    expect(await page.locator("[data-transcript-index]").count()).toBeLessThan(100);
  });

  test("goal chat rows do not overlap after a wide idle resize", async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1000 });
    await loginViaApi(page, seed);
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${goalId}`);
    await expectPinnedToBottom(page);
    await expectRowsSettled(page);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.waitForTimeout(500);
    await expectRowsSettled(page);
    await page.setViewportSize({ width: 1500, height: 1000 });
    await page.waitForTimeout(500);
    await expectRowsSettled(page);
  });

  test("rows the row observer never reports are repaired on scroll settle, resize and visibility", async ({
    page,
  }) => {
    // Drop every per-row ResizeObserver entry while the flag is on, so a row's size can only
    // come from mount-time measurement or the transcript's own repair. This stands in for a
    // backgrounded or sleeping tab whose observers stop reporting. Rows sit in flow, so a row
    // that grows also grows the column holding the list; that column's entries go quiet too.
    await page.addInitScript(() => {
      const flagged = window as Window & { __dropTranscriptRowResize?: boolean };
      const Native = window.ResizeObserver;
      window.ResizeObserver = class extends Native {
        constructor(callback: ResizeObserverCallback) {
          super((entries, observer) => {
            const kept = flagged.__dropTranscriptRowResize
              ? entries.filter(
                  (entry) =>
                    !(
                      entry.target instanceof HTMLElement &&
                      (entry.target.hasAttribute("data-transcript-index") ||
                        entry.target.querySelector(":scope > [data-transcript-items]") !== null)
                    ),
                )
              : entries;
            if (kept.length > 0) callback(kept, observer);
          });
        }
      };
    });
    await page.setViewportSize({ width: 1280, height: 1000 });
    await loginViaApi(page, seed);
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskAId}`);
    await expectPinnedToBottom(page);
    // Percentage padding resolves against the row's width, so a wider column makes every row
    // taller. Applied while rows still report, so the cached sizes start out right.
    await page.addStyleTag({
      content: "[data-transcript-index] { padding-bottom: 20% !important; }",
    });
    await page.waitForTimeout(500);
    await expectRowsSettled(page);
    await page.evaluate(() => {
      (window as Window & { __dropTranscriptRowResize?: boolean }).__dropTranscriptRowResize = true;
    });

    // a. Rows mounted mid-scroll skip mount-time measurement; the scroll settling repairs them.
    for (let i = 0; i < 8; i++) {
      await wheelUpOverTranscript(page, 600);
      await page.waitForTimeout(40);
    }
    await page.waitForTimeout(1_000);
    await expectRowsSettled(page);

    // b. The column widens (1280 is below the capped reading column) and every row grows
    //    without reporting it.
    await page.setViewportSize({ width: 1920, height: 1000 });
    await page.waitForTimeout(500);
    await expectRowsSettled(page);

    // c. Every row grows while nothing resizes; the tab becoming visible repairs them.
    await page.addStyleTag({
      content: "[data-transcript-index] { padding-top: 80px !important; }",
    });
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expectRowsSettled(page);

    // d. Catch-up lands after the tab became visible and changes a row in place: a second
    //    streamed delta of the same response folds into the first one's row, so no row is
    //    added, no end-anchor scroll runs, and only the commit itself can repair the growth.
    //    The first delta's append, and step c's scroll adjustment, settle first.
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      projectBaseURL(),
      cookies.map((c) => `${c.name}=${c.value}`).join("; "),
    );
    const items = page.locator("[data-transcript-items]");
    const itemCount = async () => Number(await items.getAttribute("data-transcript-items"));
    const responseId = Date.now() % 1_000_000_000;
    const injectDelta = (delta: string) =>
      client.e2e.injectAgentResponseDelta.mutate({
        projectId,
        taskId: taskAId,
        responseId,
        delta,
      });
    const countBefore = await itemCount();
    await injectDelta("Catch-up before visibility");
    await expect.poll(itemCount, { timeout: 30_000 }).toBe(countBefore + 1);
    await page.waitForTimeout(1_500);
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.addStyleTag({
      content: "[data-transcript-index] { padding-top: 160px !important; }",
    });
    // Nothing has repaired the growth yet.
    await page.waitForTimeout(500);
    expect(await rowSizeDrift(page)).not.toEqual([]);
    await injectDelta(" and after it.");
    // Live delivery can take a while; the stale size stands until the commit lands.
    await expectRowsSettled(page, 30_000);
    // Folded, not appended: the repair came from the commit, not from an end-anchor scroll.
    expect(await itemCount()).toBe(countBefore + 1);
    expect((await scrollState(page))?.fromBottom ?? 0).toBeGreaterThan(300);
  });

  test("prose disclosure and focused controls survive window exit and reentry", async ({
    page,
  }) => {
    await loginViaApi(page, seed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      projectBaseURL(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    const body = Array.from({ length: 30 }, (_, i) => `Window disclosure paragraph ${i}.`).join(
      "\n\n",
    );
    await client.e2e.injectSystemInput.mutate({
      projectId,
      taskId: taskAId,
      kind: "assignment",
      text: body,
      body,
      senderWire: "coordinator",
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskAId}`);
    await expectPinnedToBottom(page);
    await expectCoordinatorFilter(page);
    const row = page
      .getByTestId("directed-message")
      .filter({ hasText: "Window disclosure paragraph 0." });
    const more = row.getByRole("button", { name: "Read more", exact: true });
    await more.click();
    const less = row.getByRole("button", { name: "Read less", exact: true });
    await expect(less).toHaveAttribute("aria-expanded", "true");
    await less.focus();
    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    await viewport.evaluate((element) => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000, bubbles: true }));
      element.scrollTop = 0;
    });
    await expect(less).toBeFocused();
    await viewport.focus();
    await expect(row).toHaveCount(0);
    await viewport.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(less).toHaveAttribute("aria-expanded", "true");
    await viewport.focus();
    await row.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await page.waitForTimeout(100);
    await viewport.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(row).toHaveCount(1);
    expect(await page.evaluate(() => document.getSelection()?.toString())).toContain(
      "Window disclosure paragraph",
    );
    await page.evaluate(() => {
      document.getSelection()?.removeAllRanges();
    });
    await expect(row).toHaveCount(0);
    await viewport.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await less.click();
    await expect(more).toHaveAttribute("aria-expanded", "false");
  });

  test("late intrinsic image sizing follows the tail and preserves an unpinned reader", async ({
    page,
  }) => {
    await loginViaApi(page, seed);
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskAId}`);
    await expectPinnedToBottom(page);
    const before = await scrollState(page);
    await page
      .locator(".chat-row")
      .last()
      .evaluate(async (row) => {
        const image = document.createElement("img");
        image.alt = "Late transcript image";
        row.appendChild(image);
        await new Promise<void>((resolve) => {
          image.onload = () => {
            resolve();
          };
          image.src =
            'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="120" height="600"><rect width="120" height="600" fill="gray"/></svg>';
        });
      });
    await expect
      .poll(async () => (await scrollState(page))?.scrollHeight ?? 0)
      .toBeGreaterThan((before?.scrollHeight ?? 0) + 300);
    await expectPinnedToBottom(page);
    await wheelUpOverTranscript(page, 1000);
    await expect.poll(async () => (await scrollState(page))?.fromBottom ?? 0).toBeGreaterThan(300);
    const anchor = await page.locator("[data-transcript-index]").evaluateAll((rows) => {
      const row = rows.find(
        (element) =>
          element.getBoundingClientRect().top >= 0 &&
          element.getBoundingClientRect().top < innerHeight / 2,
      );
      if (!row) throw new Error("Reader anchor missing");
      return {
        index: row.getAttribute("data-transcript-index"),
        top: row.getBoundingClientRect().top,
      };
    });
    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    await page
      .locator("[data-transcript-index]")
      .first()
      .evaluate((row) => {
        const growing = document.createElement("div");
        growing.style.height = "250px";
        row.appendChild(growing);
      });
    await expect
      .poll(async () => {
        const row = page.locator(`[data-transcript-index="${anchor.index}"]`);
        return Math.abs(
          (await row.evaluate((element) => element.getBoundingClientRect().top)) - anchor.top,
        );
      })
      .toBeLessThan(4);
    expect(
      await viewport.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
      ),
    ).toBeGreaterThan(300);
  });

  test.describe("mobile top bar", () => {
    test.use({ viewport: { width: 390, height: 844 } });

    test("tapping the task label jumps to the top, tapping again to the bottom", async ({
      page,
    }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/task/${taskAId}`);
      await expectPinnedToBottom(page);

      const toggle = page.getByTestId("topbar-chat-scroll-toggle");
      await expect(toggle).toBeVisible({ timeout: 15_000 });

      await toggle.click();
      await expect
        .poll(async () => (await scrollState(page))?.top ?? Number.NaN, { timeout: 10_000 })
        .toBeLessThanOrEqual(2);

      await toggle.click();
      await expect
        .poll(async () => (await scrollState(page))?.fromBottom ?? Number.NaN, { timeout: 10_000 })
        .toBeLessThanOrEqual(BOTTOM_SLACK);
    });
  });
  test("session expansion and collapse preserve the divider anchor", async ({ page }) => {
    await loginViaApi(page, seed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      projectBaseURL(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    await client.task.resetConversation.mutate({ projectId, taskId: taskBId });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskBId}`);
    const divider = page.getByRole("button", { name: "Session cleared" });
    await expect(divider).toBeVisible();
    await expectCoordinatorFilter(page);
    await page.waitForTimeout(2000);
    const before = await divider.evaluate((element) => element.getBoundingClientRect().top);
    await divider.click();
    await expect(divider).toHaveAttribute("aria-expanded", "true");
    await expect
      .poll(async () =>
        Math.abs(
          (await divider.evaluate((element) => element.getBoundingClientRect().top)) - before,
        ),
      )
      .toBeLessThan(4);
    expect(await page.locator("[data-transcript-index]").count()).toBeLessThan(100);
    await divider.click();
    await expect(divider).toHaveAttribute("aria-expanded", "false");
    await expect
      .poll(async () =>
        Math.abs(
          (await divider.evaluate((element) => element.getBoundingClientRect().top)) - before,
        ),
      )
      .toBeLessThan(4);
    await divider.click();
    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    await viewport.focus();
    await page.keyboard.press("Home");
    await viewport.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(page.locator(".chat-row").filter({ hasText: "Question 0" }).first()).toBeVisible();
  });
});
