import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { perfReportDir } from "./helpers/perf-report";

const EVENT_COUNT = Number(process.env.INTERACTION_PERF_EVENT_COUNT ?? 1000);
const LABEL = process.env.INTERACTION_PERF_LABEL ?? "baseline";
const EXPECT_OPTIMIZED = process.env.INTERACTION_PERF_EXPECT_OPTIMIZED === "1";

interface FrameProfile {
  frames: number;
  elapsedMs: number;
  meanFrameMs: number;
  p95FrameMs: number;
  maxFrameMs: number;
  longTasks: number[];
}

interface DisclosureProfile {
  syncMs: number;
  settledMs: number;
  chatTranscriptRenders: number;
  longTasks: number[];
}

async function profileSmallScroll(page: Page): Promise<FrameProfile> {
  return page.evaluate(async () => {
    const viewport = document.querySelector<HTMLElement>(
      '.chat-transcript-scroll [data-slot="scroll-area-viewport"]',
    );
    if (!viewport) throw new Error("Transcript viewport not found");

    const longTasks: number[] = [];
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) longTasks.push(entry.duration);
    });
    try {
      observer.observe({ type: "longtask" });
    } catch {
      // Frame timing remains available without the optional long-task entry type.
    }

    const frameTimes: number[] = [];
    let previous = performance.now();
    const started = previous;
    for (let frame = 0; frame < 60; frame += 1) {
      await new Promise<void>((resolve) => {
        requestAnimationFrame((now) => {
          frameTimes.push(now - previous);
          previous = now;
          viewport.scrollTop -= 2;
          resolve();
        });
      });
    }
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => {
        resolve();
      }),
    );
    observer.disconnect();

    const sorted = [...frameTimes].sort((a, b) => a - b);
    const p95Index = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    return {
      frames: frameTimes.length,
      elapsedMs: performance.now() - started,
      meanFrameMs: frameTimes.reduce((sum, value) => sum + value, 0) / frameTimes.length,
      p95FrameMs: sorted[p95Index] ?? 0,
      maxFrameMs: Math.max(...frameTimes),
      longTasks,
    };
  });
}

async function profileDisclosure(page: Page, ariaLabel: string): Promise<DisclosureProfile> {
  return page.evaluate(async (label) => {
    const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    if (!button) throw new Error(`${label} button not found`);

    const longTasks: number[] = [];
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) longTasks.push(entry.duration);
    });
    try {
      observer.observe({ type: "longtask" });
    } catch {
      // Synchronous and settled timings remain available without this entry type.
    }

    window.__uncInteractionPerf = { chatTranscriptRenders: 0 };
    const started = performance.now();
    button.click();
    const syncMs = performance.now() - started;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => {
        resolve();
      }),
    );
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => {
        resolve();
      }),
    );
    const settledMs = performance.now() - started;
    observer.disconnect();

    return {
      syncMs,
      settledMs,
      chatTranscriptRenders: window.__uncInteractionPerf.chatTranscriptRenders,
      longTasks,
    };
  }, ariaLabel);
}

test("records long task-chat scroll and disclosure interactions", async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  const base = testInfo.project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");

  const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}`;
  const seed = await seedAuthUserAndOrg(page.request, {
    email: `pw-chat-interaction-${unique}@example.com`,
    password: "password12345",
    handle: `pwchatinteraction-${unique}`,
    organizationHandle: `chat-interaction-e2e-org-${unique}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const cookies = await page.context().cookies();
  const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  const client = createTrpcClient(base, cookieHeader);

  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `chat-interaction-${unique}`,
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
    slug: `interaction-${unique}`,
    title: "Large interaction transcript",
    content: "Detailed task content for the disclosure profile.",
    deliverable: "answer",
    requirePlanApproval: false,
  });
  await client.task.update.mutate({
    projectId: project.id,
    taskId: task.id,
    brief: "Original task brief for the disclosure profile.",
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
  });

  await gotoResolved(page, `${base}/api/go/task/${task.id}`);
  await expect(page.locator(".chat-row").first()).toBeVisible({ timeout: 120_000 });
  await expect
    .poll(
      async () =>
        Number(await page.locator("[data-transcript-items]").getAttribute("data-transcript-items")),
      { timeout: 120_000 },
    )
    .toBeGreaterThan(100);
  await page.waitForTimeout(3_000);

  const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
  await expect(viewport).toHaveCount(1);
  const baseUiScrollbars = await page
    .locator('.chat-transcript-scroll [data-slot="scroll-area-scrollbar"]')
    .count();
  const smallScroll = await profileSmallScroll(page);
  await viewport.evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.getByRole("button", { name: "Expand description" }).scrollIntoViewIfNeeded();
  const expand = await profileDisclosure(page, "Expand description");
  const collapse = await profileDisclosure(page, "Collapse description");

  const report = {
    label: LABEL,
    recordedAt: new Date().toISOString(),
    fixture: { requestedRows: EVENT_COUNT, seededEvents: seeded.events },
    mountedRows: await page.locator(".chat-row").count(),
    baseUiScrollbars,
    smallScroll,
    disclosure: { expand, collapse },
    machine: {
      platform: `${process.platform}-${process.arch}`,
      cpu: os.cpus()[0]?.model ?? "unknown",
      cpuCount: os.cpus().length,
      totalMemBytes: os.totalmem(),
      node: process.version,
      browser: page.context().browser()?.version() ?? "unknown",
    },
  };

  const dir = perfReportDir(testInfo, process.env.INTERACTION_PERF_LABEL);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, `task-chat-interactions-${LABEL}.json`),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );
  testInfo.annotations.push({ type: "perf", description: JSON.stringify(report) });
  console.log(`[task-chat-interactions:${LABEL}] ${JSON.stringify(report)}`);

  expect(report.mountedRows).toBeGreaterThan(0);
  expect(report.mountedRows).toBeLessThan(100);
  expect(smallScroll.frames).toBe(60);
  if (EXPECT_OPTIMIZED) {
    expect(baseUiScrollbars).toBe(0);
    // Header disclosure updates its transcript header prop once.
    expect(expand.chatTranscriptRenders).toBeLessThanOrEqual(1);
    expect(collapse.chatTranscriptRenders).toBeLessThanOrEqual(1);
  }
});
