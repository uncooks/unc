import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
  type Route,
  type WebSocket,
  type WebSocketRoute,
} from "@playwright/test";
import type { RuntimeCommandBody } from "../src/server/runtime/protocol";
import superjson from "superjson";
import { WS_KEEPALIVE_FRAME } from "../src/server/ws-heartbeat";
import {
  connectFakeRuntime,
  type FakeProviderOpResults,
  type FakeRuntime,
} from "./helpers/fake-runtime";
import { readTaskEventRows, writeClientCacheRows } from "./helpers/client-db";
import {
  clientCheckpoint,
  installClientWorkObserver,
  waitForClientCheckpoint,
} from "./helpers/client-checkpoint";
import { waitForCheckpointedTask } from "./helpers/cache-first";
import { loginViaApi, signInThroughForm, skipEmptyWelcome } from "./helpers/login";
import { sealForAccount } from "./helpers/sealed-secrets";
import { E2E_INSTANCE_ADMIN_EMAIL, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { openQuickCreate } from "./helpers/sidebar";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gateCommandProcedure } from "./helpers/command-outbox";
import { createTrpcClient } from "./helpers/trpc-client";
import { parseUserSignalJson } from "../tests/helpers/user-signals";
import { HISTORICAL_BRANCH_OPEN_DEADLINE_MS } from "../src/lib/historical-branch-open";

/**
 * Historical branch rows open only after a fresh server check of the
 * repository the branch was pushed to.
 *
 * Evidence sources, named in every test title:
 * - [real router]: the browser's own request reaches
 *   `task.resolveHistoricalBranchLink`, which answers from the database. This
 *   lane has no forge proof, so the real router always denies here.
 * - [simulated reply]: the same request is held by `page.route` and the test
 *   fulfills it. It stands in for a verified forge proof; the destination is a
 *   stand-in forge host served by `context.route`.
 * - [simulated close] / [simulated access signal]: a socket close or a
 *   `projectListChanged` publish with no real access change behind it.
 * - [simulated stall]: a held reply that never arrives in time, on the page's
 *   controlled clock.
 *
 * Repository evidence (task pinned to remote A, a succeeded push request with
 * its `branch-pushed` artifact, and the transcript event in its v35, SSH or
 * legacy shape) and the repository transitions come from the e2e-only
 * `e2e.historicalBranchFixture`. Each test owns its project and task.
 */

const BRANCH = "fix/retry+metrics";
const A = { repoUrl: "https://github.com/acme/api", forgeRepoId: "101" };
const SIBLING = { repoUrl: "https://github.com/acme/api-next", forgeRepoId: "202" };
/** What a stored v35 event carries: A's branch link as it was at push time. */
const STALE_URL = "https://github.com/acme/api/tree/fix/retry%2Bmetrics";
const FORGE = "https://forge.e2e.test";
const VERIFIED_URL = `${FORGE}/acme/api/tree/fix/retry%2Bmetrics`;
const RESOLVER = "task.resolveHistoricalBranchLink";
const DENIED = "Couldn't verify this branch";
const MOBILE = { width: 390, height: 844 };

type Client = ReturnType<typeof createTrpcClient>;
type PushEvent = "none" | "v35" | "ssh" | "legacy";
interface Seed {
  email: string;
  password: string;
  organizationId: string;
}

function baseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

test.beforeAll(async ({ browser, request }) => {
  if (!(await createTrpcClient(baseURL()).bootstrap.status.query()).isFirstRun) return;
  const admin = await seedAuthUserAndOrg(request, {
    email: E2E_INSTANCE_ADMIN_EMAIL,
    password: "history-instance-setup",
    handle: "history-instance-admin",
    organizationHandle: "history-instance-org",
  });
  const page = await browser.newPage({ baseURL: baseURL() });
  try {
    await loginViaApi(page, admin);
    await page.goto("/onboarding");
    await skipEmptyWelcome(page);
  } finally {
    await page.close();
  }
});

function uniqueSuffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

async function seedUser(request: Parameters<typeof seedAuthUserAndOrg>[0], label: string) {
  const unique = `${label}${uniqueSuffix()}`;
  return seedAuthUserAndOrg(request, {
    email: `pw-histbranch-${unique}@example.com`,
    password: "password12345",
    handle: `pwhistbranch-${unique}`,
    organizationHandle: `histbranch-org-${unique}`,
  });
}

interface Scenario {
  agentId: number;
  client: Client;
  projectId: string;
  workflowId: string;
  taskId: string;
  remoteId: string;
  runtime: FakeRuntime;
  reconnect: () => Promise<FakeRuntime>;
  push: (event: PushEvent, shaChar: string) => Promise<{ artifactId: string; eventId: string }>;
  fixture: Client["e2e"]["historicalBranchFixture"]["mutate"];
}

async function projectScenario(page: Page, seed: Seed, forge?: FakeProviderOpResults) {
  await loginViaApi(page, seed);
  const origin = baseURL();
  const cookieHeader = (await page.context().cookies())
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  const client = createTrpcClient(origin, cookieHeader);
  const unique = uniqueSuffix();
  const project = await client.e2e.seedRepositoryProject.mutate({
    accountId: seed.organizationId,
    slug: `histbranch-${unique}`,
    repo: { ...A, defaultBranch: "master", gitProvider: "github", gitToken: null },
  });
  const role = await client.role.create.mutate({
    projectId: project.id,
    name: "Coordinator",
    description: "Task coordinator",
    systemPrompt: "You coordinate tasks",
    agent: { type: "claude", model: "claude" },
  });
  if (!role) throw new Error("Failed to create coordinator role");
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
    slug: `task-histbranch-${unique}`,
    title: "Historical branch links",
    content: "Pushed branches from this task's history.",
    deliverable: "answer",
    requirePlanApproval: false,
  });
  await client.e2e.setTaskStatePreset.mutate({
    projectId: project.id,
    taskId: task.id,
    preset: "executing",
  });
  const created = await client.runtime.create.mutate({
    name: "history-" + unique,
    accountId: seed.organizationId,
  });
  const runtimeOptions = {
    created,
    ackCommands: true,
    ...(forge
      ? {
          capabilities: [
            "repository-bound-reads-v1",
            "repository-editor-reads-v1",
            "repository-bound-branches-v1",
          ],
          results: { ProviderOp: forge },
        }
      : {}),
  };
  const runtime = await connectFakeRuntime(client, origin, runtimeOptions);
  const incarnation = crypto.randomUUID();
  const agent = await client.e2e.injectAgent.mutate({
    projectId: project.id,
    taskId: task.id,
    roleId: role.id,
    wireName: "coordinator",
    state: "working",
    runtimeId: runtime.runtimeId,
    pid: 4242,
    turnIncarnationId: incarnation,
    seedLifecycle: true,
  });
  runtime.rememberAgentIdentity(String(agent.agentId), {
    executionGeneration: 0,
    spawnIncarnationId: incarnation,
    turnEpoch: 0,
  });
  const fixture = (input: Parameters<Scenario["fixture"]>[0]) =>
    client.e2e.historicalBranchFixture.mutate(input);
  return {
    client,
    project,
    task,
    workflow,
    agent,
    runtime,
    fixture,
    runtimeOptions,
    origin,
    incarnation,
    projectId: project.id,
    taskId: task.id,
  };
}

/** A fresh project and task, pinned to A, with a working coordinator. */
async function scenario(
  page: Page,
  seed: Seed,
  forge?: FakeProviderOpResults,
  converted = false,
): Promise<Scenario> {
  const {
    client,
    project,
    task,
    workflow,
    agent,
    runtime,
    fixture,
    runtimeOptions,
    origin,
    incarnation,
  } = await projectScenario(page, seed, forge);
  const pinned = await fixture({
    kind: "pin",
    saveBase: converted,
    projectId: project.id,
    taskId: task.id,
    repoUrl: A.repoUrl,
    gitProvider: "github",
    forgeRepoId: A.forgeRepoId,
    ...(forge ? { execution: { agentId: agent.agentId, branch: BRANCH } } : {}),
  });
  const remoteId = "remoteId" in pinned ? pinned.remoteId : undefined;
  if (!remoteId) throw new Error("pin returned no remote");
  return {
    client,
    agentId: agent.agentId,
    projectId: project.id,
    workflowId: workflow.id,
    taskId: task.id,
    remoteId,
    runtime,
    reconnect: async () => {
      const identity = { executionGeneration: 0, spawnIncarnationId: incarnation, turnEpoch: 0 };
      const agentId = String(agent.agentId);
      await runtime.close();
      await expect
        .poll(
          async () =>
            (await client.runtime.listForProject.query({ projectId: project.id })).find(
              (row) => row.id === runtime.runtimeId,
            )?.socketConnected,
        )
        .toBe(false);
      const replacement = await connectFakeRuntime(client, origin, {
        ...runtimeOptions,
        activeAgents: [{ agentId, ...identity, state: "working", pid: 4242 }],
      });
      replacement.rememberAgentIdentity(agentId, identity);
      return replacement;
    },
    fixture,
    push: async (event, shaChar) => {
      const pushed = await fixture({
        kind: "push",
        projectId: project.id,
        taskId: task.id,
        branch: BRANCH,
        sha: shaChar.repeat(40),
        origin: event === "ssh" ? "ssh" : "manual",
        event,
      });
      const artifactId = "artifactId" in pushed ? pushed.artifactId : undefined;
      if (!artifactId) throw new Error("push returned no artifact");
      return { artifactId, eventId: ("eventId" in pushed ? pushed.eventId : null) ?? "" };
    },
  };
}

/** What the resolver answered: a decoded result, or the tRPC error code. */
type ResolverReply =
  | { status: number; data: string | null }
  | { status: number; error: string }
  | { status: number; unreadableBody: string }
  | { status: null; missingResponse: string };

/** Every request to the resolver, as the browser sent it, with its reply. */
function captureResolver(page: Page, resolver = RESOLVER) {
  const calls: {
    path: string;
    batched: boolean;
    method: string;
    body: object | null;
    reply: Promise<ResolverReply>;
  }[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/trpc/")) return;
    const path = decodeURIComponent(url.pathname.slice("/api/trpc/".length));
    if (!path.split(",").includes(resolver)) return;
    const reply = request.response().then(
      async (response): Promise<ResolverReply> => {
        if (!response)
          return {
            status: null,
            missingResponse: request.failure()?.errorText ?? "No response received",
          };
        const status = response.status();
        try {
          const body = (await response.json()) as {
            result?: { data: Parameters<typeof superjson.deserialize>[0] };
            error?: Parameters<typeof superjson.deserialize>[0];
          };
          if (body.result)
            return { status, data: superjson.deserialize<string | null>(body.result.data) };
          const error = body.error
            ? superjson.deserialize<{ data?: { code?: string } }>(body.error)
            : null;
          return { status, error: error?.data?.code ?? "unknown" };
        } catch (error) {
          return { status, unreadableBody: String(error) };
        }
      },
      (error: Error): ResolverReply => ({ status: null, missingResponse: String(error) }),
    );
    calls.push({
      path,
      batched: url.searchParams.has("batch"),
      method: request.method(),
      body: request.postDataJSON() as object | null,
      reply,
    });
  });
  return calls;
}

/** The stand-in forge, plus any request toward A's real host (there must be none). */
async function forgeRoutes(context: BrowserContext) {
  const hits: { url: string; referer: string | undefined }[] = [];
  const stale: string[] = [];
  await context.route(`${FORGE}/**`, async (route) => {
    hits.push({ url: route.request().url(), referer: route.request().headers().referer });
    await route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>forge</title><p>branch</p>",
    });
  });
  await context.route("https://github.com/**", async (route) => {
    stale.push(route.request().url());
    await route.abort();
  });
  return { hits, stale };
}

