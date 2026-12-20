import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { perfReportDir } from "./helpers/perf-report";

/**
 * The repeatable before/after measurement for "large transcripts are slow on
 * initial load". Seeds ~1000 transcript rows, opens the task page in
 * the production build the e2e project already builds, and records what
 * the original Firefox profile reported: time to the largest paint, main-thread
 * blocking, heap, and how many rows / Milkdown editors the page actually
 * mounted.
 *
 * Run it BEFORE the change with `PERF_LABEL=baseline` and after with
 * `PERF_LABEL=after`; both land in `e2e/perf/transcript-<label>.json`, stamped
 * with the machine, because absolute LCP/heap numbers only compare to
 * themselves on one box. Without `PERF_LABEL` the report goes to the test's
 * output directory.
 *
 * Kept out of the assertion business except for the two facts the task is
 * about: the transcript rendered at all, and read-only bubbles instantiate no
 * Milkdown. Timings are recorded, never asserted — a threshold on a shared CI
 * box is a flake generator, and the report is the deliverable.
 */

const EVENT_COUNT = Number(process.env.PERF_EVENT_COUNT ?? 1000);
const LABEL = process.env.PERF_LABEL ?? "baseline";
const TAIL = "Transcript performance newest content";
/** Set once the static renderer has landed — see step 5 of the plan. */
const EXPECT_NO_READONLY_MILKDOWN = process.env.PERF_EXPECT_NO_MILKDOWN === "1";

/** Collected in the page by the init script below and read back after load. */
interface PerfBag {
  lcp: number | null;
  /** What the largest paint actually WAS — the number alone cannot be compared
   *  across a change that alters which element is largest. */
  lcpElement: string | null;
  lcpSize: number | null;
  longTasks: number[];
  switchTiming?: {
    start: number;
    firstFrameMs: number;
    contentFrameMs: number;
    largestFrameGapMs: number;
    zeroDelayTimers: number;
    pendingAtFirstFrame: boolean;
  };
}
type WindowWithPerf = Window & typeof globalThis & { __perf?: PerfBag };

interface PerfSample {
  /** ms from navigation start to the largest contentful paint. */
  lcpMs: number | null;
  /** Which element that paint was, and its area — see `PerfBag`. */
  lcpElement: string | null;
  lcpSize: number | null;
  firstContentfulPaintMs: number | null;
  /** Longest single main-thread task, i.e. the profile's "12.95 s task". */
  longestTaskMs: number;
  /** Total blocking time above the 50ms long-task threshold. */
  totalLongTaskMs: number;
  longTaskCount: number;
  domContentLoadedMs: number | null;
  loadEventMs: number | null;
  /** Transcript rows mounted in the DOM. */
  transcriptRows: number;
  /** Live ProseMirror instances — one per Milkdown editor. */
  milkdownInstances: number;
  /** Editable ones, i.e. the composer. */
  editableMilkdownInstances: number;
  jsHeapUsedBytes: number | null;
  jsHeapTotalBytes: number | null;
}

/**
 * Buffers must exist before the page's own JS runs, so the observers are
 * installed as an init script rather than evaluated after `goto`. `buffered`
 * alone would not cover long tasks: they are only delivered to an observer that
 * was already registered.
 */
async function installPerfObservers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const bag: PerfBag = { lcp: null, lcpElement: null, lcpSize: null, longTasks: [] };
    (window as WindowWithPerf).__perf = bag;
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const lcp = entry as LargestContentfulPaint;
          bag.lcp = lcp.startTime;
          bag.lcpSize = lcp.size;
          const el = lcp.element;
          bag.lcpElement = el
            ? `${el.tagName.toLowerCase()}.${el.className.split(" ").slice(0, 3).join(".")}: ${el.textContent.trim().slice(0, 60)}`
            : null;
        }
      }).observe({ type: "largest-contentful-paint", buffered: true });
    } catch {
      /* unsupported */
    }
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) bag.longTasks.push(entry.duration);
      }).observe({ type: "longtask", buffered: true });
    } catch {
      /* unsupported */
    }
  });
}

