import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { test, expect, type Page, type Browser } from "@playwright/test";
import { parseUserSignalJson } from "../src/lib/user-event-wire";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { perfReportDir } from "./helpers/perf-report";

/**
 * Style recalculation profile on a ~1000-row task chat. Each phase
 * runs under a Chrome trace and reports its `UpdateLayoutTree` events: count,
 * ms, element count, and the top invalidation reasons. A recalc whose element
 * count is close to `domSize` restyled the whole page.
 *
 * The banner phases go through the real notice path: a duplicate-git-email
 * notice is muted before load, re-raised over `/ws/user` by a dismissal with a
 * stale fingerprint, and closed with the band's own dismiss button.
 *
 * Run with `STYLE_PERF_LABEL=<label>`; the report lands in
 * `e2e/perf/style-recalc-<label>.json`. Without the variable it goes to the
 * test's output directory. Timings are recorded and never
 * asserted: they only compare against runs on the same machine.
 */
const EVENT_COUNT = Number(process.env.STYLE_PERF_EVENT_COUNT ?? 1000);
const LABEL = process.env.STYLE_PERF_LABEL ?? "baseline";

interface TraceEvent {
  name: string;
  ph: string;
  ts: number;
  dur?: number;
  tid: number;
  args?: {
    elementCount?: number;
    data?: { reason?: string; invalidationSet?: string; selectors?: { selector?: string }[] };
  };
}

interface PhaseReport {
  recalcs: number;
  totalMs: number;
  maxMs: number;
  totalElements: number;
  maxElements: number;
  /** Every recalc in trace order as `[ms, elementCount]`. */
  frames: [number, number][];
  /** Invalidation reasons / selectors, most frequent first. */
  invalidations: [string, number][];
}

const CATEGORIES = [
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.invalidationTracking",
];

function summarize(events: TraceEvent[]): PhaseReport {
  const recalcs: { dur: number; elements: number }[] = [];
  const open = new Map<number, TraceEvent>();
  for (const e of events) {
    if (e.name !== "UpdateLayoutTree" && e.name !== "RecalculateStyles") continue;
    if (e.ph === "X") {
      const el = e.args?.elementCount ?? 0;
      recalcs.push({ dur: (e.dur ?? 0) / 1000, elements: el });
    } else if (e.ph === "B") {
      open.set(e.tid, e);
    } else if (e.ph === "E") {
      const b = open.get(e.tid);
      if (!b) continue;
      open.delete(e.tid);
      const el = e.args?.elementCount ?? b.args?.elementCount ?? 0;
      recalcs.push({ dur: (e.ts - b.ts) / 1000, elements: el });
    }
  }
  const reasons = new Map<string, number>();
  for (const e of events) {
    if (!e.name.endsWith("InvalidationTracking")) continue;
    const data = e.args?.data ?? {};
    const selectors = (data.selectors ?? []).map((s) => s.selector ?? "").join(" | ");
    const key = `${e.name}: ${data.reason ?? data.invalidationSet ?? ""} ${selectors}`.trim();
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  }
  return {
    recalcs: recalcs.length,
    totalMs: Number(recalcs.reduce((a, r) => a + r.dur, 0).toFixed(2)),
    maxMs: Number(Math.max(0, ...recalcs.map((r) => r.dur)).toFixed(2)),
    totalElements: recalcs.reduce((a, r) => a + r.elements, 0),
    maxElements: Math.max(0, ...recalcs.map((r) => r.elements)),
    frames: recalcs.map((r) => [Number(r.dur.toFixed(2)), r.elements]),
    invalidations: [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15),
  };
}

/**
 * Samples, once per animation frame for `ms`, the notice well's height and the
 * fixed left sidebar's `top`. Intermediate values prove the band animated
 * rather than snapped. With `until`, sampling continues until the well and the
 * sidebar hold one value for 10 frames, non-zero for "open" and zero for
 * "closed", capped at 15s. A loaded host can deliver the `/ws/user` show push or
 * the dismiss exit after the window.
 */