/** [simulated reply] Holds every resolver request until the test answers it. */
async function holdResolver(page: Page) {
  const held: Route[] = [];
  let taken = 0;
  await page.route(`**/api/trpc/${RESOLVER}**`, (route) => {
    held.push(route);
  });
  return {
    held,
    next: async (): Promise<Route> => {
      await expect.poll(() => held.length, { timeout: 15_000 }).toBeGreaterThan(taken);
      const route = held[taken];
      taken += 1;
      if (!route) throw new Error("no held resolver request");
      return route;
    },
    answer: (route: Route, url: string) =>
      route
        .fulfill({ json: { result: { data: superjson.serialize(url) } } })
        .catch(() => undefined),
    refuse: (route: Route) =>
      route
        .fulfill({
          status: 403,
          json: {
            error: superjson.serialize({
              message: "Access withdrawn",
              code: -32003,
              data: { code: "FORBIDDEN", httpStatus: 403, path: RESOLVER },
            }),
          },
        })
        .catch(() => undefined),
  };
}

/** Pages the app opened: each reserved branch tab. */
function trackTabs(context: BrowserContext) {
  const tabs: Page[] = [];
  context.on("page", (tab) => {
    tabs.push(tab);
  });
  return tabs;
}

async function openTask(page: Page, taskId: string, mobile: boolean) {
  await page.goto(`${baseURL()}/api/go/task/${taskId}`);
  await suppressToastPointerEvents(page);
  if (mobile) await expect(page.getByRole("button", { name: "Open task panel" })).toBeVisible();
}

const sidebarBranch = (page: Page) => page.getByTestId("sidebar-historical-branch");
const transcriptBranch = (page: Page, eventId: string) =>
  page.locator(`[data-testid="transcript-historical-branch"][data-event-id="${eventId}"]`);

async function showSidebar(page: Page, mobile: boolean) {
  if (mobile) await page.getByRole("button", { name: "Open task panel", exact: true }).click();
  await expect(sidebarBranch(page)).toBeVisible();
}

/**
 * A tap on a touch-device tooltip trigger first reveals its tooltip and
 * swallows the click; the second tap activates the row.
 */
async function activate(row: Locator, mobile: boolean) {
  if (!mobile) {
    await row.click();
    return;
  }
  if ((await row.getAttribute("data-slot")) === "tooltip-trigger") {
    await row.tap();
    await expect(row.page().locator('[data-slot="tooltip-content"]')).toBeVisible();
  }
  await row.tap();
}

/** No branch anchor anywhere, and no stored branch URL left in the document. */
async function expectNoBranchLink(page: Page) {
  await expect(page.locator('a[href*="/tree/"]')).toHaveCount(0);
  expect(await page.content()).not.toContain(STALE_URL);
}

/** Click, see the reserved tab, then the real router's denial close it. */
async function expectDenied(
  page: Page,
  tabs: Page[],
  open: () => Promise<void>,
  calls: ReturnType<typeof captureResolver>,
) {
  const before = { tabs: tabs.length, calls: calls.length };
  await open();
  await expect.poll(() => calls.length).toBe(before.calls + 1);
  await expect.poll(() => tabs.length).toBe(before.tabs + 1);
  const tab = tabs[before.tabs];
  await expect.poll(() => tab?.isClosed()).toBe(true);
  await expect(page.getByText(DENIED).first()).toBeVisible();
  const call = calls[before.calls];
  expect(call?.method).toBe("POST");
  expect(call?.batched).toBe(false);
  expect(call?.path).toBe(RESOLVER);
  // The router answered with no proof; a server error would toast the same.
  expect(await call?.reply).toEqual({ status: 200, data: null });
}

/** [simulated reply] Click, hold the reply, release a verified URL, land once on the forge. */
async function expectVerifiedOpen(
  page: Page,
  hold: Awaited<ReturnType<typeof holdResolver>>,
  forge: Awaited<ReturnType<typeof forgeRoutes>>,
  row: Locator,
  input: object,
  mobile: boolean,
) {
  const hitsBefore = forge.hits.length;
  const opened = page.context().waitForEvent("page");
  await activate(row, mobile);
  const tab = await opened;
  const route = await hold.next();
  expect(route.request().method()).toBe("POST");
  expect(new URL(route.request().url()).pathname).toBe(`/api/trpc/${RESOLVER}`);
  expect(route.request().postDataJSON()).toEqual(superjson.serialize(input));
  // The reply is still out: the row is busy and the tab is the blank reserve.
  await expect(row).toHaveAttribute("aria-busy", "true");
  expect(tab.url()).toBe("about:blank");
  expect(forge.hits).toHaveLength(hitsBefore);
  await hold.answer(route, VERIFIED_URL);
  await tab.waitForURL(VERIFIED_URL);
  await expect(row).not.toHaveAttribute("aria-busy", "true");
  expect(forge.hits.slice(hitsBefore)).toEqual([{ url: VERIFIED_URL, referer: undefined }]);
  expect(await tab.evaluate(() => [window.opener === null, document.referrer])).toEqual([true, ""]);
  await tab.close();
}

/**
 * [simulated stall] The reply stalls past the click's deadline: the tab
 * closes, the denial shows, the row is free again. A retry sends a fresh
 * request, the stalled reply landing meanwhile changes nothing, and the retry's
 * verified reply opens once. The clock is paused while a reply is held.
 */
async function expectStallThenRetry(
  page: Page,
  hold: Awaited<ReturnType<typeof holdResolver>>,
  forge: Awaited<ReturnType<typeof forgeRoutes>>,
  row: Locator,
  input: object,
) {
  const hitsBefore = forge.hits.length;
  // Earlier toasts expire first, so the denial seen below is this open's.
  await page.clock.fastForward(10_000);
  await expect(page.getByText(DENIED)).toHaveCount(0);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  const opened = page.context().waitForEvent("page");
  await row.click();
  const stalledTab = await opened;
  const stalled = await hold.next();
  expect(stalled.request().postDataJSON()).toEqual(superjson.serialize(input));
  await expect(row).toHaveAttribute("aria-busy", "true");
  await page.clock.fastForward(HISTORICAL_BRANCH_OPEN_DEADLINE_MS - 1_000);
  expect(stalledTab.isClosed()).toBe(false);
  await page.clock.fastForward(1_000);
  await expect.poll(() => stalledTab.isClosed()).toBe(true);
  await page.clock.resume();
  await expect(page.getByText(DENIED).first()).toBeVisible();
  await expect(row).not.toHaveAttribute("aria-busy", "true");
  await expect(row).toContainText(BRANCH);

  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  const reopened = page.context().waitForEvent("page");
  await row.click();
  const retryTab = await reopened;
  const retry = await hold.next();
  expect(retry.request().postDataJSON()).toEqual(superjson.serialize(input));
  // The stalled reply arrives while the retry waits.
  await hold.answer(stalled, VERIFIED_URL);
  await expect(row).toHaveAttribute("aria-busy", "true");
  expect(retryTab.isClosed()).toBe(false);
  expect(retryTab.url()).toBe("about:blank");
  expect(forge.hits).toHaveLength(hitsBefore);
  await hold.answer(retry, VERIFIED_URL);
  await retryTab.waitForURL(VERIFIED_URL);
  await expect(row).not.toHaveAttribute("aria-busy", "true");
  expect(forge.hits.slice(hitsBefore)).toEqual([{ url: VERIFIED_URL, referer: undefined }]);
  expect(await retryTab.evaluate(() => [window.opener === null, document.referrer])).toEqual([
    true,
    "",
  ]);
  await retryTab.close();
  await page.clock.resume();
}

/** Held reply → `invalidate` → reserved tab closed, reply dropped, no toast. */
async function expectHeldReplyDropped(
  page: Page,
  hold: Awaited<ReturnType<typeof holdResolver>>,
  forge: Awaited<ReturnType<typeof forgeRoutes>>,
  row: Locator,
  invalidate: () => Promise<void>,
  /** False while the page is held mid-navigation, where no locator resolves. */
  pageSettles = true,
) {
  const opened = page.context().waitForEvent("page");
  await row.click();
  const tab = await opened;
  const route = await hold.next();
  await invalidate();
  await expect.poll(() => tab.isClosed()).toBe(true);
  await hold.answer(route, VERIFIED_URL);
  expect(forge.hits).toEqual([]);
  if (pageSettles) await expect(page.getByText(DENIED)).toHaveCount(0);
}