async function collectSample(page: Page): Promise<PerfSample> {
  const cdp =
    page.context().browser()?.browserType().name() === "chromium"
      ? await page.context().newCDPSession(page)
      : null;
  await cdp?.send("Performance.enable");
  const metrics = await cdp?.send("Performance.getMetrics");
  const metric = (name: string): number | null =>
    metrics?.metrics.find((m) => m.name === name)?.value ?? null;

  const fromPage = await page.evaluate(() => {
    const bag = (window as WindowWithPerf).__perf;
    const nav = performance.getEntriesByType("navigation")[0] as
      | PerformanceNavigationTiming
      | undefined;
    const fcp = performance
      .getEntriesByType("paint")
      .find((e) => e.name === "first-contentful-paint");
    const longTasks = bag?.longTasks ?? [];
    const editors = [...document.querySelectorAll(".ProseMirror")];
    return {
      lcpMs: bag?.lcp ?? null,
      lcpElement: bag?.lcpElement ?? null,
      lcpSize: bag?.lcpSize ?? null,
      firstContentfulPaintMs: fcp ? fcp.startTime : null,
      longestTaskMs: longTasks.length > 0 ? Math.max(...longTasks) : 0,
      totalLongTaskMs: longTasks.reduce((a, b) => a + b, 0),
      longTaskCount: longTasks.length,
      domContentLoadedMs: nav ? nav.domContentLoadedEventEnd : null,
      loadEventMs: nav ? nav.loadEventEnd : null,
      transcriptRows: document.querySelectorAll(".chat-row").length,
      milkdownInstances: editors.length,
      editableMilkdownInstances: editors.filter((e) => e.getAttribute("contenteditable") === "true")
        .length,
    };
  });

  await cdp?.detach();
  return {
    ...fromPage,
    jsHeapUsedBytes: metric("JSHeapUsedSize"),
    jsHeapTotalBytes: metric("JSHeapTotalSize"),
  };
}

