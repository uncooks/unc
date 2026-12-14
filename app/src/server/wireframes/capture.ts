import { chromium } from "playwright";
import { randomBytes } from "node:crypto";
import { metrics } from "@opentelemetry/api";
import type { Browser, BrowserContext } from "playwright";
import type { WireframeDocument } from "@/lib/wireframe/model";
import { canonicalizeWireframeDocument } from "@/server/engine/wireframes";
import { WIREFRAME_RENDERER_BUILD } from "@/server/engine/wireframe-source";
import {
  deleteWireframeCaptureRender,
  registerWireframeCaptureRender,
} from "@/server/wireframe-capture-registry";

export type WireframeCaptureFamily = "runtime" | "client";

export interface WireframeCaptureRequest {
  revisionId: string;
  jsonSha256: string;
  rendererBuild: string;
  family: WireframeCaptureFamily;
  accountId: string;
  hostProjectId: string;
  targetProjectId: string;
  capabilityId: string;
  document: WireframeDocument;
}

export type CaptureWireframePngInput = WireframeCaptureRequest;
export type WireframeCaptureService = (request: WireframeCaptureRequest) => Promise<Buffer>;

export { WIREFRAME_RENDERER_BUILD } from "@/server/engine/wireframe-source";

const CAPTURE_TIMEOUT_MS = 15_000;
const ADMISSION_TIMEOUT_MS = 2_000;
const MAX_CAPTURE_SLOTS = 2;
const MAX_FLIGHT_JOINERS = 32;
const GLOBAL_QUEUE_LIMIT = 8;
const ACCOUNT_QUEUE_LIMIT = 4;
const PROJECT_QUEUE_LIMIT = 2;

const FAMILY_LIMITS = {
  runtime: {
    global: { burst: 4, refillPerSecond: 1 },
    account: { burst: 3, refillPerSecond: 0.5 },
    project: { burst: 2, refillPerSecond: 0.25 },
  },
  client: {
    global: { burst: 2, refillPerSecond: 0.5 },
    account: { burst: 2, refillPerSecond: 0.25 },
    project: { burst: 2, refillPerSecond: 0.1 },
  },
} as const;

interface TokenBucket {
  tokens: number;
  lastRefillMs: number;
  burst: number;
  refillPerSecond: number;
}

interface CaptureJob {
  id: number;
  family: WireframeCaptureFamily;
  accountId: string;
  projectId: string;
  capabilityId: string;
  deadlineMs: number;
  run: () => Promise<Buffer>;
  resolve: (value: Buffer) => void;
  reject: (error: WireframeCaptureError) => void;
  deadlineTimer: ReturnType<typeof setTimeout>;
}

interface CaptureFlight {
  promise: Promise<Buffer>;
  joiners: number;
}

interface CaptureState {
  browser: Browser | null;
  browserLaunch: Promise<Browser> | null;
  flights: Map<string, CaptureFlight>;
  queue: CaptureJob[];
  active: number;
  activeAccounts: Map<string, number>;
  activeProjects: Map<string, number>;
  buckets: Map<string, TokenBucket>;
  familyCursor: number;
  lastAccount: Map<WireframeCaptureFamily, string>;
  lastProject: Map<string, string>;
  nextJobId: number;
  wakeTimer: ReturnType<typeof setTimeout> | null;
  pumping: boolean;
  monotonicMs: () => number;
  rendererForTests: ((document: WireframeDocument) => Promise<Buffer>) | null;
}

interface WireframeCaptureGlobal {
  __uncWireframeCaptureState?: CaptureState;
  __wireframeCaptureService?: WireframeCaptureService;
}

const captureGlobal = globalThis as typeof globalThis & WireframeCaptureGlobal;
const meter = metrics.getMeter("unc-control-plane");
const admittedCounter = meter.createCounter("wireframe.capture.admitted");
const refusedCounter = meter.createCounter("wireframe.capture.refused");
const waitHistogram = meter.createHistogram("wireframe.capture.admission_wait_ms");

function newState(): CaptureState {
  return {
    browser: null,
    browserLaunch: null,
    flights: new Map(),
    queue: [],
    active: 0,
    activeAccounts: new Map(),
    activeProjects: new Map(),
    buckets: new Map(),
    familyCursor: 0,
    lastAccount: new Map(),
    lastProject: new Map(),
    nextJobId: 1,
    wakeTimer: null,
    pumping: false,
    monotonicMs: () => performance.now(),
    rendererForTests: null,
  };
}