for (const mobile of [false, true]) {
  test.describe(`historical branch links — ${mobile ? "mobile" : "desktop"}`, () => {
    if (mobile) test.use({ viewport: MOBILE, isMobile: true, hasTouch: true });
    let seed: Seed;
    test.beforeAll(async ({ request }) => {
      seed = await seedUser(request, mobile ? "m" : "d");
    });
    test("[real router] historical commit opens only A across the production default switch", async ({
      page,
    }) => {
      await commitJourney(page, seed, "switch");
    });

    test("[real router] retirement removes Open from a mounted commit without a task update", async ({
      page,
      request,
    }) => {
      await commitJourney(page, await seedUser(request, mobile ? "rm" : "rd"), "retire");
    });

    for (const change of ["gap", "revoke"] as const) {
      test("[real router] stale SHA response during " + change, async ({ page, request }) => {
        await commitJourney(page, await seedUser(request, (mobile ? "m" : "d") + change), change);
      });
    }

    test("open upload follows the saved task base and disappears on access refusal", async ({
      page,
      request,
    }) => {
      test.setTimeout(60000);
      const s = await coveredScenario(page, await seedUser(request, mobile ? "medit" : "dedit"));
      const { client, projectId, remoteId } = s;
      const release = Promise.withResolvers<undefined>();
      try {
        const owner = await client.task.createQuick.mutate({
          projectId,
          workflowId: s.workflowId,
          deliverable: "code",
          brief: "Setup",
          remoteId,
          baseBranch: "master",
        });
        const scope = { projectId, taskId: owner.id };
        const id = await shareMarkdown(page, s, owner.id, "editing.md");
        const { file, opened } = await watchFileLinks(page);
        const edit = async (baseBranch: string) => {
          const { cardChangeSeq } = await client.task.repositorySetup.query(scope);
          await client.task.update.mutate({
            ...scope,
            expectedCardChangeSeq: cardChangeSeq,
            baseBranch,
          });
        };
        let updates = 0;
        page.on("websocket", (socket) => {
          if (new URL(socket.url()).pathname !== "/ws/user") return;
          socket.on("framereceived", ({ payload }) => {
            const signal = parseUserSignalJson(String(payload));
            if (signal?.type === "TaskEntityChanged" && signal.taskId === owner.id) updates++;
          });
        });
        await openTask(page, s.taskId, mobile);
        // Plain HTTP on a LAN exposes crypto but not randomUUID.
        await page.evaluate(() => {
          Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
        });
        await activate(page.locator('a[href="upload://' + id + '"]').first(), mobile);
        const open = async () => {
          await activate(file, mobile);
          return opened();
        };
        const original = [A.repoUrl + "/blob/master/README.md"];
        await expect.poll(open).toEqual(original);
        await page.evaluate(() => Reflect.deleteProperty(crypto, "randomUUID"));
        const held = Promise.withResolvers<undefined>();
        await page.route(
          "**/api/trpc/*upload.viewer**",
          async (route) => {
            const response = await route.fetch();
            expect(await response.text()).toContain("intermediate");
            held.resolve(undefined);
            await release.promise;
            await route.fulfill({ response }).catch(() => undefined);
          },
          { times: 1 },
        );
        await edit("intermediate");
        await held.promise;
        expect(await open()).toEqual(original);
        const count = updates;
        await edit("review");
        await expect.poll(() => updates).toBeGreaterThan(count);
        release.resolve(undefined);
        await expect.poll(open).toEqual([...original, A.repoUrl + "/blob/review/README.md"]);
        const dialog = page.getByRole("dialog").filter({ has: file });
        await expect(dialog.getByText("editing.md", { exact: true })).toBeVisible();
        await expect(dialog.getByLabel("Download")).toBeVisible();
        await client.upload.delete.mutate({ id });
        await client.e2e.publishUserSignal.mutate({
          kind: "projectListChanged",
          accountId: (await client.project.get.query({ id: projectId })).accountId,
        });
        await expect(page.getByText("Could not open this artifact.")).toBeVisible();
        await expect(file).toHaveCount(0);
        const refused = page
          .getByRole("dialog")
          .filter({ hasText: "Could not open this artifact." });
        await expect(refused.getByText("editing.md")).toHaveCount(0);
        await expect(refused.getByLabel("Download")).toHaveCount(0);
        await expect(refused.getByLabel("Open in new tab")).toHaveCount(0);
      } finally {
        release.resolve(undefined);
        await s.runtime.close();
      }
    });

    test("upload gap blocks stale links through reconnect, pending refresh and retirement", async ({
      page,
      request,
    }) => {
      const s = await scenario(
        page,
        await seedUser(request, mobile ? "mgapfile" : "dgapfile"),
        undefined,
        true,
      );
      const { projectId, taskId } = s;
      const sockets: WebSocketRoute[] = [];
      const reconnect = Promise.withResolvers<undefined>();
      const resume = Promise.withResolvers<undefined>();
      const held = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const stale = Promise.withResolvers<undefined>();
      const releaseStale = Promise.withResolvers<undefined>();
      try {
        await s.fixture({ kind: "sibling-default", projectId, ...SIBLING, convert: true });
        const id = await shareMarkdown(page, s, taskId, "gap.md");
        const { file, opened } = await watchFileLinks(page);
        await page.routeWebSocket(/\/ws\/user(?:\?|$)/, async (socket) => {
          if (sockets.length === 1) await reconnect.promise;
          if (sockets.length === 2) await resume.promise;
          sockets.push(socket);
          socket.connectToServer();
        });
        await openTask(page, taskId, mobile);
        await activate(page.locator('a[href="upload://' + id + '"]').first(), mobile);
        const destination = A.repoUrl + "/blob/master/README.md";
        const open = async () => {
          await activate(file, mobile);
          return opened();
        };
        await expect.poll(open).toEqual([destination]);
        await sockets[0]?.close({ code: 1012, reason: "Service restart" });
        expect(await open()).toEqual([destination]);
        await expect(
          page.getByText("This upload’s repository link is unavailable").first(),
        ).toBeVisible();
        const viewer = "**/api/trpc/*upload.viewer**";
        await page.route(viewer, async (route) => {
          const response = await route.fetch();
          held.resolve(undefined);
          await release.promise;
          await route.fulfill({ response }).catch(() => undefined);
        });
        reconnect.resolve(undefined);
        await held.promise;
        expect(await open()).toEqual([destination]);
        release.resolve(undefined);
        const healthy = [destination, destination];
        await expect.poll(open).toEqual(healthy);
        await page.unroute(viewer);

        // Delay a healthy pre-retirement response past the next gap.
        await page.route(viewer, async (route) => {
          const response = await route.fetch();
          stale.resolve(undefined);
          await releaseStale.promise;
          await route.fulfill({ response }).catch(() => undefined);
        });
        await s.client.e2e.publishUserSignal.mutate({ kind: "projectChanged", projectId });
        await stale.promise;
        expect(await open()).toEqual(healthy);
        await sockets[1]?.close({ code: 1012, reason: "Service restart" });
        await s.fixture({ kind: "retire", projectId, remoteId: s.remoteId });
        expect((await s.client.upload.viewer.query({ id })).repoUrl).toBeNull();
        expect(await open()).toEqual(healthy);
        await page.unroute(viewer);
        const refreshed = page.waitForRequest(
          (r) => r.url().includes("upload.viewer") && r.url().includes(id),
        );
        resume.resolve(undefined);
        await expect.poll(() => sockets.length).toBe(3);
        releaseStale.resolve(undefined);
        const response = await (await refreshed).response();
        expect(response?.ok()).toBe(true);
        expect(await open()).toEqual(healthy);
      } finally {
        reconnect.resolve(undefined);
        resume.resolve(undefined);
        release.resolve(undefined);
        releaseStale.resolve(undefined);
        await s.runtime.close();
      }
    });

    if (!mobile) {
      test("converted uploads: a conflict on the default withdraws Code in open Quick Create", async ({
        page,
        request,
      }) => {
        await commitJourney(page, await seedUser(request, "readiness"), "readiness");
      });
      test("converted uploads lose the open file destination after a historical commit detects a replacement", async ({
        page,
        request,
      }) => {
        await commitJourney(page, await seedUser(request, "conflict"), "upload");
      });
    }

    async function commitJourney(
      page: Page,
      user: Seed,
      change: "switch" | "retire" | "gap" | "revoke" | "upload" | "readiness",
    ) {
      test.setTimeout(120000);
      const sha = "a".repeat(40);
      const probes: string[] = [];
      let liveId = A.forgeRepoId;
      let transient = false;
      const identity = (url: string) => {
        if (url === A.repoUrl) return liveId;
        if (url === SIBLING.repoUrl) return SIBLING.forgeRepoId;
        throw new Error("Unrecognized forge repository " + url);
      };
      const s = await scenario(
        page,
        user,
        {
          probe: ({ repoUrl }) => {
            probes.push(repoUrl);
            if (transient) return { ok: true, value: { denied: "transient" } };
            return {
              ok: true,
              value: {
                gitProvider: "github",
                repoUrl,
                repoId: identity(repoUrl),
                defaultBranch: "master",
              },
            };
          },
          verifyGitPatRepository: ({ repoUrl, op }) => {
            const repoId = identity(repoUrl);
            if (op.expectedRepositoryId && op.expectedRepositoryId !== repoId)
              return {
                ok: true,
                value: {
                  denied: "repository_identity_mismatch",
                  repositoryObservation: { gitProvider: "github", repoUrl, repoId },
                },
              };
            return {
              ok: true,
              value: {
                gitProvider: "github",
                repoUrl,
                repoId,
                owner: { login: "fixture", email: null, userId: "4242" },
                expiresAt: null,
                membershipExpiresAt: null,
              },
            };
          },
        },
        change === "upload" || change === "readiness",
      );
      const { client, projectId, taskId, remoteId } = s;
      const owner = { projectId, accountId: user.organizationId };
      const pinned = { projectId, taskId };
      const resolver = "task.resolveHistoricalCommitLink";
      try {
        if (change === "switch") {
          // Keep the setup PAT's hook pass and any retry out of this journey's
          // positive clicks. The two grant revisions run their own passes below.
          await client.e2e.setRemoteHookHold.mutate({ ...owner, hold: true });
        }
        await client.runtimePref.set.mutate({ projectId, runtimeId: s.runtime.runtimeId });
        const { integrationId } = await client.accountGitPat.create.mutate({
          accountId: owner.accountId,
          gitProvider: "github",
          repoUrls: [A.repoUrl, SIBLING.repoUrl],
          access: { mode: "selected_projects", projectIds: [projectId] },
          token: await sealForAccount(client, owner.accountId, "synthetic-forge-read"),
        });
        await s.runtime.sendSignal({
          type: "CommitDetected",
          agentId: String(s.agentId),
          sha,
          branch: BRANCH,
          message: "Shared head",
          changedFiles: [],
        });
        const artifact = (await client.task.listArtifacts.query(pinned)).find(
          (r) => r.type === "commit" && r.refData.sha === sha,
        );
        if (!artifact) throw new Error("No live commit");
        const artifactId = artifact.id;
        if (change === "upload" || change === "readiness") {
          const conflict = async () => {
            liveId = "303";
            expect(
              await client.task.resolveHistoricalCommitLink.mutate({
                ...pinned,
                remoteId,
                artifactId,
                sha,
              }),
            ).toBeNull();
          };
          if (change === "upload") await checkOpenUpload(page, s, conflict);
          else {
            await openTask(page, taskId, false);
            await openQuickCreate(page, projectId);
            const code = page.getByTestId("quick-create-deliverable-code");
            await expect(code).toBeVisible();
            await conflict();
            await expect(page.getByTestId("quick-create-code-blocked")).toContainText(
              /identity|different repository|repository has changed/i,
            );
            await expect(code).toHaveCount(0);
            await expect(page.getByTestId("quick-create-deliverable-answer")).toBeVisible();
          }
          expect(probes).toEqual([A.repoUrl]);
          return;
        }
        if (change === "gap" || change === "revoke") {
          // A newly granted PAT also queues hook registration. Its eventual
          // projectChanged cancels opens unrelated to the hook, so settle that
          // setup work before measuring the positive click and the held reply.
          await expect
            .poll(
              async () => {
                const hook = await client.projectRemotes.hookStatus.query({ ...owner, remoteId });
                return hook.isSet || hook.failure !== null;
              },
              { message: "PAT hook registration has settled" },
            )
            .toBe(true);
        }
        const calls = captureResolver(page, resolver);
        const hits: string[] = [];
        const destination = A.repoUrl + "/commit/" + sha;
        // The same branch and full SHA exist on both repository pages.
        const pages = new Map(
          [A, SIBLING].map((repo) => [
            repo.repoUrl + "/commit/" + sha,
            { branch: BRANCH, sha, id: repo.forgeRepoId },
          ]),
        );
        await page.context().route("https://github.com/**", async (route) => {
          const url = route.request().url();
          hits.push(url);
          const head = pages.get(url);
          if (!head) return route.abort();
          await route.fulfill({ contentType: "text/html", body: JSON.stringify(head) });
        });
        await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
        const tabs = trackTabs(page.context());
        const action = page.getByTestId("commit-drawer-sha-link");
        const copy = async () => {
          await expect(action).toHaveText(sha.slice(0, 7));
          await expect(page.locator('a[href*="/commit/"],a[href*="/tree/"]')).toHaveCount(0);
          for (const [name, value, id] of [
            ["Copy commit sha", sha, "commit-drawer-sha-link"],
            ["Copy branch name", BRANCH, "commit-drawer-branch"],
          ] as const) {
            if (!mobile) await page.getByTestId(id).hover();
            await page.getByRole("button", { name, exact: true }).click();
            await expect
              .poll(() => page.evaluate(() => navigator.clipboard.readText()))
              .toBe(value);
          }
        };
        // A rendered drawer can precede server-side user subscription. Only
        // accept signals from the current connection.
        let current: WebSocket | undefined;
        let subscribed = false;
        let grantProjectChanges = 0;
        let sawGrantCoverage = false;
        page.on("websocket", (socket) => {
          if (new URL(socket.url()).pathname !== "/ws/user") return;
          current = socket;
          subscribed = false;
          socket.on("framereceived", ({ payload }) => {
            if (socket !== current) return;
            const signal = parseUserSignalJson(String(payload));
            if (signal?.type === "noticesChanged" && signal.accountId === owner.accountId)
              subscribed = true;
            if (
              signal?.type === "repositoryCoverageChanged" &&
              signal.accountId === owner.accountId &&
              signal.patId === integrationId
            )
              sawGrantCoverage = true;
            if (
              sawGrantCoverage &&
              signal?.type === "projectChanged" &&
              signal.projectId === projectId
            )
              grantProjectChanges++;
          });
        });
        const waitForSubscription = () =>
          expect
            .poll(() => subscribed && !current?.isClosed(), { message: "user stream subscribed" })
            .toBe(true);
        const applyPublishedChanges = async () => {
          await waitForSubscription();
          // The server sends these markers on the actual task and user streams;
          // the browser acknowledges them after applying earlier work.
          const { id, sockets } = await client.e2e.browserCheckpoint.mutate();
          await waitForClientCheckpoint(page, id, sockets);
        };
        const chat = page.locator(`.chat-transcript-scroll [data-artifact-id="${artifactId}"]`);
        const reloadDrawer = async () => {
          current = undefined;
          subscribed = false;
          await page.reload();
          await suppressToastPointerEvents(page);
          await activate(chat, mobile);
        };
        const activateSha = async (expected: string | null) => {
          await waitForSubscription();
          const index = calls.length;
          const before = probes.length;
          const count = hits.length;
          const opened = page.context().waitForEvent("page");
          await activate(action, mobile);
          const tab = await opened;
          await expect.poll(() => calls.length).toBe(index + 1);
          const call = calls[index];
          expect(await call?.reply).toEqual({ status: 200, data: expected });
          expect(call?.body).toEqual(superjson.serialize({ ...pinned, remoteId, artifactId, sha }));
          if (expected) {
            await expect(tab).toHaveURL(expected);
            await expect(tab.locator("body")).toHaveText(
              JSON.stringify({ branch: BRANCH, sha, id: A.forgeRepoId }),
            );
            expect(await tab.evaluate(() => [window.opener, document.referrer])).toEqual([
              null,
              "",
            ]);
            await tab.close();
          } else await expect.poll(() => tab.isClosed()).toBe(true);
          expect(hits.slice(count)).toEqual(expected ? [expected] : []);
          return probes.slice(before);
        };
        const expectCopyOnly = async (value: string) => {
          const before = [calls.length, tabs.length, probes.length];
          const text = page.getByTestId("commit-drawer-sha-text");
          await expect(text).toHaveText(value.slice(0, 7));
          await expect(action).toHaveCount(0);
          await expect(page.locator('a[href*="/commit/"]')).toHaveCount(0);
          await activate(text, mobile);
          await page.evaluate(() => navigator.clipboard.writeText(""));
          if (!mobile) await text.hover();
          await page.getByRole("button", { name: "Copy commit sha", exact: true }).click();
          await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(value);
          expect([calls.length, tabs.length, probes.length]).toEqual(before);
        };
        const grant = async (projectIds: string[]) => {
          const target = { accountId: owner.accountId, integrationId };
          const { lifecycleRevision, accessRevision } =
            await client.accountGitPat.get.query(target);
          await client.accountGitPat.setAccess.mutate({
            ...target,
            lifecycleRevision,
            accessRevision,
            access: { mode: "selected_projects", projectIds },
          });
          return { lifecycleRevision, accessRevision: accessRevision + 1 };
        };
        const resume = Promise.withResolvers<undefined>();
        const userSockets: WebSocketRoute[] = [];
        if (change === "gap") {
          await page.routeWebSocket(/\/ws\/user(?:\?|$)/, async (socket) => {
            if (userSockets.length) await resume.promise;
            socket.connectToServer();
            userSockets.push(socket);
          });
          await installClientWorkObserver(page);
        }
        if (change === "switch") await installClientWorkObserver(page);
        probes.length = 0;
        await openTask(page, taskId, mobile);
        await activate(chat, mobile);
        await copy();
        expect(calls).toHaveLength(0);
        expect(probes).toEqual([]);
        if (change === "gap") {
          await waitForSubscription();
          const socket = userSockets[0];
          if (!socket) throw new Error("Missing subscribed user socket");
          await clientCheckpoint(page, [socket]);
        }
        expect(await activateSha(destination)).toEqual([A.repoUrl]);
        const holdReply = async (expected: string | null) => {
          await waitForSubscription();
          const held = Promise.withResolvers<undefined>();
          const release = Promise.withResolvers<undefined>();
          await page.route(
            "**/api/trpc/" + resolver + "**",
            async (route) => {
              const response = await route.fetch();
              expect(response.status()).toBe(200);
              expect(await response.json()).toMatchObject({
                result: { data: { json: expected } },
              });
              held.resolve(undefined);
              await release.promise;
              await route.fulfill({ response }).catch(() => undefined);
            },
            { times: 1 },
          );
          const opened = page.context().waitForEvent("page");
          await activate(action, mobile);
          const reserved = await opened;
          await held.promise;
          return { reserved, release };
        };
        if (change === "gap" || change === "revoke") {
          const { reserved, release } = await holdReply(destination);
          try {
            if (change === "gap") {
              expect(userSockets).toHaveLength(1);
              await userSockets[0]?.close({ code: 1012, reason: "Service restart" });
              await expect.poll(() => reserved.isClosed()).toBe(true);
              await expect(action).toHaveAttribute("aria-busy", "false");
              await activate(action, mobile);
              // HTTP remains available while the user channel misses retirement.
              await s.fixture({ kind: "retire", projectId, remoteId });
              expect([calls.length, tabs.length, probes.length]).toEqual([2, 2, 2]);
            } else {
              const refreshing = Promise.withResolvers<undefined>();
              // Invalidation can abort and replace a batched slice request.
              // Hold every response until the cancelled click has settled.
              await page.route("**/api/trpc/*task.artifactSlice**", async (route) => {
                const response = await route.fetch();
                expect(response.ok()).toBe(true);
                refreshing.resolve(undefined);
                await resume.promise;
                await route.fulfill({ response }).catch((error: Error) => {
                  if (!route.request().failure()) throw error;
                });
              });
              sawGrantCoverage = false;
              grantProjectChanges = 0;
              await grant([]);
              expect(
                (
                  await client.accountGitPat.get.query({
                    accountId: owner.accountId,
                    integrationId,
                  })
                ).grantedProjectIds,
              ).toEqual([]);
              await refreshing.promise;
              await expect.poll(() => reserved.isClosed()).toBe(true);
            }
            release.resolve(undefined);
            await copy();
            expect(hits).toEqual([destination]);
          } finally {
            release.resolve(undefined);
            resume.resolve(undefined);
          }
          if (change === "gap") {
            await expectCopyOnly(sha);
          } else {
            // Revocation publishes grant loss and then the covered remote's hook
            // reconciliation. Drain both before starting the next grant change.
            await expect
              .poll(() => grantProjectChanges, {
                message: "revoke and hook reconciliation signals",
              })
              .toBeGreaterThanOrEqual(2);
            sawGrantCoverage = false;
            grantProjectChanges = 0;
            // Regrant also reconciles the hook. Its project signal cancels any
            // open in flight. Wait for the drawer's read started by that signal
            // so the test clicks after the browser has handled the change.
            const refreshed = page.waitForRequest((request) => {
              const url = new URL(request.url());
              return (
                grantProjectChanges > 0 &&
                url.pathname.includes("task.artifactSlice") &&
                url.searchParams.get("input")?.includes(taskId) === true
              );
            });
            await grant([projectId]);
            await refreshed;
            expect(await activateSha(destination)).toEqual([A.repoUrl]);
          }
          return;
        }
        if (change === "retire") {
          // Only the remote changes. No task update, reload or earlier denial
          // can withdraw this proven action for the mounted drawer.
          const before = await client.task.artifactSlice.query(pinned);
          expect(before.commitCandidates).toContain(artifactId);
          await expect(action).toBeVisible();
          await s.fixture({ kind: "retire", projectId, remoteId });
          await expectCopyOnly(sha);
          const after = await client.task.artifactSlice.query(pinned);
          expect(after.viewVersion).toBe(before.viewVersion);
          expect(after.commitCandidates).not.toContain(artifactId);
          expect(calls).toHaveLength(1);
          expect(probes).toEqual([A.repoUrl]);
          expect(tabs).toHaveLength(1);
          expect(hits).toEqual([destination]);
          return;
        }
        await page.keyboard.press("Escape");
        await expect(action).toHaveCount(0);
        const b = await client.e2e.attachProjectRemote.mutate({
          projectId,
          name: "b",
          defaultBranch: "master",
          ...SIBLING,
        });
        if (mobile)
          await page.getByRole("button", { name: "Open task panel", exact: true }).click();
        const sidebar = page.locator(`.rside-body:visible [data-artifact-id="${artifactId}"]`);
        await expect(sidebar).toBeVisible();
        const version = await client.e2e.remoteSettingsVersion.query(owner);
        // Only a read sent after the default starts to change can carry it.
        const reread = new Set<Request>();
        page.on("request", (request) => {
          if (new URL(request.url()).pathname.includes("task.taskMetaSlice")) reread.add(request);
        });
        const consumed = page.waitForResponse(
          (response) => reread.has(response.request()) && response.ok(),
        );
        await client.e2e.setDefaultRemote.mutate({ ...owner, remoteId: b.id, version });
        const setup = await client.task.repositorySetup.query(pinned);
        expect(setup.remoteId).toBe(remoteId);
        expect(setup.remotes.map((r) => [r.id, r.isDefault, r.ready])).toEqual(
          expect.arrayContaining([
            [remoteId, false, true],
            [b.id, true, true],
          ]),
        );
        await consumed;
        await applyPublishedChanges();
        await activate(sidebar, mobile);
        await copy();
        expect(await activateSha(destination)).toEqual([A.repoUrl]);
        const { reserved, release } = await holdReply(destination);
        const rewrite = (value: string) =>
          client.e2e.setCommitArtifactWithdrawn.mutate({
            ...pinned,
            artifactId,
            withdrawn: false,
            sha: value,
          });
        try {
          await rewrite("b".repeat(40));
          await expect.poll(() => reserved.isClosed()).toBe(true);
          await expectCopyOnly("b".repeat(40));
        } finally {
          release.resolve(undefined);
        }
        const restoredArtifact = page.waitForResponse(async (response) => {
          const url = new URL(response.url());
          const index = decodeURIComponent(url.pathname)
            .replace(/^\/api\/trpc\//, "")
            .split(",")
            .indexOf("task.artifactSlice");
          if (index < 0 || !response.ok() || !url.searchParams.get("input")?.includes(taskId))
            return false;
          interface ArtifactSlice {
            result?: {
              data?: { json?: { artifacts?: { id: string; refData: { sha?: string } }[] } };
            };
          }
          const json = (await response.json().catch(() => undefined)) as
            | ArtifactSlice
            | ArtifactSlice[]
            | undefined;
          const entry = Array.isArray(json) ? json[index] : json;
          return (
            entry?.result?.data?.json?.artifacts?.some(
              (artifact) => artifact.id === artifactId && artifact.refData.sha === sha,
            ) ?? false
          );
        });
        await rewrite(sha);
        await restoredArtifact;
        await applyPublishedChanges();
        await expect(action).toHaveText(sha.slice(0, 7));
        expect(await activateSha(destination)).toEqual([A.repoUrl]);
        const target = { accountId: owner.accountId, integrationId };
        const remoteIds = [remoteId, b.id].sort();
        expect(
          setup.remotes
            .filter((remote) => remote.ready)
            .map((remote) => remote.id)
            .sort(),
        ).toEqual(remoteIds);
        const waitForPatPasses = async (
          {
            lifecycleRevision,
            accessRevision,
          }: { lifecycleRevision: number; accessRevision: number },
          targets: { remoteId: string; previousGeneration?: number }[],
        ) => {
          const result: { passes?: { remoteId: string; demandGeneration: number }[] } = {};
          await expect
            .poll(
              async () => {
                result.passes =
                  (await client.e2e.patHookCheckpoint.mutate({
                    ...owner,
                    integrationId,
                    lifecycleRevision,
                    accessRevision,
                    targets,
                  })) ?? undefined;
                return result.passes !== undefined;
              },
              { message: "exact PAT attachment passes" },
            )
            .toBe(true);
          if (!result.passes) throw new Error("Missing PAT checkpoint");
          expect(result.passes.map((pass) => pass.remoteId).sort()).toEqual(remoteIds);
          return result.passes;
        };
        let passes = await waitForPatPasses(
          await client.accountGitPat.get.query(target),
          remoteIds.map((id) => ({ remoteId: id })),
        );
        const settleGrantChange = async (restoring: boolean) => {
          await waitForSubscription();
          const version = await grant(restoring ? [projectId] : []);
          passes = await waitForPatPasses(
            version,
            passes.map(({ remoteId, demandGeneration }) => ({
              remoteId,
              previousGeneration: demandGeneration,
            })),
          );
          await applyPublishedChanges();
        };
        await settleGrantChange(false);
        await reloadDrawer();
        await copy();
        expect(await activateSha(null)).toEqual([]);
        await settleGrantChange(true);
        await reloadDrawer();
        await copy();
        expect(await activateSha(destination)).toEqual([A.repoUrl]);
        // A temporary forge failure leaves the same drawer eligible to retry.
        const refreshReady = Promise.withResolvers<undefined>();
        const releaseRefresh = Promise.withResolvers<undefined>();
        await page.route(
          "**/api/trpc/*task.artifactSlice**",
          async (route) => {
            const response = await route.fetch();
            expect(response.ok()).toBe(true);
            refreshReady.resolve(undefined);
            await releaseRefresh.promise;
            await route.fulfill({ response });
          },
          { times: 1 },
        );
        transient = true;
        try {
          expect(await activateSha(null)).toEqual([A.repoUrl]);
          await refreshReady.promise;
          await expect(action).toHaveAttribute("aria-busy", "true");
          const before = [calls.length, tabs.length, probes.length];
          await activate(action, mobile);
          expect([calls.length, tabs.length, probes.length]).toEqual(before);
        } finally {
          releaseRefresh.resolve(undefined);
        }
        await expect(action).toHaveAttribute("aria-busy", "false");
        transient = false;
        expect(await activateSha(destination)).toEqual([A.repoUrl]);
        // A recorded conflict instead removes Open, without remounting the drawer.
        const beforeConflict = [calls.length, tabs.length, probes.length];
        liveId = "303";
        // The committed conflict cancels the initiating browser request.
        // Check the real server denial and withhold it until the signal alone
        // has closed the reserved tab and removed Open.
        const denied = await holdReply(null);
        try {
          expect(calls.at(-1)?.body).toEqual(
            superjson.serialize({ ...pinned, remoteId, artifactId, sha }),
          );
          expect(probes.at(-1)).toBe(A.repoUrl);
          await expect.poll(() => denied.reserved.isClosed()).toBe(true);
          await expectCopyOnly(sha);
        } finally {
          denied.release.resolve(undefined);
        }
        expect([calls.length, tabs.length, probes.length]).toEqual(
          beforeConflict.map((n) => n + 1),
        );
        await s.fixture({ kind: "retire", projectId, remoteId });
        await reloadDrawer();
        await expectCopyOnly(sha);
        expect(tabs.every((t) => t.isClosed())).toBe(true);
        expect(hits).toEqual([destination, destination, destination, destination, destination]);
      } finally {
        try {
          if (change === "switch")
            await client.e2e.setRemoteHookHold.mutate({ ...owner, hold: false });
        } finally {
          await s.runtime.close();
        }
      }
    }

    test("[simulated reply] a delayed verified reply opens the sidebar, stored v35 and live SSH rows exactly once each", async ({
      page,
    }) => {
      const s = await scenario(page, seed);
      // The project has moved on: a sibling is the default and the current
      // repository, while the task stays pinned to A.
      await s.fixture({ kind: "sibling-default", projectId: s.projectId, ...SIBLING });
      const sidebar = await s.push("none", "a");
      const v35 = await s.push("v35", "b");
      const forge = await forgeRoutes(page.context());
      const hold = await holdResolver(page);
      await openTask(page, s.taskId, mobile);
      await expect(transcriptBranch(page, v35.eventId)).toBeVisible();
      // Caught up: an SSH push now arrives live.
      const ssh = await s.push("ssh", "c");
      await expect(transcriptBranch(page, ssh.eventId)).toBeVisible();
      expect(hold.held).toHaveLength(0);
      await expectNoBranchLink(page);

      await expectVerifiedOpen(
        page,
        hold,
        forge,
        transcriptBranch(page, v35.eventId),
        { taskId: s.taskId, eventId: v35.eventId },
        mobile,
      );
      await expectVerifiedOpen(
        page,
        hold,
        forge,
        transcriptBranch(page, ssh.eventId),
        { taskId: s.taskId, eventId: ssh.eventId },
        mobile,
      );
      await showSidebar(page, mobile);
      // The sidebar shows the newest pushed branch.
      await expectVerifiedOpen(
        page,
        hold,
        forge,
        sidebarBranch(page),
        { taskId: s.taskId, artifactId: ssh.artifactId },
        mobile,
      );
      expect(sidebar.artifactId).not.toBe(ssh.artifactId);
      expect(forge.hits).toHaveLength(3);
      expect(forge.stale).toEqual([]);
      await expectNoBranchLink(page);
      await page.screenshot({
        path: test.info().outputPath(`verified-${mobile ? "mobile" : "desktop"}.png`),
      });
      await s.runtime.close();
    });

    test("[real router] after A is replaced at the same path, sidebar, v35 and SSH rows stay readable and every open is denied", async ({
      page,
    }) => {
      const s = await scenario(page, seed);
      await s.push("none", "a");
      const v35 = await s.push("v35", "b");
      const ssh = await s.push("ssh", "c");
      await s.fixture({
        kind: "replace",
        projectId: s.projectId,
        remoteId: s.remoteId,
        forgeRepoId: "303",
      });
      const forge = await forgeRoutes(page.context());
      const tabs = trackTabs(page.context());
      const calls = captureResolver(page);
      await openTask(page, s.taskId, mobile);
      for (const eventId of [v35.eventId, ssh.eventId]) {
        const row = transcriptBranch(page, eventId);
        await expect(row).toContainText(BRANCH);
        await expectDenied(page, tabs, () => activate(row, mobile), calls);
        expect(calls.at(-1)?.body).toEqual(superjson.serialize({ taskId: s.taskId, eventId }));
      }
      if (!mobile) {
        const row = transcriptBranch(page, v35.eventId);
        // A middle click on a button navigates nowhere and asks nothing.
        const before = { tabs: tabs.length, calls: calls.length };
        await row.click({ button: "middle" });
        await expect(row).toBeVisible();
        expect({ tabs: tabs.length, calls: calls.length }).toEqual(before);
        // Modified clicks and the keyboard go through the same check.
        await expectDenied(page, tabs, () => row.click({ modifiers: ["ControlOrMeta"] }), calls);
        await expectDenied(
          page,
          tabs,
          async () => {
            await row.focus();
            await page.keyboard.press("Enter");
          },
          calls,
        );
      }
      await showSidebar(page, mobile);
      await expect(sidebarBranch(page)).toContainText(BRANCH);
      await expectDenied(page, tabs, () => activate(sidebarBranch(page), mobile), calls);
      expect(calls.at(-1)?.body).toEqual(
        superjson.serialize({ taskId: s.taskId, artifactId: ssh.artifactId }),
      );
      // Explicit retry: a fresh request, the same answer.
      await expectDenied(page, tabs, () => activate(sidebarBranch(page), mobile), calls);
      await expectNoBranchLink(page);
      expect(forge).toEqual({ hits: [], stale: [] });
      await page.screenshot({
        path: test.info().outputPath(`denied-${mobile ? "mobile" : "desktop"}.png`),
      });
      await s.runtime.close();
    });

    test("[real router] a cached v35 row still holding A's stale URL renders without it and is denied", async ({
      page,
    }) => {
      const s = await scenario(page, seed);
      const v35 = await s.push("v35", "b");
      const ssh = await s.push("ssh", "c");
      const legacyCommit = await s.push("legacy", "d");
      await s.fixture({
        kind: "replace",
        projectId: s.projectId,
        remoteId: s.remoteId,
        forgeRepoId: "303",
      });
      const forge = await forgeRoutes(page.context());
      await openTask(page, s.taskId, mobile);
      await expect(transcriptBranch(page, v35.eventId)).toBeVisible();
      await waitForCheckpointedTask(page, s.taskId);
      await expect
        .poll(async () =>
          (await readTaskEventRows(page)).some(
            (r) => r.taskId === s.taskId && r.eventId === v35.eventId,
          ),
        )
        .toBe(true);

      // The journal row as a client that cached the v35 payload would hold it.
      const rows = await readTaskEventRows(page);
      const row = rows.find((r) => r.taskId === s.taskId && r.eventId === v35.eventId);
      if (!row) throw new Error("v35 event not journaled");
      const wire = superjson.parse<{ payload: Record<string, string> }>(row.value);
      wire.payload.url = STALE_URL;
      const legacyRow = rows.find((r) => r.eventId === legacyCommit.eventId);
      if (!legacyRow) throw new Error("Missing legacy event");
      const cachedCommit = superjson.parse<{ payload: Record<string, string> }>(legacyRow.value);
      const url = SIBLING.repoUrl + "/commit/" + "d".repeat(40);
      cachedCommit.payload = {
        type: "ArtifactCreated",
        artifactType: "commit",
        url,
        title: "Legacy commit without ID",
      };
      await writeClientCacheRows(page, "taskEvents", [
        { ...legacyRow, value: superjson.stringify(cachedCommit) },
        { ...row, value: superjson.stringify(wire) },
      ]);
      const readBack = (await readTaskEventRows(page)).find((r) => r.eventId === v35.eventId);
      expect(readBack?.value).toContain(STALE_URL);

      // Replay held: what renders is the cache.
      const frames: { socket: WebSocketRoute; message: string | Buffer }[] = [];
      let released = false;
      await page.routeWebSocket(/\/ws\/ui(?:\?|$)/, (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((message) => {
          server.send(message);
        });
        server.onMessage((message) => {
          if (released) socket.send(message);
          else frames.push({ socket, message });
        });
      });
      const tabs = trackTabs(page.context());
      const calls = captureResolver(page);
      // Written while no page is on the task, so only the replay can carry it.
      await page.goto("about:blank");
      const marker = `Replay-only marker ${uniqueSuffix()}`;
      await s.client.e2e.injectChatMessage.mutate({
        projectId: s.projectId,
        taskId: s.taskId,
        kind: "user",
        text: marker,
      });
      await openTask(page, s.taskId, mobile);
      const cached = transcriptBranch(page, v35.eventId);
      await expect(cached).toBeVisible();
      const legacy = page.getByText("Legacy commit without ID", { exact: true });
      await expect(legacy).toBeVisible();
      await expect(page.locator('a[href*="/commit/"]')).toHaveCount(0);
      await legacy.click();
      expect(tabs).toHaveLength(0);
      expect(forge.stale).toEqual([]);
      expect(released).toBe(false);
      // The replay holding the marker has reached the browser and is held.
      await expect
        .poll(() =>
          frames.some(({ message }) =>
            (typeof message === "string" ? message : message.toString("utf8")).includes(marker),
          ),
        )
        .toBe(true);
      await expect(page.getByText(marker)).toHaveCount(0);
      await expectNoBranchLink(page);
      expect(calls).toEqual([]);
      await expectDenied(page, tabs, () => activate(cached, mobile), calls);
      expect(forge).toEqual({ hits: [], stale: [] });

      released = true;
      for (const { socket, message } of frames.splice(0)) socket.send(message);
      // The replay is applied before the rows are checked again.
      await expect(page.getByText(marker)).toBeVisible();
      await expect(transcriptBranch(page, ssh.eventId)).toBeVisible();
      await expectNoBranchLink(page);
      await expectDenied(
        page,
        tabs,
        () => activate(transcriptBranch(page, v35.eventId), mobile),
        calls,
      );
      await expectDenied(
        page,
        tabs,
        () => activate(transcriptBranch(page, ssh.eventId), mobile),
        calls,
      );
      await showSidebar(page, mobile);
      await expectDenied(page, tabs, () => activate(sidebarBranch(page), mobile), calls);
      await expectNoBranchLink(page);
      expect(forge).toEqual({ hits: [], stale: [] });
      await s.runtime.close();
    });
  });
}

async function shareMarkdown(
  page: Page,
  s: Pick<Scenario, "projectId" | "taskId" | "client">,
  owner: string | { draftId: string },
  name: string,
) {
  const { projectId, taskId } = s;
  const response = await page.request.post(baseURL() + "/api/upload", {
    multipart: {
      projectId,
      ...(typeof owner === "string" ? { taskId: owner } : owner),
      file: {
        name,
        mimeType: "text/markdown",
        buffer: Buffer.from("Shared notes with [source](file://README.md)."),
      },
    },
  });
  expect(response.ok()).toBe(true);
  const { id } = (await response.json()) as { id: string };
  await s.client.e2e.injectChatMessage.mutate({
    projectId,
    taskId,
    kind: "user",
    text: "[" + name + "](upload://" + id + ")",
  });
  return id;
}

async function viewSharedUpload(page: Page, taskId: string, id: string) {
  await openTask(page, taskId, false);
  await page
    .locator('a[href="upload://' + id + '"]')
    .first()
    .click();
}

async function loginTeammate(client: Client, peer: BrowserContext) {
  const suffix = uniqueSuffix();
  const email = "peer-" + suffix + "@example.com";
  await client.e2e.seedCollidingGitEmailMember.mutate({
    email,
    handle: "peer" + suffix,
    gitEmail: "git-" + email,
  });
  const reader = await peer.newPage();
  await loginViaApi(reader, { email, password: "password12345" });
  const teammate = createTrpcClient(
    baseURL(),
    (await peer.cookies()).map((c) => c.name + "=" + c.value).join("; "),
  );
  return { reader, teammate };
}

function userFrames(reader: Page) {
  const frames: string[] = [];
  reader.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname === "/ws/user")
      socket.on("framereceived", ({ payload }) => frames.push(String(payload)));
  });
  return frames;
}

