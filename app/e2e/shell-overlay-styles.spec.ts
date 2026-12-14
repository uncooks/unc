import { expect, test } from "@playwright/test";
import { seedCommandFixture } from "./helpers/command-fixture";

// String literals only these preloaded overlay modules hold (`preloadShellOverlays`).
const MARKERS = ["wireframe-editor", "diff-drawer-download-patch"] as const;

test.describe("Shell overlay preload", () => {
  test.describe.configure({ timeout: 90_000 });
  let fixture: Awaited<ReturnType<typeof seedCommandFixture>>;
  test.beforeAll(async ({ browser, request }, info) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    fixture = await seedCommandFixture(browser, request, info.project.use.baseURL ?? "");
  });
  test.afterAll(async () => {
    await fixture.runtime.close();
  });

  // A lazy chunk's CSS becomes a `<link precedence>` that holds React's root commit,
  // and every update during the hold restarts the task page render.
  test("fetches the overlay chunks without a stylesheet after first paint", async ({ page }) => {
    const fetched = new Set<string>();
    await page.route("**/_next/static/chunks/**", async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      for (const marker of MARKERS) if (body.includes(marker)) fetched.add(marker);
      await route.fulfill({ response, body });
    });
    const { task } = await fixture.createTask();
    await fixture.openTask(page, task.id);
    await expect.poll(() => fetched.size, { timeout: 30_000 }).toBe(MARKERS.length);
    await page.waitForLoadState("networkidle");
    const late = await page.evaluate(() => {
      const [navigation] = performance.getEntriesByType(
        "navigation",
      ) as PerformanceNavigationTiming[];
      const firstPaint = navigation?.domContentLoadedEventEnd ?? 0;
      return performance
        .getEntriesByType("resource")
        .filter((entry) => /\.css(?:\?|$)/.test(entry.name) && entry.startTime > firstPaint)
        .map((entry) => entry.name);
    });
    expect(late).toEqual([]);
  });
});