function state(): CaptureState {
  captureGlobal.__uncWireframeCaptureState ??= newState();
  return captureGlobal.__uncWireframeCaptureState;
}

export class WireframeCaptureError extends Error {
  readonly statusCode: 429 | 503;

  constructor(
    message: string,
    readonly status: 429 | 503,
    readonly retryAfter: number,
    readonly reason = message,
  ) {
    super(message);
    this.name = "WireframeCaptureError";
    this.statusCode = status;
    this.retryAfter = Math.max(1, Math.min(5, Math.ceil(retryAfter)));
  }
}

function captureError(
  status: 429 | 503,
  retryAfter: number,
  reason: string,
): WireframeCaptureError {
  return new WireframeCaptureError(
    `Wireframe capture ${reason.replaceAll("_", " ")}`,
    status,
    retryAfter,
    reason,
  );
}

function increment(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function decrement(map: Map<string, number>, key: string): void {
  const next = (map.get(key) ?? 1) - 1;
  if (next > 0) map.set(key, next);
  else map.delete(key);
}

function bucketKey(
  family: WireframeCaptureFamily,
  scope: "global" | "account" | "project",
  id = "global",
): string {
  return `${family}:${scope}:${id}`;
}

function getBucket(
  family: WireframeCaptureFamily,
  scope: "global" | "account" | "project",
  id: string,
  now: number,
): TokenBucket {
  const captureState = state();
  const key = bucketKey(family, scope, id);
  let bucket = captureState.buckets.get(key);
  if (!bucket) {
    const limit = FAMILY_LIMITS[family][scope];
    bucket = {
      tokens: limit.burst,
      lastRefillMs: now,
      burst: limit.burst,
      refillPerSecond: limit.refillPerSecond,
    };
    captureState.buckets.set(key, bucket);
  }
  const elapsed = Math.max(0, now - bucket.lastRefillMs);
  bucket.tokens = Math.min(bucket.burst, bucket.tokens + (elapsed / 1000) * bucket.refillPerSecond);
  bucket.lastRefillMs = now;
  return bucket;
}

function jobBuckets(job: CaptureJob, now: number): TokenBucket[] {
  return [
    getBucket(job.family, "global", "global", now),
    getBucket(job.family, "account", job.accountId, now),
    getBucket(job.family, "project", job.projectId, now),
  ];
}

function canSpend(job: CaptureJob, now: number): boolean {
  return jobBuckets(job, now).every((bucket) => bucket.tokens >= 1);
}

function spend(job: CaptureJob, now: number): void {
  for (const bucket of jobBuckets(job, now)) bucket.tokens -= 1;
}

function millisUntilTokens(job: CaptureJob, now: number): number {
  return Math.max(
    ...jobBuckets(job, now).map((bucket) =>
      bucket.tokens >= 1 ? 0 : ((1 - bucket.tokens) / bucket.refillPerSecond) * 1000,
    ),
  );
}

const FAMILY_ORDER: WireframeCaptureFamily[] = ["runtime", "runtime", "client"];

function afterLast<T>(values: T[], last: T | undefined): T[] {
  if (last === undefined) return values;
  const index = values.indexOf(last);
  if (index < 0) return values;
  return [...values.slice(index + 1), ...values.slice(0, index + 1)];
}

function selectJob(now: number): CaptureJob | null {
  const captureState = state();
  let candidates = captureState.queue.filter((job) => canSpend(job, now));
  if (candidates.length === 0) return null;

  if (candidates.some((job) => !captureState.activeAccounts.has(job.accountId))) {
    candidates = candidates.filter((job) => !captureState.activeAccounts.has(job.accountId));
  }
  if (candidates.some((job) => !captureState.activeProjects.has(job.projectId))) {
    candidates = candidates.filter((job) => !captureState.activeProjects.has(job.projectId));
  }

  let selectedFamily: WireframeCaptureFamily | null = null;
  for (let offset = 0; offset < FAMILY_ORDER.length; offset++) {
    const index = (captureState.familyCursor + offset) % FAMILY_ORDER.length;
    const family = FAMILY_ORDER[index];
    if (!family) continue;
    if (candidates.some((job) => job.family === family)) {
      selectedFamily = family;
      captureState.familyCursor = (index + 1) % FAMILY_ORDER.length;
      break;
    }
  }
  if (!selectedFamily) return null;
  candidates = candidates.filter((job) => job.family === selectedFamily);

  const accounts = [...new Set(candidates.map((job) => job.accountId))];
  const selectedAccount = afterLast(accounts, captureState.lastAccount.get(selectedFamily))[0];
  if (!selectedAccount) return null;
  captureState.lastAccount.set(selectedFamily, selectedAccount);
  candidates = candidates.filter((job) => job.accountId === selectedAccount);

  const projectCursorKey = `${selectedFamily}:${selectedAccount}`;
  const projectsInAccount = [...new Set(candidates.map((job) => job.projectId))];
  const selectedProject = afterLast(
    projectsInAccount,
    captureState.lastProject.get(projectCursorKey),
  )[0];
  if (!selectedProject) return null;
  captureState.lastProject.set(projectCursorKey, selectedProject);
  return candidates.find((job) => job.projectId === selectedProject) ?? null;
}

function clearWakeTimer(): void {
  const captureState = state();
  if (captureState.wakeTimer) clearTimeout(captureState.wakeTimer);
  captureState.wakeTimer = null;
}

function scheduleWake(now: number): void {
  const captureState = state();
  clearWakeTimer();
  if (captureState.queue.length === 0 || captureState.active >= MAX_CAPTURE_SLOTS) return;
  const waitMs = Math.min(
    ...captureState.queue.map((job) =>
      Math.max(1, Math.min(job.deadlineMs - now, millisUntilTokens(job, now))),
    ),
  );
  captureState.wakeTimer = setTimeout(pump, waitMs);
  captureState.wakeTimer.unref();
}

function settleJob(job: CaptureJob): void {
  const captureState = state();
  captureState.active--;
  decrement(captureState.activeAccounts, job.accountId);
  decrement(captureState.activeProjects, job.projectId);
  pump();
}

function startJob(job: CaptureJob, now: number): void {
  const captureState = state();
  const index = captureState.queue.indexOf(job);
  if (index < 0) return;
  captureState.queue.splice(index, 1);
  clearTimeout(job.deadlineTimer);
  spend(job, now);
  captureState.active++;
  increment(captureState.activeAccounts, job.accountId);
  increment(captureState.activeProjects, job.projectId);
  admittedCounter.add(1, { family: job.family });
  waitHistogram.record(Math.max(0, ADMISSION_TIMEOUT_MS - (job.deadlineMs - now)), {
    family: job.family,
  });
  void job
    .run()
    .then(job.resolve, job.reject)
    .finally(() => {
      settleJob(job);
    });
}

function pump(): void {
  const captureState = state();
  if (captureState.pumping) return;
  captureState.pumping = true;
  try {
    clearWakeTimer();
    let now = captureState.monotonicMs();
    while (captureState.active < MAX_CAPTURE_SLOTS) {
      const job = selectJob(now);
      if (!job) break;
      startJob(job, now);
      now = captureState.monotonicMs();
    }
    scheduleWake(now);
  } finally {
    captureState.pumping = false;
  }
}

function refuse(job: CaptureJob, reason: string): void {
  const captureState = state();
  const index = captureState.queue.indexOf(job);
  if (index >= 0) captureState.queue.splice(index, 1);
  clearTimeout(job.deadlineTimer);
  refusedCounter.add(1, { family: job.family, reason });
  job.reject(captureError(429, 1, reason));
  pump();
}

function admit(input: CaptureWireframePngInput, run: () => Promise<Buffer>): Promise<Buffer> {
  const captureState = state();
  const accountQueued = captureState.queue.filter(
    (job) => job.accountId === input.accountId,
  ).length;
  const projectQueued = captureState.queue.filter(
    (job) => job.projectId === input.hostProjectId,
  ).length;
  if (
    captureState.queue.length >= GLOBAL_QUEUE_LIMIT ||
    accountQueued >= ACCOUNT_QUEUE_LIMIT ||
    projectQueued >= PROJECT_QUEUE_LIMIT
  ) {
    refusedCounter.add(1, { family: input.family, reason: "queue_full" });
    return Promise.reject(captureError(429, 1, "queue_full"));
  }

  return new Promise<Buffer>((resolve, reject) => {
    const deadlineMs = captureState.monotonicMs() + ADMISSION_TIMEOUT_MS;
    const job: CaptureJob = {
      id: captureState.nextJobId++,
      family: input.family,
      accountId: input.accountId,
      projectId: input.hostProjectId,
      capabilityId: input.capabilityId,
      deadlineMs,
      run,
      resolve,
      reject,
      deadlineTimer: setTimeout(() => {
        refuse(job, "admission_timeout");
      }, ADMISSION_TIMEOUT_MS),
    };
    job.deadlineTimer.unref();
    captureState.queue.push(job);
    pump();
  });
}

async function launchBrowser(): Promise<Browser> {
  const captureState = state();
  if (captureState.browser?.isConnected()) return captureState.browser;
  if (captureState.browserLaunch) return captureState.browserLaunch;
  captureState.browserLaunch = (async () => {
    const browser = await chromium.launch({
      headless: true,
      timeout: CAPTURE_TIMEOUT_MS,
      args: [
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-domain-reliability",
        "--disable-sync",
        "--no-first-run",
      ],
    });
    captureState.browser = browser;
    browser.on("disconnected", () => {
      if (captureState.browser === browser) captureState.browser = null;
    });
    return browser;
  })();
  try {
    return await captureState.browserLaunch;
  } catch (error) {
    captureState.browser = null;
    throw error;
  } finally {
    captureState.browserLaunch = null;
  }
}

async function discardBrowser(browser: Browser | null): Promise<void> {
  const captureState = state();
  if (browser && captureState.browser === browser) captureState.browser = null;
  if (browser) await browser.close().catch(() => undefined);
}

function isBrowserCrash(error: Error, browser: Browser | null): boolean {
  if (browser && !browser.isConnected()) return true;
  return /browser has been closed|browser closed|browser disconnected|target.*closed|crash/i.test(
    error.message,
  );
}

function captureOrigin(): string {
  const port = Number.parseInt(process.env.PORT ?? "3000", 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw captureError(503, 5, "invalid_internal_origin");
  }
  return `http://127.0.0.1:${String(port)}`;
}

async function captureAttempt(
  wireframeDocument: WireframeDocument,
  token: string,
  deadlineMs: number,
): Promise<Buffer> {
  const contextHolder: { current: BrowserContext | null } = { current: null };
  let browser: Browser | null = null;
  const timeoutHolder: { current: ReturnType<typeof setTimeout> | null } = { current: null };
  const remaining = Math.max(1, deadlineMs - performance.now());
  try {
    const operation = (async () => {
      browser = await launchBrowser();
      const root = wireframeDocument.elements.find(
        (element) => element.id === wireframeDocument.rootId,
      );
      if (!root) throw captureError(503, 1, "invalid_document_root");
      contextHolder.current = await browser.newContext({
        viewport: { width: root.w, height: root.h },
        deviceScaleFactor: 1,
        colorScheme: "light",
        locale: "en-US",
        timezoneId: "UTC",
        reducedMotion: "reduce",
        serviceWorkers: "block",
      });
      const origin = captureOrigin();
      await contextHolder.current.route("**/*", async (route) => {
        const url = route.request().url();
        if (url.startsWith(`${origin}/`) || url.startsWith("data:") || url.startsWith("blob:")) {
          await route.continue();
        } else {
          await route.abort("blockedbyclient");
        }
      });
      await contextHolder.current.routeWebSocket(/.*/, async (socket) => {
        await socket.close({ code: 1008, reason: "Wireframe capture blocks WebSockets" });
      });
      const page = await contextHolder.current.newPage();
      page.setDefaultTimeout(Math.max(1, deadlineMs - performance.now()));
      await page.goto(`${origin}/internal/wireframe-capture/${encodeURIComponent(token)}`, {
        waitUntil: "domcontentloaded",
        timeout: Math.max(1, deadlineMs - performance.now()),
      });
      const locator = page.locator('[data-wireframe-capture-root][data-wireframe-ready="true"]');
      await locator.waitFor({
        state: "visible",
        timeout: Math.max(1, deadlineMs - performance.now()),
      });
      const fontReady = await page.evaluate(async () => {
        const loaded = await document.fonts.load('13px "Inter Wireframe"', "Inter");
        await document.fonts.ready;
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve();
            });
          });
        });
        return loaded.length > 0 && document.fonts.check('13px "Inter Wireframe"');
      });
      if (!fontReady) throw captureError(503, 1, "font_unavailable");
      const box = await locator.boundingBox();
      if (!box || box.width !== root.w || box.height !== root.h) {
        throw captureError(503, 1, "capture_size_mismatch");
      }
      return locator.screenshot({
        type: "png",
        animations: "disabled",
        timeout: Math.max(1, deadlineMs - performance.now()),
      });
    })();
    const timedOut = new Promise<Buffer>((_resolve, reject) => {
      timeoutHolder.current = setTimeout(() => {
        void contextHolder.current?.close().catch(() => undefined);
        reject(captureError(503, 1, "capture_timeout"));
      }, remaining);
      timeoutHolder.current.unref();
    });
    return await Promise.race([operation, timedOut]);
  } finally {
    if (timeoutHolder.current) clearTimeout(timeoutHolder.current);
    await contextHolder.current?.close().catch(() => undefined);
  }
}