async function sampleBand(
  page: Page,
  ms: number,
  until?: "open" | "closed",
): Promise<{ well: number[]; sidebarTop: number[] }> {
  return page.evaluate(
    async ({ duration, target }) => {
      const well: number[] = [];
      const sidebarTop: number[] = [];
      const start = performance.now();
      const settled = (values: number[]) => {
        const last = values.slice(-10);
        if (last.length < 10 || !last.every((value) => value === last[0])) return false;
        return target === "open" ? last[0] !== 0 : last[0] === 0;
      };
      while (
        performance.now() - start < duration ||
        (target !== null &&
          !(settled(well) && settled(sidebarTop)) &&
          performance.now() - start < 15_000)
      ) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => {
            resolve();
          }),
        );
        const w = document.querySelector(".notice-well");
        well.push(Math.round(w ? w.getBoundingClientRect().height : 0));
        const side = document.querySelector('[data-slot="sidebar-container"][data-side="left"]');
        sidebarTop.push(Math.round(side ? side.getBoundingClientRect().top : 0));
      }
      return { well, sidebarTop };
    },
    { duration: ms, target: until ?? null },
  );
}

function hasIntermediate(values: number[], from: number, to: number): boolean {
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  return values.some((v) => v > lo + 1 && v < hi - 1);
}

async function traced(
  browser: Browser,
  page: Page,
  run: () => Promise<void>,
): Promise<PhaseReport> {
  await browser.startTracing(page, { categories: CATEGORIES });
  await run();
  const buf = await browser.stopTracing();
  const parsed = JSON.parse(buf.toString("utf8")) as { traceEvents: TraceEvent[] };
  return summarize(parsed.traceEvents);
}

