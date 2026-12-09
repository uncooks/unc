import { renderedAbandonActionCredentials } from "./helpers/task-action";
import { sealForAccount } from "./helpers/sealed-secrets";
import { expect, test, type Page } from "@playwright/test";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { centreOf, stableCentre, touch } from "./helpers/touch";
import { createTrpcClient } from "./helpers/trpc-client";

/**
 * The sidebar's up-next group, driven the way a phone drives it.
 *
 * The gestures here go in through CDP rather than `dispatchEvent`, because the
 * three things worth proving are all native: that a long press lifts a row,
 * that a swipe which is NOT a long press scrolls the list instead, and that
 * neither one steals the drawer's edge swipe. A synthetic event proves none of
 * them — it never scrolls and never reaches `useEdgeDrawerGesture`.
 *
 * The mouse half of the file covers `useDndReorder`, which shares the same
 * gesture and lost its grip handles: with HTML5 drag-and-drop `page.mouse`
 * could not drive those lists at all.
 */

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

function uniqueSuffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

/** Load-tolerant window: one pglite worker shares the box with a prod build. */
const UI_TIMEOUT = 20_000;
/** Comfortably past `LONG_PRESS_MS` (400ms). */
const HOLD_MS = 600;
/**
 * Breath between a write and a reload.
 *
 * The client cache is persisted per query, around fetches — so the write's
 * settling refetch has to reach IndexedDB before the page goes away. Reload a
 * few milliseconds after the drop and the restored entry is one write behind
 * and (younger than the 10s `staleTime`) is not refetched. A person does not
 * reload inside the same tick; a test has to be told not to.
 */
const SETTLE_MS = 800;

let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
let client: ReturnType<typeof createTrpcClient>;
let projectId = "";
let secondProjectId = "";
let workflowId = "";
const tasks: { id: string; title: string }[] = [];

/**
 * Release a drag over the element `testId`.
 *
 * Rows stay where they are while one is carried, so the target is a fixed
 * point. No pause before lifting: a finger that crosses its target and releases
 * in the same frame is the case that catches a drop reading state React has
 * not rendered yet.
 */
async function releaseOn(
  page: Page,
  finger: {
    moveTo: (to: { x: number; y: number }, steps?: number) => Promise<void>;
    end: () => Promise<void>;
  },
  testId: string,
): Promise<void> {
  await page.waitForTimeout(200);
  await finger.moveTo(await centreOf(page, testId), 2);
  await finger.end();
}

/** Ids of the task rows rendered inside a group, top to bottom. */
async function rowsIn(page: Page, group: "upnext" | "unlabeled"): Promise<string[]> {
  return page
    .getByTestId(`sidebar-${group}-group-${projectId}`)
    .locator('[data-testid^="sidebar-task-link-"]')
    .evaluateAll((els) =>
      els.map((el) => (el.getAttribute("data-testid") ?? "").replace("sidebar-task-link-", "")),
    );
}