async function renderWireframe(document: WireframeDocument): Promise<Buffer> {
  const token = randomBytes(32).toString("base64url");
  const deadlineMs = performance.now() + CAPTURE_TIMEOUT_MS;
  registerWireframeCaptureRender(token, {
    document,
    expiresAt: Date.now() + CAPTURE_TIMEOUT_MS + 5_000,
  });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      let browser: Browser | null = null;
      try {
        browser = state().browser;
        return await captureAttempt(document, token, deadlineMs);
      } catch (error) {
        const normalized =
          error instanceof Error ? error : new Error("Unknown wireframe capture failure");
        browser = state().browser ?? browser;
        if (attempt === 0 && isBrowserCrash(normalized, browser)) {
          await discardBrowser(browser);
          continue;
        }
        if (error instanceof WireframeCaptureError) throw error;
        throw captureError(503, 2, "browser_unavailable");
      }
    }
    throw captureError(503, 2, "browser_unavailable");
  } finally {
    deleteWireframeCaptureRender(token);
  }
}

function loadExactDocument(input: CaptureWireframePngInput): WireframeDocument {
  const canonical = canonicalizeWireframeDocument(input.document);
  if (canonical.contentHash !== input.jsonSha256) {
    throw captureError(503, 1, "revision_mismatch");
  }
  return canonical.document;
}