function hasListNotice(frames: string[], projectId: string) {
  return frames.some((frame) => {
    const signal = parseUserSignalJson(frame);
    return signal?.type === "taskListChanged" && signal.projectId === projectId;
  });
}

test("shared Markdown renders without access to the private manager task", async ({
  page,
  request,
  browser,
}) => {
  const seed = await seedUser(request, "shared");
  const s = await scenario(page, seed);
  const release = Promise.withResolvers<undefined>();
  const peer = await browser.newContext({ baseURL: baseURL() });
  try {
    const { projectId, client } = s;
    const manager = await client.task.createManager.mutate({
      projectId,
      brief: "Private notes",
      commandId: crypto.randomUUID(),
    });
    const id = await shareMarkdown(page, s, manager.taskId, "notes.md");
    const { reader, teammate } = await loginTeammate(client, peer);
    await expect(
      teammate.task.taskMetaSlice.query({ projectId, taskId: manager.taskId }),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
    expect(await teammate.upload.viewer.query({ id })).toMatchObject({
      type: "markdown",
      taskId: null,
      isDraft: false,
    });
    const other = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: "other-" + uniqueSuffix(),
    });
    const frames = userFrames(reader);
    const held = Promise.withResolvers<undefined>();
    let reads = 0;
    await reader.route("**/api/trpc/*upload.viewer**", async (route) => {
      reads++;
      const response = await route.fetch();
      held.resolve(undefined);
      await release.promise;
      await route.fulfill({ response }).catch(() => undefined);
    });
    await viewSharedUpload(reader, s.taskId, id);
    await held.promise;
    await client.task.createManager.mutate({
      projectId: other.id,
      brief: "Unrelated",
      commandId: crypto.randomUUID(),
    });
    await expect.poll(() => hasListNotice(frames, other.id)).toBe(true);
    release.resolve(undefined);
    await expect(reader.getByText("Shared notes with", { exact: false })).toBeVisible();
    await expect(reader.locator('a[href="file://README.md"]')).toBeVisible();
    expect(reads).toBe(1);
  } finally {
    release.resolve(undefined);
    await peer.close();
    await s.runtime.close();
  }
});