test.describe("Up next: touch drag and the drawer", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-upnexttouch-${unique}@example.com`,
      password: "password12345",
      handle: `pwupnexttouch-${unique}`,
      organizationHandle: `upnexttouch-e2e-org-${unique}`,
    });
  });

  test("setup: a project with a backlog, a second project", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/home`);
    const cookies = await page.context().cookies();
    client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));

    const makeProject = async (prefix: string) => {
      const project = await client.project.createForAccount.mutate({
        accountId: seed.organizationId,
        slug: `${prefix}-${uniqueSuffix()}`,
        repoUrl: "https://github.com/torvalds/linux",
        defaultBranch: "master",
        gitProvider: "github",
        gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
      });
      if (!project) throw new Error("Failed to create project");
      // Archive the onboarding Manager tasks so each project's rows are this fixture's alone.
      for (const onboarding of await client.task.list.query({
        projectId: project.id,
        kinds: ["manager"],
      }))
        await client.task.updateStatus.mutate({
          projectId: project.id,
          id: onboarding.id,
          ...(await renderedAbandonActionCredentials(client, project.id, onboarding.id)),
        });
      return project.id;
    };

    projectId = await makeProject("upnext-touch");
    secondProjectId = await makeProject("upnext-touch-b");

    const coordinator = await client.role.create.mutate({
      projectId,
      name: "Coordinator-E2E",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinator) throw new Error("Failed to create coordinator role");
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default-E2E",
      coordinatorRoleId: coordinator.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    workflowId = workflow.id;

    // Enough rows that the pane overflows a short viewport, which is what the
    // scroll case needs.
    for (let i = 1; i <= 12; i += 1) {
      const title = `Backlog row ${String(i)}`;
      const task = await client.task.create.mutate({
        projectId,
        workflowId,
        slug: `upnext-touch-${String(i)}-${uniqueSuffix()}`,
        title,
        content: title,
        requirePlanApproval: false,
        deliverable: "answer",
      });
      tasks.push({ id: task.id, title });
    }

    expect(tasks).toHaveLength(12);
  });

  // A wide viewport with a touchscreen: a tablet, and the case where the
  // sidebar is a sidebar rather than a drawer. The drawer's own gestures get
  // their own describe below.
  test.describe("with a finger", () => {
    test.use({ hasTouch: true, viewport: { width: 1280, height: 900 } });

    test("a long press drags a backlog row into up next, and it stays there", async ({ page }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
      await suppressToastPointerEvents(page);

      const first = tasks[0];
      if (!first) throw new Error("no seeded task");
      await expect(page.getByTestId(`sidebar-task-link-${first.id}`).first()).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      expect(await rowsIn(page, "upnext")).toEqual([]);

      const finger = await touch(page);
      await finger.start(await centreOf(page, `sidebar-task-link-${first.id}`));
      await finger.hold(HOLD_MS);

      // The dashed area only exists while a drag is in flight over an empty
      // group — so its presence is itself the proof that the press lifted the
      // row rather than doing nothing.
      const dropArea = page.getByTestId(`sidebar-upnext-drop-${projectId}`);
      await expect(dropArea).toBeVisible({ timeout: 5_000 });
      await page.waitForTimeout(300);
      await finger.moveTo(await centreOf(page, `sidebar-upnext-drop-${projectId}`));
      // The row stays in the backlog until the finger lifts.
      expect(await rowsIn(page, "unlabeled")).toContain(first.id);
      await releaseOn(page, finger, `sidebar-upnext-drop-${projectId}`);
      await finger.dispose();

      await expect
        .poll(async () => rowsIn(page, "upnext"), { timeout: UI_TIMEOUT })
        .toEqual([first.id]);

      // A drag that only moved the DOM — or one the client cache quietly
      // reverts on the next load — would pass everything above. The list moves
      // optimistically, so the server write may still be in flight here.
      await expect
        .poll(() => client.upNext.list.query({ projectId }), { timeout: UI_TIMEOUT })
        .toEqual({ taskIds: [first.id] });
      await page.waitForTimeout(SETTLE_MS);
      await page.reload();
      await expect
        .poll(async () => rowsIn(page, "upnext"), { timeout: UI_TIMEOUT })
        .toEqual([first.id]);
      // And it left the backlog.
      expect(await rowsIn(page, "unlabeled")).not.toContain(first.id);
    });

    test("a long press drags an up-next row back to the backlog", async ({ page }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });

      const [first, second] = tasks;
      if (!first || !second) throw new Error("no seeded tasks");
      // Both rows put in up next before the page loads, so this test is only
      // about the drag that follows. Written through the API rather than the
      // UI because the UI's only way in IS the drag: seeding it with one drag
      // to set up the next would make a failure ambiguous about which one broke.
      await client.upNext.add.mutate({ projectId, taskId: first.id });
      await client.upNext.add.mutate({ projectId, taskId: second.id });

      await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
      await suppressToastPointerEvents(page);
      await expect(page.getByTestId(`sidebar-task-link-${first.id}`).first()).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      // Newest first: #2 above #1.
      await expect
        .poll(async () => rowsIn(page, "upnext"), { timeout: UI_TIMEOUT })
        .toEqual([second.id, first.id]);

      // Out: onto a backlog row, which means the backlog group itself.
      const stayer = tasks[5];
      if (!stayer) throw new Error("no seeded task");
      const finger = await touch(page);
      await finger.start(await centreOf(page, `sidebar-task-link-${first.id}`));
      await finger.hold(HOLD_MS);
      await finger.moveTo(await centreOf(page, `sidebar-task-link-${stayer.id}`));
      await expect(page.getByTestId(`sidebar-unlabeled-group-${projectId}`)).toHaveClass(
        /dnd-group-drop/,
        { timeout: 10_000 },
      );
      // Nothing moves until the finger lifts.
      expect(await rowsIn(page, "upnext")).toEqual([second.id, first.id]);
      await releaseOn(page, finger, `sidebar-task-link-${stayer.id}`);
      await finger.dispose();

      await expect
        .poll(async () => rowsIn(page, "upnext"), { timeout: UI_TIMEOUT })
        .toEqual([second.id]);
      await expect
        .poll(() => client.upNext.list.query({ projectId }), {
          timeout: UI_TIMEOUT,
        })
        .toEqual({ taskIds: [second.id] });

      await page.waitForTimeout(SETTLE_MS);
      await page.reload();
      await expect
        .poll(async () => rowsIn(page, "upnext"), { timeout: UI_TIMEOUT })
        .toEqual([second.id]);
    });
  });

  // A phone: the sidebar is a drawer, and the drawer owns horizontal swipes.
  test.describe("on a phone", () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 600 } });

    /** The left drawer's panel, mounted only while it is open or animating. */
    const drawer = (page: Page) =>
      page.locator('[data-slot="mobile-drawer-content"].sidebar-drawer');

    /**
     * Edge-swipe the left drawer open. The gesture listener attaches after
     * hydration, and a swipe that lands before it does nothing, as it would for
     * a person; swipe again until one takes.
     */
    const swipeDrawerOpen = async (page: Page, finger: Awaited<ReturnType<typeof touch>>) => {
      await expect(async () => {
        await finger.start({ x: 4, y: 400 });
        await finger.moveTo({ x: 300, y: 400 }, 12);
        await finger.end();
        await expect(drawer(page)).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: UI_TIMEOUT });
    };

    test("an edge swipe still opens the drawer, and a plain swipe scrolls the list", async ({
      page,
    }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
      await suppressToastPointerEvents(page);
      await expect(drawer(page)).toHaveCount(0);

      const finger = await touch(page);
      await swipeDrawerOpen(page, finger);

      // Newest backlog row is at the visible top of the drawer.
      const first = tasks.at(-1);
      if (!first) throw new Error("no seeded task");
      await expect(page.getByTestId(`sidebar-task-link-${first.id}`).first()).toBeVisible({
        timeout: UI_TIMEOUT,
      });

      // A swipe that does not hold belongs to the scroller, not to a row.
      const before = await scrollTopOfList(page, first.id);
      const orderBefore = await rowsIn(page, "upnext");
      const from = await centreOf(page, `sidebar-task-link-${first.id}`);
      await finger.start(from);
      await finger.moveTo({ x: from.x, y: from.y - 220 }, 12);
      await finger.end();
      await finger.dispose();

      await expect
        .poll(async () => scrollTopOfList(page, first.id), { timeout: UI_TIMEOUT })
        .toBeGreaterThan(before);
      // And nothing was dragged anywhere: the group is exactly as it was.
      expect(await rowsIn(page, "upnext")).toEqual(orderBefore);
    });

    test("a sideways move while carrying a row leaves the drawer alone", async ({ page }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
      await suppressToastPointerEvents(page);

      const finger = await touch(page);
      await swipeDrawerOpen(page, finger);

      const carried = tasks[7];
      if (!carried) throw new Error("no seeded task");
      const from = await centreOf(page, `sidebar-task-link-${carried.id}`);
      await finger.start(from);
      await finger.hold(HOLD_MS);
      // `useEdgeDrawerGesture` picks `close-left` for ANY touch while the left
      // drawer is open, so this is the move that would drag it shut.
      await finger.moveTo({ x: from.x + 220, y: from.y }, 12);
      await expect(drawer(page)).toBeVisible();
      await finger.end();
      await finger.dispose();

      await expect(drawer(page)).toBeVisible({ timeout: 5_000 });
    });
  });

  // The other half of the change: `useDndReorder` runs on the same gesture, so
  // its lists reorder from a plain row drag with no grip to aim at.
  test.describe("with a mouse, and no grip handle", () => {
    test("project rows reorder by dragging the row itself", async ({ page }) => {
      const origin = projectBaseURL();
      // Tall enough that both project rows sit above the sidebar footer under
      // the first project's backlog.
      await page.setViewportSize({ width: 1280, height: 1000 });
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
      await suppressToastPointerEvents(page);

      const order = async () =>
        page
          .locator('[data-testid^="sidebar-project-link-"]:visible')
          .evaluateAll((els) =>
            els.map((el) =>
              (el.getAttribute("data-testid") ?? "").replace("sidebar-project-link-", ""),
            ),
          );

      await expect(page.getByTestId(`sidebar-project-link-${projectId}`).first()).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      // The first project's task rows arrive after its heading does, and every
      // row below them moves when they land. Nothing measured before that is
      // still where it was measured.
      await expect
        .poll(async () => (await rowsIn(page, "unlabeled")).length, { timeout: UI_TIMEOUT })
        .toBeGreaterThan(0);
      const before = await order();
      expect(before).toContain(projectId);
      expect(before).toContain(secondProjectId);
      const first = before[0];
      const second = before[1];
      if (!first || !second) throw new Error("expected two project rows");

      const box = async (id: string) =>
        stableCentre(page.getByTestId(`sidebar-project-link-${id}`).first(), id);
      const from = await box(second);
      const to = await box(first);
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 12 });
      await page.mouse.up();

      await expect.poll(order, { timeout: UI_TIMEOUT }).toEqual([second, first]);
      await page.waitForTimeout(SETTLE_MS);
      await page.reload();
      await expect.poll(order, { timeout: UI_TIMEOUT }).toEqual([second, first]);
    });
  });
});

/** `scrollTop` of the scroller that actually carries the sidebar's task rows. */
async function scrollTopOfList(page: Page, taskId: string): Promise<number> {
  return page.evaluate((id: string) => {
    const row = [...document.querySelectorAll(`[data-testid="sidebar-task-link-${id}"]`)].find(
      (candidate) => candidate.getBoundingClientRect().height > 0,
    );
    let el = row?.parentElement ?? null;
    while (el) {
      const style = getComputedStyle(el);
      if (
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        el.scrollHeight > el.clientHeight + 4
      ) {
        return el.scrollTop;
      }
      el = el.parentElement;
    }
    return -1;
  }, taskId);
}