/**
 * Capture an already-authorized exact wireframe revision. Source routes must
 * complete their live authority checks before calling this function.
 */
export async function captureWireframePng(input: CaptureWireframePngInput): Promise<Buffer> {
  const override = captureGlobal.__wireframeCaptureService;
  if (override) return override(input);
  if (input.rendererBuild !== WIREFRAME_RENDERER_BUILD) {
    throw captureError(503, 1, "renderer_build_mismatch");
  }
  const document = loadExactDocument(input);
  const flightKey = `${input.revisionId}:${input.jsonSha256}:${input.rendererBuild}`;
  const captureState = state();
  const existing = captureState.flights.get(flightKey);
  if (existing) {
    if (existing.joiners >= MAX_FLIGHT_JOINERS) {
      refusedCounter.add(1, { family: input.family, reason: "flight_full" });
      throw captureError(429, 1, "flight_full");
    }
    existing.joiners++;
    return existing.promise;
  }

  const promise = admit(input, () => {
    const renderer = captureState.rendererForTests;
    return renderer ? renderer(document) : renderWireframe(document);
  });
  captureState.flights.set(flightKey, { promise, joiners: 0 });
  void promise
    .finally(() => {
      if (captureState.flights.get(flightKey)?.promise === promise) {
        captureState.flights.delete(flightKey);
      }
    })
    .catch(() => undefined);
  return promise;
}

/** Production startup probe. A healthy app image can launch its pinned browser. */
export async function assertWireframeCaptureBrowserReady(): Promise<void> {
  await launchBrowser();
}

/** Replace Chromium at the capture seam in bounded scheduler tests. */
export function setWireframeCaptureRendererForTests(
  renderer: ((document: WireframeDocument) => Promise<Buffer>) | null,
): void {
  state().rendererForTests = renderer;
}

/** Clear process-local flights, queues, budgets, and the browser between tests. */
export async function resetWireframeCaptureForTests(): Promise<void> {
  const previous = state();
  clearWakeTimer();
  for (const job of previous.queue) {
    clearTimeout(job.deadlineTimer);
    job.reject(captureError(503, 1, "test_reset"));
  }
  previous.queue.length = 0;
  await discardBrowser(previous.browser);
  captureGlobal.__wireframeCaptureService = undefined;
  captureGlobal.__uncWireframeCaptureState = newState();
}