test.describe("Large transcript initial-load profile", () => {
  // The baseline this exists to measure is ~18.5s to LCP on top of seeding
  // ~1000 events; the project-wide 30s budget is not enough for either half.
  test.setTimeout(300_000);

  test("records LCP / main-thread / heap / mounted-row + editor counts", async ({
    page,
  }, testInfo) => {
    const base = testInfo.project.use.baseURL;
    if (!base) throw new Error("Playwright baseURL is not set");

    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}`;
    const seed = await seedAuthUserAndOrg(page.request, {
      email: `pw-transcript-perf-${unique}@example.com`,
      password: "password12345",
      handle: `pwtranscriptperf-${unique}`,
      organizationHandle: `transcript-perf-e2e-org-${unique}`,
    });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(base, cookieHeader);

    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `transcript-perf-${unique}`,
    });
    if (!project) throw new Error("Failed to create project");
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
    const task = await client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      slug: `perf-${unique}`,
      title: "Large transcript",
      content: "Fixture for the transcript initial-load profile.",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    const other = await client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      slug: `other-${unique}`,
      title: "Navigation origin",
      content: "Navigation origin body",
      deliverable: "answer",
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
    const seeded = await client.e2e.seedLargeTranscript.mutate({
      projectId: project.id,
      taskId: task.id,
      agentId,
      count: EVENT_COUNT,
      pendingText: TAIL,
    });

    await installPerfObservers(page);
    const startedAt = Date.now();
    await gotoResolved(page, `${base}/api/go/task/${task.id}`);
    await expect(page.getByText(TAIL, { exact: true })).toBeVisible({ timeout: 120_000 });
    // Let the last catch-up frames commit before sampling, so the counts
    // describe a settled page rather than a mid-replay one.
    await page.waitForTimeout(3_000);
    const wallClockMs = Date.now() - startedAt;

    const sample = await collectSample(page);
    const targetPath = new URL(page.url()).pathname;
    const warmSwitches = [];
    const rscRequests: string[] = [];
    page.on("request", (request) => {
      if (request.headers().rsc === "1" && !request.headers()["next-router-prefetch"])
        rscRequests.push(request.url());
    });
    await page.evaluate(
      ({ taskId, targetPath, tail }) => {
        const bag = (window as WindowWithPerf).__perf;
        if (!bag) throw new Error("Performance observer missing");
        const originalTimeout = window.setTimeout.bind(window);
        window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: string[]) => {
          if (bag.switchTiming && !bag.switchTiming.contentFrameMs && (timeout ?? 0) === 0)
            bag.switchTiming.zeroDelayTimers++;
          return originalTimeout(handler, timeout, ...args);
        }) as typeof window.setTimeout;
        document.addEventListener(
          "click",
          (event) => {
            if (
              !(event.target instanceof Element) ||
              !event.target.closest(`[data-testid="sidebar-task-link-${taskId}"]`)
            )
              return;
            if (!event.isTrusted)
              throw new Error("Performance measurement requires a trusted click");
            bag.longTasks = [];
            const timing: NonNullable<PerfBag["switchTiming"]> = {
              start: performance.now(),
              firstFrameMs: 0,
              contentFrameMs: 0,
              largestFrameGapMs: 0,
              zeroDelayTimers: 0,
              pendingAtFirstFrame: false,
            };
            bag.switchTiming = timing;
            let previous = timing.start;
            const frame = () => {
              const now = performance.now();
              timing.largestFrameGapMs = Math.max(timing.largestFrameGapMs, now - previous);
              previous = now;
              if (!timing.firstFrameMs) {
                timing.firstFrameMs = now - timing.start;
                timing.pendingAtFirstFrame =
                  document.querySelector(
                    `[data-testid="sidebar-task-link-${taskId}"] [aria-label="Loading"]`,
                  ) !== null;
              }
              const rows = [...document.querySelectorAll(".chat-row")].slice(-10);
              const newest = rows.find((row) => row.textContent.includes(tail));
              const bounds = newest?.getBoundingClientRect();
              if (
                location.pathname === targetPath &&
                bounds &&
                bounds.top < innerHeight &&
                bounds.bottom > 0
              ) {
                requestAnimationFrame(() => {
                  timing.contentFrameMs = performance.now() - timing.start;
                });
              } else requestAnimationFrame(frame);
            };
            requestAnimationFrame(frame);
          },
          true,
        );
      },
      { taskId: task.id, targetPath, tail: TAIL },
    );
    // One warm-up switch followed by five measured trusted clicks.
    for (let attempt = 0; attempt < 6; attempt++) {
      await page.getByTestId(`sidebar-task-link-${other.id}`).click();
      await expect(page.getByRole("main").getByText("Navigation origin body")).toBeVisible();
      await page.waitForTimeout(300);
      await page.getByTestId(`sidebar-task-link-${task.id}`).click();
      await page.waitForFunction(() =>
        Boolean((window as WindowWithPerf).__perf?.switchTiming?.contentFrameMs),
      );
      await page.waitForTimeout(500);
      const timing = await page.evaluate(() => (window as WindowWithPerf).__perf?.switchTiming);
      if (!timing) throw new Error("Trusted click timing missing");
      const measured = await collectSample(page);
      const counts = await page.evaluate(() => ({
        logicalItems:
          Number(
            document
              .querySelector("[data-transcript-items]")
              ?.getAttribute("data-transcript-items"),
          ) || document.querySelectorAll(".chat-row").length,
        mountedItems:
          document.querySelectorAll("[data-transcript-index]").length ||
          document.querySelectorAll(".chat-row").length,
      }));
      if (attempt > 0)
        warmSwitches.push({
          ...timing,
          ...counts,
          longestTaskMs: measured.longestTaskMs,
          totalLongTaskMs: measured.totalLongTaskMs,
          transcriptRows: measured.transcriptRows,
        });
    }
    expect(rscRequests).toEqual([]);
    const report = {
      label: LABEL,
      recordedAt: new Date().toISOString(),
      fixture: { requestedRows: EVENT_COUNT, seededEvents: seeded.events },
      wallClockToSettledMs: wallClockMs,
      ...sample,
      warmSwitches,
      machine: {
        platform: `${process.platform}-${process.arch}`,
        cpu: os.cpus()[0]?.model ?? "unknown",
        cpuCount: os.cpus().length,
        totalMemBytes: os.totalmem(),
        node: process.version,
        browser: page.context().browser()?.version() ?? "unknown",
      },
    };

    const dir = perfReportDir(testInfo, process.env.PERF_LABEL);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(
        dir,
        `transcript-${LABEL}-${testInfo.project.name}-${testInfo.repeatEachIndex}.json`,
      ),
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    );
    testInfo.annotations.push({ type: "perf", description: JSON.stringify(report) });
    console.log(`[transcript-perf:${LABEL}] ${JSON.stringify(report)}`);

    // Sanity: the fixture actually rendered, so the timings above describe a
    // real transcript.
    expect(sample.transcriptRows).toBeGreaterThan(0);

    if (EXPECT_NO_READONLY_MILKDOWN) {
      // The task's first acceptance criterion: read-only bubbles instantiate no
      // Milkdown at all, so every remaining ProseMirror is an editable surface.
      expect(sample.milkdownInstances).toBe(sample.editableMilkdownInstances);
    }
  });
});