test("records style recalculation cost on a long task chat", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(300_000);
  const base = testInfo.project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");

  const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}`;
  const seed = await seedAuthUserAndOrg(page.request, {
    email: `pw-style-perf-${unique}@example.com`,
    password: "password12345",
    handle: `pwstyleperf-${unique}`,
    organizationHandle: `style-perf-e2e-org-${unique}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const cookies = await page.context().cookies();
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const client = createTrpcClient(base, cookieHeader);

  // The profile needs a shared project, not a connected forge or its notices.
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `style-perf-${unique}`,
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
    slug: `style-${unique}`,
    title: "Large transcript",
    content: "Fixture for the style recalculation profile.",
    deliverable: "answer",
    requirePlanApproval: false,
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
    count: EVENT_COUNT,
  });

  // A duplicate-git-email notice, muted before the page loads so the band starts
  // closed. `user.update` refuses to create the collision, so the peer is
  // seeded onto the viewer's address directly, as in notice-bar.spec.ts.
  const sharedGitEmail = `shared-${unique}@example.com`;
  const self = await client.user.getSelf.query();
  if (!self) throw new Error("No viewer");
  await client.user.update.mutate({ id: self.id, gitEmail: sharedGitEmail });
  const peer = await client.e2e.seedCollidingGitEmailMember.mutate({
    handle: `peer${unique}`,
    email: `peer-${unique}@example.com`,
    gitEmail: sharedGitEmail,
  });
  const noticeKey = `duplicateGitEmail:${seed.organizationId}:${sharedGitEmail}`;
  const muteNotice = async (fingerprint: string) =>
    client.user.dismissNotice.mutate({
      key: noticeKey,
      fingerprint,
      mutedUntil: new Date(Date.now() + 60 * 60_000),
    });
  await muteNotice(createHash("sha256").update(`${project.id}:${peer.userId}`).digest("hex"));

  // The server sends the initial notice frame after subscribing the user stream.
  let userStreamReady = false;
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname !== "/ws/user") return;
    socket.on("framereceived", ({ payload }) => {
      const signal = parseUserSignalJson(String(payload));
      if (signal?.type === "noticesChanged" && signal.accountId === seed.organizationId) {
        userStreamReady = true;
      }
    });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoResolved(page, `${base}/api/go/task/${task.id}`);
  await expect(page.locator(".chat-row").first()).toBeVisible({ timeout: 120_000 });
  // Every fourth seeded event is a tool call, hidden by concise mode.
  // The logical transcript stays complete while only its viewport is mounted.
  await expect(page.locator("[data-transcript-items]")).toHaveAttribute(
    "data-transcript-items",
    String(EVENT_COUNT - Math.floor(EVENT_COUNT / 4)),
    { timeout: 120_000 },
  );
  expect(await page.locator(".chat-row").count()).toBeLessThan(100);
  await expect.poll(() => userStreamReady, { message: "user stream subscribed" }).toBe(true);

  await expect(page.getByTestId("notice-bar")).toHaveCount(0);
  const domSize = await page.evaluate(() => document.getElementsByTagName("*").length);
  const phases: Record<string, PhaseReport> = {};

  phases.idle3s = await traced(browser, page, async () => {
    await page.waitForTimeout(3_000);
  });

  phases.scroll = await traced(browser, page, async () => {
    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    for (let i = 0; i < 20; i += 1) {
      await viewport.evaluate((el) => {
        el.scrollTop -= 120;
      });
      await page.waitForTimeout(16);
    }
  });

  phases.hoverSweep = await traced(browser, page, async () => {
    for (let y = 120; y < 820; y += 20) {
      await page.mouse.move(800, y);
      await page.waitForTimeout(16);
    }
  });

  phases.typing = await traced(browser, page, async () => {
    const editor = page.locator('.ProseMirror[contenteditable="true"]').last();
    await editor.click();
    await page.keyboard.type("hello style recalc", { delay: 30 });
  });

  // Show: a mute whose fingerprint no longer matches re-raises the notice, and
  // the push lands on `/ws/user` like any other notice change.
  let showSamples = { well: [] as number[], sidebarTop: [] as number[] };
  phases.bannerShow = await traced(browser, page, async () => {
    const sampling = sampleBand(page, 1_000, "open");
    await muteNotice("stale");
    showSamples = await sampling;
  });
  await expect(page.getByTestId("notice-bar")).toBeVisible();
  await expect(page.getByTestId("notice-bar")).toContainText(sharedGitEmail);
  const openWell = showSamples.well.at(-1) ?? 0;
  const openTop = showSamples.sidebarTop.at(-1) ?? 0;
  expect(openWell).toBeGreaterThan(40);
  expect(openTop).toBeGreaterThan(40);
  // One whole-page restyle takes about as long as the 200ms transition, so the
  // opening frames cannot show it in flight. Assert the transitions are set up
  // here; the hide samples below catch them running.
  const transitions = await page.evaluate(() => ({
    well: getComputedStyle(document.querySelector(".notice-well") ?? document.body)
      .transitionProperty,
    sidebar: getComputedStyle(
      document.querySelector('[data-slot="sidebar-container"][data-side="left"]') ?? document.body,
    ).transitionProperty,
  }));

  // Hide: the band's own dismiss button, which starts the exit on click.
  let hideSamples = { well: [] as number[], sidebarTop: [] as number[] };
  phases.bannerHide = await traced(browser, page, async () => {
    const sampling = sampleBand(page, 1_000, "closed");
    await page.getByTestId("notice-bar-dismiss").click();
    hideSamples = await sampling;
  });
  await expect(page.getByTestId("notice-bar")).toHaveCount(0);
  expect(hideSamples.sidebarTop.at(-1)).toBe(0);

  // Desktop has no visible trigger; the window-level shortcut is the toggle.
  // Blur first so the composer does not take Ctrl+B as "bold".
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
  });
  phases.sidebarToggle = await traced(browser, page, async () => {
    await page.keyboard.press("Control+b");
    await page.waitForTimeout(400);
    await page.keyboard.press("Control+b");
    await page.waitForTimeout(400);
  });

  phases.themeToggle = await traced(browser, page, async () => {
    await page.evaluate(() => {
      document.documentElement.classList.toggle("dark");
    });
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      document.documentElement.classList.toggle("dark");
    });
    await page.waitForTimeout(200);
  });

  const report = {
    label: LABEL,
    recordedAt: new Date().toISOString(),
    mountedRows: await page.locator(".chat-row").count(),
    domSize,
    band: { show: showSamples, hide: hideSamples },
    phases,
    browser: browser.version(),
  };
  const dir = perfReportDir(testInfo, process.env.STYLE_PERF_LABEL);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, `style-recalc-${LABEL}.json`),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );
  console.log(`[style-recalc:${LABEL}] ${JSON.stringify(report)}`);
  expect(report.mountedRows).toBeGreaterThan(0);
  expect(report.mountedRows).toBeLessThan(100);
  // Checked after the report is written, so a run against code without the
  // per-element transitions still records its numbers.
  expect(transitions.well).toContain("height");
  expect(transitions.sidebar).toContain("top");
  expect(hasIntermediate(hideSamples.sidebarTop, openTop, 0)).toBe(true);
  expect(hasIntermediate(hideSamples.well, openWell, 0)).toBe(true);
});