test("converted uploads open files on the saved base only while proved", async ({
  page,
  request,
}) => {
  const s = await scenario(page, await seedUser(request, "upload"), undefined, true);
  try {
    await checkOpenUpload(page, s, async () => {
      await s.fixture({ kind: "retire", projectId: s.projectId, remoteId: s.remoteId });
    });
  } finally {
    await s.runtime.close();
  }
});

async function watchFileLinks(page: Page) {
  await page.addInitScript(() => {
    const opened: string[] = [];
    Reflect.set(window, "__openedUrls", opened);
    window.open = (url?: string | URL) => {
      opened.push(String(url));
      return null;
    };
  });
  const file = page.locator('a[href="file://README.md"]');
  const opened = () => page.evaluate(() => Reflect.get(window, "__openedUrls") as string[]);
  return { file, opened };
}

for (const mode of ["one attached remote", "sibling default", "delayed first reply"]) {
  test(
    "private Manager adoption revokes a shared draft: " + mode,
    async ({ page, request, browser }) => {
      test.setTimeout(60000);
      const s = await projectScenario(page, await seedUser(request, "adopt"));
      const peer = await browser.newContext({ baseURL: baseURL() });
      const release = Promise.withResolvers<undefined>();
      const releaseFirst = Promise.withResolvers<undefined>();
      try {
        const { client, projectId, fixture } = s;
        const siblingDefault = mode === "sibling default";
        const delayFirst = mode === "delayed first reply";
        if (siblingDefault)
          await fixture({ kind: "sibling-default", projectId, ...SIBLING, convert: true });
        const firstRemote = {
          repoUrl: A.repoUrl,
          defaultBranch: siblingDefault ? "new-base" : "master",
        };
        const sibling = { repoUrl: SIBLING.repoUrl, defaultBranch: "new-base" };
        const initial = siblingDefault ? sibling : firstRemote;
        expect(await fixture({ kind: "shape", projectId })).toMatchObject({
          ...initial,
          remotes: expect.arrayContaining([
            { ...firstRemote, isDefault: !siblingDefault, state: "attached" },
            ...(siblingDefault ? [{ ...sibling, isDefault: true, state: "attached" }] : []),
          ]),
        });
        const draftId = crypto.randomUUID();
        const id = await shareMarkdown(page, s, { draftId }, "draft.md");
        const { reader, teammate } = await loginTeammate(client, peer);
        const frames = userFrames(reader);
        const { file, opened } = await watchFileLinks(reader);
        const destination = initial.repoUrl + "/blob/" + initial.defaultBranch + "/README.md";
        const expected = delayFirst ? [] : [destination];
        const first = Promise.withResolvers<string>();
        const held = Promise.withResolvers<string>();
        let reads = 0;
        await reader.route("**/api/trpc/*upload.viewer**", async (route) => {
          const index = reads++;
          const response = await route.fetch();
          if (index === 0) {
            first.resolve(await response.text());
            if (delayFirst) await releaseFirst.promise;
          } else {
            held.resolve(await response.text());
            await release.promise;
          }
          await route.fulfill({ response }).catch(() => undefined);
        });
        await viewSharedUpload(reader, s.taskId, id);
        expect(await first.promise).toContain(initial.repoUrl);
        const open = async () => {
          await file.click();
          return opened();
        };
        if (!delayFirst) await expect.poll(open).toEqual(expected);
        frames.length = 0;
        const title = "Private notes " + uniqueSuffix();
        const manager = await client.task.createManager.mutate({
          projectId,
          draftId,
          commandId: crypto.randomUUID(),
          brief: title + "\n\n[draft](upload://" + id + ")",
        });
        await expect.poll(() => hasListNotice(frames, projectId)).toBe(true);
        if (delayFirst) expect(reads).toBe(1);
        releaseFirst.resolve(undefined);
        const body = await held.promise;
        expect(body).not.toContain(manager.taskId);
        expect(body).not.toContain(title);
        expect(body).not.toContain(initial.repoUrl);
        expect(await open()).toEqual(expected);
        await expect(
          reader.getByText("This upload’s repository link is unavailable").first(),
        ).toBeVisible();
        const refreshed = reader.waitForResponse(
          (r) => r.url().includes("upload.viewer") && r.url().includes(id),
        );
        release.resolve(undefined);
        expect((await refreshed).ok()).toBe(true);
        await expect(
          teammate.task.taskMetaSlice.query({ projectId, taskId: manager.taskId }),
        ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
        expect(await client.upload.viewer.query({ id })).toMatchObject({
          taskId: manager.taskId,
          isDraft: false,
        });
        expect(await teammate.upload.viewer.query({ id })).toMatchObject({
          taskId: null,
          isDraft: false,
          baseBranch: null,
          repoUrl: null,
          defaultBranch: null,
        });
        await expect(reader.getByText("Shared notes with", { exact: false })).toBeVisible();
        expect(await open()).toEqual(expected);
        expect(frames.join("")).not.toContain(manager.taskId);
        expect(frames.join("")).not.toContain(title);
      } finally {
        releaseFirst.resolve(undefined);
        release.resolve(undefined);
        await peer.close();
        await s.runtime.close();
      }
    },
  );
}

test("draft adoption by an Other task cannot reuse a quick-create preview", async ({
  page,
  request,
}) => {
  const s = await scenario(page, await seedUser(request, "draft"), undefined, true);
  try {
    await s.fixture({ kind: "sibling-default", projectId: s.projectId, ...SIBLING, convert: true });
    const { file, opened } = await watchFileLinks(page);
    await openTask(page, s.taskId, false);
    await openQuickCreate(page, s.projectId);
    await page.getByTestId("quick-create-deliverable-answer").click();
    const form = page
      .getByRole("dialog")
      .filter({ has: page.getByTestId("quick-create-deliverable-answer") });
    await form.getByTestId("slash-file-input").setInputFiles({
      name: "notes.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("Draft notes with [source](file://README.md)."),
    });
    const attachment = form.locator('[contenteditable="true"] a[href^="upload://"]');
    await expect(attachment).toBeVisible();
    const id = (await attachment.getAttribute("href"))?.slice("upload://".length);
    if (!id) throw new Error("Missing draft upload ID");
    const draft = await s.client.upload.viewer.query({ id });
    expect(draft.taskId).toBeNull();
    expect(draft.repoUrl).toBe(SIBLING.repoUrl);
    await attachment.click();
    await file.click();
    const expected = [SIBLING.repoUrl + "/blob/new-base/README.md"];
    expect(await opened()).toEqual(expected);
    await page.keyboard.press("Escape");
    await expect(file).toHaveCount(0);
    const preview = await page.context().newPage();
    const other = await watchFileLinks(preview);
    await s.client.e2e.injectChatMessage.mutate({
      projectId: s.projectId,
      taskId: s.taskId,
      kind: "user",
      text: "[draft](upload://" + id + ")",
    });
    await viewSharedUpload(preview, s.taskId, id);
    await other.file.click();
    expect(await other.opened()).toEqual(expected);
    const refresh = preview.waitForResponse(
      (r) => r.url().includes("upload.viewer") && r.url().includes(id),
    );
    await openQuickCreate(page, s.projectId);
    const create = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && response.url().includes("task.createQuick"),
    );
    await page.getByRole("button", { name: "Create & open" }).click();
    expect((await create).ok()).toBe(true);
    await expect
      .poll(async () => (await s.client.upload.viewer.query({ id })).taskId)
      .not.toBeNull();
    const adopted = page
      .getByRole("textbox", { name: "Brief" })
      .locator('a[href="upload://' + id + '"]');
    await expect(adopted).toBeVisible();
    const task = await s.client.upload.viewer.query({ id });
    expect(task.taskId).toBeTruthy();
    expect(task.repoUrl).toBeNull();
    expect((await refresh).ok()).toBe(true);
    await other.file.click();
    await expect(preview.getByText("This upload’s repository link is unavailable")).toBeVisible();
    expect(await other.opened()).toEqual(expected);
    await preview.close();
    const read = page.waitForResponse(
      (r) => r.url().includes("upload.viewer") && r.url().includes(id),
    );
    await adopted.click();
    expect((await read).ok()).toBe(true);
    await file.click();
    await expect(page.getByText("This upload’s repository link is unavailable")).toBeVisible();
    expect(await opened()).toEqual(expected);
  } finally {
    await s.runtime.close();
  }
});

async function checkOpenUpload(page: Page, s: Scenario, revoke: () => Promise<void>) {
  const { projectId, taskId } = s;
  await s.fixture({ kind: "sibling-default", projectId, ...SIBLING, convert: true });
  const { file, opened } = await watchFileLinks(page);
  const id = await shareMarkdown(page, s, taskId, "pinned.md");
  await viewSharedUpload(page, taskId, id);
  await file.click();
  const original = [A.repoUrl + "/blob/master/README.md"];
  expect(await opened()).toEqual(original);

  const refreshed = page.waitForResponse(
    (response) =>
      response.url().includes("upload.viewer") && response.url().includes(id) && response.ok(),
  );
  await revoke();
  await refreshed;
  await file.click();
  await expect(page.getByText("This upload’s repository link is unavailable")).toBeVisible();
  expect(await opened()).toEqual(original);

  await viewSharedUpload(page, taskId, await shareMarkdown(page, s, taskId, "history.md"));
  await file.click();
  expect(await opened()).toEqual([]);
  await expect(page.getByText("This upload’s repository link is unavailable")).toBeVisible();
}

async function coveredScenario(page: Page, user: Seed) {
  const s = await scenario(
    page,
    user,
    {
      verifyGitPatRepository: ({ repoUrl }) => ({
        ok: true,
        value: {
          gitProvider: "github",
          repoUrl,
          repoId: A.forgeRepoId,
          owner: { login: "fixture", email: null, userId: "4242" },
          expiresAt: null,
          membershipExpiresAt: null,
        },
      }),
    },
    true,
  );
  const { client, projectId, runtime } = s;
  try {
    await client.runtimePref.set.mutate({ projectId, runtimeId: runtime.runtimeId });
    await client.accountGitPat.create.mutate({
      accountId: user.organizationId,
      gitProvider: "github",
      repoUrls: [A.repoUrl],
      access: { mode: "selected_projects", projectIds: [projectId] },
      token: await sealForAccount(client, user.organizationId, "synthetic-forge-read"),
    });
    return s;
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

test("converted coordinator badge follows a fresh pinned fetch on runtime reconnect", async ({
  page,
  request,
}) => {
  const s = await coveredScenario(page, await seedUser(request, "badge"));
  const { client, projectId, taskId } = s;
  let runtime = s.runtime;
  try {
    const agentId = String(s.agentId);
    const observe = (behind: number) =>
      runtime.sendSignal({
        type: "BranchStatus",
        agentId,
        branch: BRANCH,
        baseBranch: "master",
        ahead: 1,
        behind,
      });
    await observe(1);
    await openTask(page, taskId, false);
    const heading = page.getByTestId("sidebar-git-heading");
    await expect(heading).toBeVisible();
    await expect(heading).toContainText("↓1");
    await s.fixture({ kind: "sibling-default", projectId, ...SIBLING, convert: true });
    expect(await client.project.get.query({ id: projectId })).toMatchObject({
      repoUrl: SIBLING.repoUrl,
      defaultBranch: "new-base",
    });
    runtime = await s.reconnect();
    await runtime.sendSignal({ type: "RepoFetchDue", agentId });
    const fetch = await runtime.waitForCommand(
      (command): command is Extract<RuntimeCommandBody, { type: "FetchRepo" }> =>
        command.type === "FetchRepo",
    );
    expect(fetch).toMatchObject({
      agentId,
      repoUrl: A.repoUrl,
      verifiedOwner: {
        provider: "github",
        forgeOrigin: "https://github.com",
        repositoryId: A.forgeRepoId,
      },
    });
    await observe(4);
    await expect(heading).toContainText("↓4");
    await expect(heading).toHaveAccessibleName("Git: 4 behind / 1 ahead of origin/master");
    runtime.assertNoErrors();
  } finally {
    await runtime.close();
  }
});

test.describe("historical branch links — desktop lifecycle", () => {
  let seed: Seed;
  test.beforeAll(async ({ request }) => {
    seed = await seedUser(request, "l");
  });

  test("[real router] nothing asks on load or reload; an open travels alone beside a same-tick Fetch; null denies; retry asks again", async ({
    page,
  }) => {
    const s = await scenario(page, seed, undefined, true);
    const pushed = await s.push("none", "a");
    const posts: { path: string; batched: boolean }[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (request.method() !== "POST" || !url.pathname.startsWith("/api/trpc/")) return;
      posts.push({
        path: decodeURIComponent(url.pathname.slice("/api/trpc/".length)),
        batched: url.searchParams.has("batch"),
      });
    });
    const calls = captureResolver(page);
    const tabs = trackTabs(page.context());
    await openTask(page, s.taskId, false);
    await expect(sidebarBranch(page)).toBeVisible();
    await page.reload();
    await expect(sidebarBranch(page)).toBeVisible();
    expect(calls).toEqual([]);

    await page.getByRole("button", { name: "Git actions" }).click();
    // Fetch stays disabled until the task's readiness loads.
    await expect(page.getByRole("menuitem", { name: "Fetch" })).toBeEnabled();
    const branch = await sidebarBranch(page).elementHandle();
    const before = posts.length;
    // Both clicks in one task: the Fetch mutation is queued for batching first.
    await page.getByRole("menuitem", { name: "Fetch" }).evaluate((fetchControl, branchControl) => {
      if (!(fetchControl instanceof HTMLElement) || !(branchControl instanceof HTMLElement)) {
        throw new Error("controls missing");
      }
      if (fetchControl.getAttribute("aria-disabled") === "true" || !branchControl.isConnected) {
        throw new Error("controls not ready");
      }
      fetchControl.click();
      branchControl.click();
    }, branch);
    await expect.poll(() => posts.length - before).toBe(2);
    expect([...posts.slice(before)].sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: "task.gitFetch", batched: true },
      { path: RESOLVER, batched: false },
    ]);
    expect(calls.at(-1)?.body).toEqual(
      superjson.serialize({ taskId: s.taskId, artifactId: pushed.artifactId }),
    );
    expect(await calls.at(-1)?.reply).toEqual({ status: 200, data: null });
    await expect.poll(() => tabs.at(-1)?.isClosed()).toBe(true);
    await expect(page.getByText(DENIED).first()).toBeVisible();
    await expect(sidebarBranch(page)).toContainText(BRANCH);
    // Fetch keeps its menu open; close it so the retry reaches the row.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expectDenied(page, tabs, () => sidebarBranch(page).click(), calls);
    expect(calls).toHaveLength(2);
    await s.runtime.close();
  });

  test("[simulated reply] a held reply is dropped after in-app navigation, reload, projectChanged and projectListChanged", async ({
    page,
  }) => {
    const s = await scenario(page, seed);
    await s.push("none", "a");
    const other = await s.client.task.create.mutate({
      projectId: s.projectId,
      workflowId: s.workflowId,
      slug: `other-${uniqueSuffix()}`,
      title: "Another task",
      content: "Elsewhere",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    const forge = await forgeRoutes(page.context());
    const hold = await holdResolver(page);
    await openTask(page, s.taskId, false);

    // [real router transition] In-app navigation to another task.
    await expectHeldReplyDropped(page, hold, forge, sidebarBranch(page), async () => {
      await page.getByTestId(`sidebar-task-link-${other.id}`).first().click();
      await expect(sidebarBranch(page)).toHaveCount(0);
    });
    await page.getByTestId(`sidebar-task-link-${s.taskId}`).first().click();
    await expect(sidebarBranch(page)).toBeVisible();

    await expectHeldReplyDropped(page, hold, forge, sidebarBranch(page), async () => {
      await page.reload();
    });
    await suppressToastPointerEvents(page);
    await expect(sidebarBranch(page)).toBeVisible();

    // [real router transition] A real remote change publishes projectChanged.
    await expectHeldReplyDropped(page, hold, forge, sidebarBranch(page), async () => {
      await s.fixture({ kind: "sibling-default", projectId: s.projectId, ...SIBLING });
    });
    // [simulated access signal]
    await expectHeldReplyDropped(page, hold, forge, sidebarBranch(page), async () => {
      await s.fixture({ kind: "access-signal", projectId: s.projectId });
    });
    expect(forge).toEqual({ hits: [], stale: [] });
    await s.runtime.close();
  });

  test("[simulated close] a held reply is dropped when the task socket closes with a policy violation", async ({
    page,
  }) => {
    const s = await scenario(page, seed);
    await s.push("none", "a");
    const sockets: WebSocketRoute[] = [];
    await page.routeWebSocket(/\/ws\/ui(?:\?|$)/, (socket) => {
      socket.connectToServer();
      sockets.push(socket);
    });
    const forge = await forgeRoutes(page.context());
    const hold = await holdResolver(page);
    await openTask(page, s.taskId, false);
    await expect.poll(() => sockets.length).toBeGreaterThan(0);
    await expectHeldReplyDropped(page, hold, forge, sidebarBranch(page), async () => {
      await sockets.at(-1)?.close({ code: 1008, reason: "Authorization revoked" });
    });
    await s.runtime.close();
  });

  test("[simulated reply] a withdrawn-access error closes the tab and says so", async ({
    page,
  }) => {
    const s = await scenario(page, seed);
    await s.push("none", "a");
    const forge = await forgeRoutes(page.context());
    const hold = await holdResolver(page);
    await openTask(page, s.taskId, false);
    const opened = page.context().waitForEvent("page");
    await sidebarBranch(page).click();
    const tab = await opened;
    await hold.refuse(await hold.next());
    await expect.poll(() => tab.isClosed()).toBe(true);
    await expect(page.getByText(DENIED).first()).toBeVisible();
    await expect(sidebarBranch(page)).toContainText(BRANCH);
    expect(forge).toEqual({ hits: [], stale: [] });
    await s.runtime.close();
  });

  for (const reply of ["verified", "withdrawn"] as const) {
    test(`[simulated reply] a ${reply} reply after the reserved tab went to an app page leaves that page loaded and open`, async ({
      page,
    }) => {
      const s = await scenario(page, seed);
      await s.push("none", "a");
      const forge = await forgeRoutes(page.context());
      const hold = await holdResolver(page);
      await openTask(page, s.taskId, false);
      const opened = page.context().waitForEvent("page");
      await sidebarBranch(page).click();
      const tab = await opened;
      const route = await hold.next();
      // The user takes the reserved tab elsewhere in the app before the reply.
      await tab.goto(`${baseURL()}/api/go/task/${s.taskId}`);
      await expect(sidebarBranch(tab)).toBeVisible();
      const loaded = tab.url();
      const answered = route.request().response();
      if (reply === "verified") await hold.answer(route, VERIFIED_URL);
      else await hold.refuse(route);
      await answered;
      // The opener has handled the reply once its next frames have run.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                resolve();
              });
            });
          }),
      );
      expect(tab.isClosed()).toBe(false);
      expect(tab.url()).toBe(loaded);
      await expect(sidebarBranch(tab)).toBeVisible();
      expect(forge).toEqual({ hits: [], stale: [] });
      await tab.close();
      await s.runtime.close();
    });
  }

  test("[simulated stall] a stalled sidebar, v35 or SSH open ends at its deadline; a retry asks afresh and the late reply changes nothing; closing the blank tab frees the row", async ({
    page,
  }) => {
    const s = await scenario(page, seed);
    await s.fixture({ kind: "sibling-default", projectId: s.projectId, ...SIBLING });
    await s.push("none", "a");
    const v35 = await s.push("v35", "b");
    const forge = await forgeRoutes(page.context());
    const hold = await holdResolver(page);
    // Browser time advances across three deadlines while the server clock
    // stays real. Keep live channels from hitting their silence watchdogs.
    const sockets = new Set<WebSocketRoute>();
    await page.routeWebSocket(/\/ws\/(user|ui)(?:\?|$)/, (socket) => {
      socket.connectToServer();
      sockets.add(socket);
    });
    const keepAlive = () => {
      for (const socket of sockets) socket.send(WS_KEEPALIVE_FRAME);
    };
    await page.clock.install();
    await openTask(page, s.taskId, false);
    await expect(transcriptBranch(page, v35.eventId)).toBeVisible();
    const ssh = await s.push("ssh", "c");
    await expect(transcriptBranch(page, ssh.eventId)).toBeVisible();
    await expect(sidebarBranch(page)).toHaveAttribute("data-artifact-id", ssh.artifactId);
    await expect(sidebarBranch(page)).toBeVisible();
    keepAlive();
    await expectStallThenRetry(page, hold, forge, sidebarBranch(page), {
      taskId: s.taskId,
      artifactId: ssh.artifactId,
    });
    for (const eventId of [v35.eventId, ssh.eventId]) {
      keepAlive();
      await expectStallThenRetry(page, hold, forge, transcriptBranch(page, eventId), {
        taskId: s.taskId,
        eventId,
      });
    }

    // Closing the blank tab gives up on that open: the next click asks afresh.
    const opened = page.context().waitForEvent("page");
    await sidebarBranch(page).click();
    const abandoned = await opened;
    const abandonedReply = await hold.next();
    await abandoned.close();
    const reopened = page.context().waitForEvent("page");
    await sidebarBranch(page).click();
    const retryTab = await reopened;
    const retry = await hold.next();
    await hold.answer(abandonedReply, VERIFIED_URL);
    expect(retryTab.url()).toBe("about:blank");
    expect(forge.hits).toHaveLength(3);
    await hold.answer(retry, VERIFIED_URL);
    await retryTab.waitForURL(VERIFIED_URL);
    await expect(sidebarBranch(page)).not.toHaveAttribute("aria-busy", "true");
    await retryTab.close();
    expect(forge.hits).toHaveLength(4);
    expect(forge.stale).toEqual([]);
    await s.runtime.close();
  });

  test("[real router] with A retired and no repository left, a retained PR does not hide the branch, and its opens are denied before and after reload", async ({
    page,
  }) => {
    const s = await coveredScenario(page, seed);
    const pushed = await s.push("none", "a");
    const pr = await s.client.e2e.injectPrArtifact.mutate({
      projectId: s.projectId,
      taskId: s.taskId,
      forgeRepoId: A.forgeRepoId,
      prNumber: 77,
      prUrl: `${A.repoUrl}/pull/77`,
      providerId: "77",
      ciState: "none",
    });
    const prRow = page.locator(`[data-testid="pr-row"][data-artifact-id="${pr.artifactId}"]`);
    const forge = await forgeRoutes(page.context());
    const tabs = trackTabs(page.context());
    const calls = captureResolver(page);
    await openTask(page, s.taskId, false);
    // With the Git controls, the PR stands in for its branch.
    await expect(page.getByRole("button", { name: "Git actions" })).toBeVisible();
    await expect(prRow).toBeVisible();
    await expect(sidebarBranch(page)).toHaveCount(0);

    // The loaded section stays as it is until the answer without a repository lands.
    const asked = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const holdMeta = async (route: Route) => {
      if (route.request().url().includes("task.taskMetaSlice")) {
        asked.resolve(undefined);
        await release.promise;
      }
      await route.fallback();
    };
    await page.route("**/api/trpc/**", holdMeta);
    try {
      await s.fixture({ kind: "retire", projectId: s.projectId, remoteId: s.remoteId });
      await asked.promise;
      await expect(page.getByRole("button", { name: "Git actions" })).toBeVisible();
      await expect(prRow.getByRole("link")).toHaveCount(1);
      await expect(sidebarBranch(page)).toHaveCount(0);
    } finally {
      release.resolve(undefined);
      await page.unroute("**/api/trpc/**", holdMeta);
    }
    for (const reload of [false, true]) {
      if (reload) {
        await page.reload();
        await suppressToastPointerEvents(page);
      }
      await expect(sidebarBranch(page)).toContainText(BRANCH);
      await expect(page.getByRole("heading", { name: "Git", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Git actions" })).toHaveCount(0);
      await expect(prRow).toContainText("#77");
      await expect(prRow.getByRole("link")).toHaveCount(0);
      await expectDenied(page, tabs, () => sidebarBranch(page).click(), calls);
      expect(calls.at(-1)?.body).toEqual(
        superjson.serialize({ taskId: s.taskId, artifactId: pushed.artifactId }),
      );
      await expect(sidebarBranch(page)).toContainText(BRANCH);
      await expectNoBranchLink(page);
      if (!reload) {
        await page.screenshot({ path: test.info().outputPath("retained-branch-desktop.png") });
      }
    }
    expect(calls).toHaveLength(2);
    expect(forge).toEqual({ hits: [], stale: [] });
    await s.runtime.close();
  });

  test("[real router] auth loss closes a pending open before the sign-in page loads", async ({
    page,
  }) => {
    const s = await scenario(page, seed, undefined, true);
    await s.push("none", "a");
    const forge = await forgeRoutes(page.context());
    const hold = await holdResolver(page);
    await openTask(page, s.taskId, false);
    let releaseLogin!: () => void;
    const loginHeld = new Promise<void>((resolve) => {
      releaseLogin = resolve;
    });
    let loginRequested = false;
    await page.route(/\/login(?:\?|$)/, async (route) => {
      loginRequested = true;
      await loginHeld;
      await route.continue().catch(() => undefined);
    });
    await expectHeldReplyDropped(
      page,
      hold,
      forge,
      sidebarBranch(page),
      async () => {
        await page.getByRole("button", { name: "Git actions" }).click();
        const fetchItem = page.getByRole("menuitem", { name: "Fetch" });
        await expect(fetchItem).toBeEnabled();
        await page.context().clearCookies();
        // Any RPC now answers UNAUTHORIZED. A background request may get there
        // first, start the held sign-in navigation and close the menu, so the
        // click neither waits for the item nor for the page to settle: it
        // presses Fetch only if the menu is still open.
        await page
          .evaluate(() => {
            const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find(
              (control) => control.textContent.trim() === "Fetch",
            );
            if (item instanceof HTMLElement) item.click();
          })
          // The held sign-in navigation may already be replacing the document.
          .catch((error: Error) => {
            if (!/context was destroyed/i.test(error.message)) throw error;
          });
        await expect.poll(() => loginRequested).toBe(true);
      },
      false,
    );
    releaseLogin();
    await page.waitForURL(/\/login\?/);
    await expect(page.getByText(DENIED)).toHaveCount(0);
    await s.runtime.close();
  });

  test("[simulated reply] sign-out closes a pending open and refuses new ones until the next sign-in", async ({
    page,
  }) => {
    const s = await scenario(page, seed);
    await s.push("none", "a");
    const forge = await forgeRoutes(page.context());
    const hold = await holdResolver(page);
    const tabs = trackTabs(page.context());
    await openTask(page, s.taskId, false);
    let releaseSignOut!: () => void;
    const signOutHeld = new Promise<void>((resolve) => {
      releaseSignOut = resolve;
    });
    await page.route("**/api/auth/sign-out", async (route) => {
      await signOutHeld;
      await route.continue().catch(() => undefined);
    });

    await expectHeldReplyDropped(page, hold, forge, sidebarBranch(page), async () => {
      await page.getByTestId("sidebar-account-menu-trigger").click();
      await page.getByTestId("sidebar-account-menu-sign-out").click();
    });
    // While sign-out is still in flight, a click opens nothing and asks nothing.
    const before = { tabs: tabs.length, held: hold.held.length };
    await sidebarBranch(page).dispatchEvent("click");
    expect({ tabs: tabs.length, held: hold.held.length }).toEqual(before);

    releaseSignOut();
    await page.waitForURL(/\/login(?:\?|$)/);
    // Back in without a reload: the next session opens branches again.
    await signInThroughForm(page, seed);
    await page.waitForURL("**/home");
    await page.getByTestId(`sidebar-task-link-${s.taskId}`).first().click();
    await expect(sidebarBranch(page)).toBeVisible();
    const opened = page.context().waitForEvent("page");
    await sidebarBranch(page).click();
    const tab = await opened;
    await hold.answer(await hold.next(), VERIFIED_URL);
    await tab.waitForURL(VERIFIED_URL);
    expect(forge.hits).toHaveLength(1);
    await s.runtime.close();
  });
});

for (const mobile of [false, true]) {
  test.describe(`SSH push on a task pinned to another host — ${mobile ? "mobile" : "desktop"}`, () => {
    if (mobile) test.use({ viewport: MOBILE, isMobile: true, hasTouch: true });
    let seed: Seed;
    test.beforeAll(async ({ request }) => {
      seed = await seedUser(request, mobile ? "sm" : "sd");
    });

    test("[real router] the key is sealed for the task's remote host, and the page never reads the task setup", async ({
      page,
    }) => {
      const s = await scenario(page, seed);
      // The task moves to B on gitlab.com; the project's default stays on github.com.
      const B = { repoUrl: "https://gitlab.com/acme/b", forgeRepoId: "303" };
      await s.client.e2e.attachProjectRemote.mutate({
        projectId: s.projectId,
        name: "b",
        repoUrl: B.repoUrl,
        defaultBranch: "develop",
        forgeRepoId: B.forgeRepoId,
      });
      const pinned = await s.fixture({
        kind: "pin",
        saveBase: true,
        projectId: s.projectId,
        taskId: s.taskId,
        repoUrl: B.repoUrl,
        gitProvider: "gitlab",
        forgeRepoId: B.forgeRepoId,
      });
      const bRemoteId = "remoteId" in pinned ? pinned.remoteId : undefined;
      const setup = await s.client.task.repositorySetup.query({
        projectId: s.projectId,
        taskId: s.taskId,
      });
      expect(setup.remoteId).toBe(bRemoteId);
      expect(setup.remotes.find((remote) => remote.id === bRemoteId)?.webUrl).toBe(B.repoUrl);
      const fallback = setup.remotes.find((remote) => remote.isDefault);
      expect(fallback?.id).not.toBe(bRemoteId);
      expect(new URL(fallback?.webUrl ?? "https://invalid.test").hostname).toBe("github.com");
      await s.client.e2e.injectCommitArtifact.mutate({
        projectId: s.projectId,
        taskId: s.taskId,
        sha: "c0ffee0123456789abcdef0123456789abcdef01",
        branch: `unc/${s.taskId}/coordinator`,
        message: "feat: change to push over SSH",
        changedFiles: [{ path: "src/b.ts", kind: "modified", additions: 1, deletions: 0 }],
      });

      const gate = await gateCommandProcedure(page, "task.gitPushWithSshKey");
      const sent: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (!url.pathname.startsWith("/api/trpc/")) return;
        sent.push(...decodeURIComponent(url.pathname.slice("/api/trpc/".length)).split(","));
      });
      try {
        await openTask(page, s.taskId, mobile);
        if (mobile)
          await page.getByRole("button", { name: "Open task panel", exact: true }).click();
        await expect(
          page.getByRole("button", { name: "Commit: feat: change to push over SSH" }),
        ).toBeVisible();
        await page.getByRole("button", { name: "Git actions" }).click();
        const item = page.getByRole("menuitem", { name: "Push with SSH key…" });
        await expect(item).toBeEnabled();
        await item.click();
        // The menu closes as the dialog opens: nothing behind the dialog sits
        // past a phone's right edge, widening the viewport it is centred in.
        await expect
          .poll(() =>
            page.evaluate(
              () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
            ),
          )
          .toBe(0);
        const dialog = page.getByRole("dialog", { name: "Push branch via SSH" });
        await dialog
          .getByRole("textbox", { name: "SSH private key" })
          .fill("-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n-----END OPENSSH PRIVATE KEY-----");
        const before = sent.length;
        await dialog.getByRole("button", { name: "Push", exact: true }).click();
        await expect.poll(() => gate.calls.length).toBe(1);
        expect(sent.slice(before, sent.indexOf("task.gitPushWithSshKey", before))).toContain(
          "account.publicKey",
        );
        expect(sent).toContain("task.taskMetaSlice");
        expect(sent).not.toContain("task.repositorySetup");
        const envelope = gate.calls[0]?.input.sshPrivateKey;
        expect(envelope).toMatchObject({
          bind: { purpose: "ssh-key", target: "ssh://gitlab.com", label: "" },
        });
        expect(gate.calls[0]?.input).toMatchObject({
          projectId: s.projectId,
          taskId: s.taskId,
          expectedRoute: { remoteId: bRemoteId, webUrl: B.repoUrl },
        });
        const answered = page.waitForResponse((response) =>
          new URL(response.url()).pathname.includes("task.gitPushWithSshKey"),
        );
        gate.release("refuse");
        await answered;
      } finally {
        await gate.dispose();
        await s.runtime.close();
      }
    });
  });
}
