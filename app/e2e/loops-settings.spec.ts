import { gateCommandProcedure, REFUSAL_MESSAGE } from "./helpers/command-outbox";
import { z } from "zod";
import superjson from "superjson";
import { isJsonObject, jsonValueSchema } from "@/lib/json-value";
import type { EventAvailability } from "@/server/integrations/routing/registry";
import { createHmac } from "node:crypto";
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import { installSignalGate, publishUserSignal } from "./helpers/remote-fixtures";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { fillMilkdown } from "./helpers/editor";
import {
  connectFakeRuntime,
  type FakeProviderOpResults,
  type FakeRuntime,
} from "./helpers/fake-runtime";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { readInvitationToken, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { openProjectSettings } from "./helpers/sidebar";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { createTrpcClient } from "./helpers/trpc-client";
import { chooseConditionPath, chooseOption } from "./helpers/loop-select";
import { expectAlignedPopup } from "./helpers/popup-geometry";

const unique = () => crypto.randomUUID().replaceAll("-", "").slice(0, 14);
const origin = () => {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Missing Playwright origin");
  return value;
};
async function authenticatedClient(page: Page) {
  return createTrpcClient(
    origin(),
    (await page.context().cookies()).map((c) => c.name + "=" + c.value).join("; "),
  );
}
async function setup(
  page: Page,
  request: APIRequestContext,
  options: { repo?: boolean; providerOps?: FakeProviderOpResults } = {},
) {
  const id = unique();
  const user = await seedAuthUserAndOrg(request, {
    email: "loops-" + id + "@example.com",
    password: "password12345",
    handle: "loops-" + id,
    organizationHandle: "loops-" + id,
  });
  await loginViaApi(page, user);
  const client = await authenticatedClient(page);
  const projectInput = { accountId: user.organizationId, slug: "loops-" + id };
  const project = options.repo
    ? await client.e2e.seedRepositoryProject.mutate({
        ...projectInput,
        repo: {
          repoUrl: "https://github.com/torvalds/linux",
          defaultBranch: "master",
          gitProvider: "github",
          forgeRepoId: "1",
        },
      })
    : await client.projectRemotes.createForAccount.mutate(projectInput);
  const role = await client.role.create.mutate({
    projectId: project.id,
    name: "Coordinator",
    description: "Loop E2E",
    systemPrompt: "Coordinate",
    agent: { type: "claude", model: "sonnet" },
  });
  if (!role) throw new Error("Role missing");
  const workflow = await client.workflow.create.mutate({
    projectId: project.id,
    name: "Loop-workflow",
    coordinatorRoleId: role.id,
    roleIds: [],
  });
  if (!workflow) throw new Error("Workflow missing");
  const runtime = await connectFakeRuntime(client, origin(), {
    ackCommands: true,
    name: "Incoming runtime",
    results: {
      ProviderOp: {
        deleteWebhook: () => ({ ok: true, value: null }),
        validateCredentials: () => ({
          ok: true,
          value: { login: "fixture-owner", email: "fixture-owner@unc.invalid", repoId: "456" },
        }),
        ...options.providerOps,
      },
    },
  });
  const self = await client.user.getSelf.query();
  if (!self) throw new Error("Missing signed-in user");
  await client.e2e.setWebhookTransportFake.mutate({ projectId: project.id, enabled: true });
  await gotoResolved(page, origin() + "/api/go/project/" + project.id);
  await suppressToastPointerEvents(page);
  await openProjectSettings(page, project.id, "loops");
  await expect(page.getByTestId("settings-modal-tab-loops")).toHaveText("Loops");
  await expect(page.getByTestId("settings-modal-tab-templates")).toHaveCount(0);
  return { client, project, workflow, user, self, runtime };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
type FixtureEventAvailability = Record<"request" | "reply", EventAvailability>;
function eventAvailability(
  state: EventAvailability["state"],
  message: string | null = null,
): EventAvailability {
  return {
    state,
    message,
    reasonCode: state === "available" ? null : "fixture_" + state,
    checkedAt: null,
  };
}
/** Real fixture authority and saves; only the browser's capability projection is scripted. */
async function availabilityFixture(page: Page, f: Fixture, primary: FixtureEventAvailability) {
  await f.client.e2e.registerFixtureTrigger.mutate({ projectId: f.project.id });
  const connections = await f.client.loop.listConnections.query({
    projectId: f.project.id,
    authorityKind: "e2e_loop_fixture",
  });
  if (connections.length !== 1) throw new Error("Missing availability connection fixture");
  const alternateKey = f.project.id + "-alternate";
  const state: {
    primary: FixtureEventAvailability;
    alternate: FixtureEventAvailability | null;
    pending: { entered: () => void; wait: Promise<undefined> } | null;
  } = { primary, alternate: null, pending: null };
  await page.route("**/api/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const paths = decodeURIComponent(url.pathname.split("/api/trpc/")[1] ?? "").split(",");
    const inputs = jsonValueSchema.parse(JSON.parse(url.searchParams.get("input") ?? "{}"));
    // The editor batches one listConnections per authority kind; patch the fixture's entry.
    const index = paths.findIndex((path, i) => {
      if (path !== "loop.listConnections") return false;
      const input = isJsonObject(inputs) ? (inputs[String(i)] ?? null) : null;
      const config = isJsonObject(input) ? (input.json ?? null) : null;
      return isJsonObject(config) && config.authorityKind === "e2e_loop_fixture";
    });
    if (index < 0 || route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    const response = await route.fetch();
    const pending = state.pending;
    state.pending = null;
    if (pending) {
      pending.entered();
      await pending.wait;
    }
    const body = z.array(jsonValueSchema).parse(await response.json());
    const options = connections.map((connection) => ({
      ...connection,
      eventAvailability: state.primary,
    }));
    if (state.alternate)
      options.push({
        key: alternateKey,
        label: "Alternate fixture connection",
        provider: "e2e_loop_fixture",
        authorityConfig: { id: alternateKey },
        eventAvailability: state.alternate,
      });
    body[index] = jsonValueSchema.parse({ result: { data: superjson.serialize(options) } });
    await route.fulfill({ response, json: body });
  });
  return {
    state,
    alternateKey,
    holdNext() {
      const entered = Promise.withResolvers<undefined>();
      const released = Promise.withResolvers<undefined>();
      state.pending = {
        entered: () => {
          entered.resolve(undefined);
        },
        wait: released.promise,
      };
      return {
        entered: entered.promise,
        release: () => {
          released.resolve(undefined);
        },
      };
    },
  };
}
async function reopenLoops(page: Page, f: Fixture) {
  const viewport = page.viewportSize();
  if (viewport && viewport.width < 640)
    await page.setViewportSize({ width: 1280, height: viewport.height });
  await page.reload();
  await openProjectSettings(page, f.project.id, "loops");
  if (viewport) await page.setViewportSize(viewport);
}
async function settingsTab(page: Page, label: string, tab: string) {
  if ((page.viewportSize()?.width ?? 1280) < 640) {
    await page.getByRole("combobox", { name: "Settings section" }).click();
    await page.getByRole("option", { name: label, exact: true }).click();
  } else await page.getByTestId(`settings-modal-tab-${tab}`).click();
}
async function chooseForgeField(page: Page, form: Locator, label: string, name: string) {
  await form.getByRole("combobox", { name: label, exact: true }).click();
  const option = page.getByRole("option", { name, exact: true });
  await expect(option).toBeVisible();
  await option.click();
}
async function seedAvailabilityLoop(f: Fixture, eventTypes: string[]) {
  return f.client.loop.create.mutate({
    projectId: f.project.id,
    name: "Availability fixture",
    action: "create",
    runAsUserId: f.self.id,
    workflowId: f.workflow.id,
    runtimeId: f.runtime.runtimeId,
    trigger: {
      provider: "e2e_loop_fixture",
      eventTypes,
      authorityConfig: { id: f.project.id },
    },
    config: { title: "Availability fixture", product: "other" },
  });
}
async function execution(page: Page, f: Fixture) {
  await page.getByTestId("task-setup-workflow-trigger").click();
  await page.getByTestId("task-setup-workflow-option-" + f.workflow.id).click();
  await page.getByTestId("task-setup-workflow-trigger").click();
  await chooseOption(page.getByTestId("loop-runtime-routing"), "runtime");
  await chooseOption(page.getByTestId("loop-runtime"), f.runtime.runtimeId);
}
async function replaceMilkdown(scope: Locator, text: string) {
  const editor = scope.locator('[contenteditable="true"]').first();
  await editor.press("ControlOrMeta+A");
  await editor.press("Backspace");
  await fillMilkdown(scope, text);
}
async function paste(scope: Locator, text: string) {
  const editor = scope.locator('[contenteditable="true"]').first();
  await editor.focus();
  await editor.evaluate((element, text) => {
    const clipboard = new DataTransfer();
    clipboard.setData("text/plain", text);
    element.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }),
    );
  }, text);
}
/** Types a prefix into the condition path picker's search and picks the narrowed option. */
async function humanConditionPath(
  trigger: Locator,
  prefix: string,
  path: string,
  evidence: string,
) {
  const page = trigger.page();
  await trigger.click();
  const search = page.getByPlaceholder("Search fields...");
  await search.pressSequentially(prefix, { delay: 50 });
  const testId = await trigger.getAttribute("data-testid");
  const option = page.getByTestId(`${testId ?? ""}-option-${path}`);
  await expect(option).toBeVisible();
  await screenshot(page, evidence + "-completion");
  await option.click();
  await expect(trigger).toHaveAttribute("data-value", path);
  // The popup fades out before it unmounts: a picker opened meanwhile would
  // find this one's search field and type into it.
  await expect(search).toHaveCount(0);
}
async function noHorizontalScroll(page: Page, scope: Locator) {
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1);
  expect(
    await scope.evaluate((element) => element.scrollWidth - element.clientWidth),
  ).toBeLessThanOrEqual(1);
  await expect
    .poll(async () =>
      scope.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return bounds.left >= -1 && bounds.right <= window.innerWidth + 1;
      }),
    )
    .toBe(true);
}
async function settingsTableLayout(page: Page, section: Locator, width: number) {
  await page.setViewportSize({ width, height: 900 });
  const table = section.locator('[data-slot="table"]');
  await expect(table).toHaveCSS("display", width === 1280 ? "table" : "block");
  await noHorizontalScroll(page, section.locator('[data-slot="table-container"]'));
  if (width === 1280) {
    await expect(table.locator("thead")).toBeVisible();
    for (const header of await table.locator("th").all()) {
      await noHorizontalScroll(page, header);
    }
  } else {
    await expect(table.locator("thead")).toBeHidden();
  }
}
async function readableEventLabel(label: Locator, text: string) {
  await expect(label).toHaveText(text);
  await label.scrollIntoViewIfNeeded();
  expect(
    await label.evaluate((element) => ({
      fits:
        element.scrollWidth <= element.clientWidth + 1 &&
        element.scrollHeight <= element.clientHeight + 1,
      ellipsis: getComputedStyle(element).textOverflow === "ellipsis",
    })),
  ).toEqual({ fits: true, ellipsis: false });
}
async function screenshot(page: Page, name: string, mask: Locator[] = []) {
  const path = test.info().outputPath(name + ".png");
  await page.screenshot({ path, fullPage: true, mask });
  await test.info().attach(name, { path, contentType: "image/png" });
}
async function memberPage(browser: Browser, request: APIRequestContext, f: Fixture) {
  const id = unique();
  const member = await seedAuthUserAndOrg(request, {
    email: "member-" + id + "@example.com",
    password: "password12345",
    handle: "member-" + id,
    organizationHandle: "member-" + id,
  });
  await f.client.invitation.create.mutate({
    accountId: f.user.organizationId,
    identifier: member.email,
    role: "member",
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await loginViaApi(page, member);
  const client = await authenticatedClient(page);
  await client.invitation.accept.mutate({ token: await readInvitationToken(member.email) });
  await gotoResolved(page, origin() + "/api/go/project/" + f.project.id);
  await suppressToastPointerEvents(page);
  await openProjectSettings(page, f.project.id, "loops");
  return { page, context, client };
}
test.describe("Loops settings", () => {
  test.describe.configure({ timeout: 240_000 });
  let runtime: FakeRuntime | null = null;
  let incompatibleRuntime: FakeRuntime | null = null;
  let pageErrors: Error[] = [];
  test.beforeEach(({ page }) => {
    pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error));
  });
  test.afterEach(async () => {
    await incompatibleRuntime?.close();
    incompatibleRuntime = null;
    if (runtime) {
      await runtime.close();
      runtime = null;
    }
    expect(pageErrors.map((error) => error.stack ?? error.message)).toEqual([]);
  });

  test("unsupported forge loops show a disabled switch and tell users how to enable them", async ({
    page,
    request,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    const repo = await f.client.e2e.seedForgeConnection.mutate({
      projectId: f.project.id,
      workflowId: f.workflow.id,
      runtimeId: f.runtime.runtimeId,
      provider: "gitlab",
      auth: "pat",
      selfHostedGitlab: true,
      installationId: Math.floor(Math.random() * 1_000_000_000) + 1,
      fixtureOrigin: "http://127.0.0.1:1",
      repoPath: "acme/api",
    });
    const { status } = await f.client.projectRemotes.forgeAutomation.query({
      accountId: f.user.organizationId,
      projectId: f.project.id,
      remoteId: repo.remoteId,
    });
    const integrationId = status.connectionKey?.replace(/^git_pat:/, "");
    if (!integrationId) throw new Error("Missing GitLab connection");
    const eventType = "gitlab.pr.updated";
    const loop = await f.client.loop.create.mutate({
      projectId: f.project.id,
      action: "follow_up",
      name: "Self-hosted GitLab follow-up",
      runAsUserId: f.self.id,
      trigger: {
        provider: "gitlab",
        eventTypes: [eventType],
        authorityConfig: {
          via: "account_pat",
          integrationId,
          repository: { host: new URL(repo.repoUrl).host, id: repo.repoId },
        },
      },
      config: { ownerResolver: "task_code", messages: { [eventType]: "Follow-up {event.text}" } },
    });
    await reopenLoops(page, f);
    async function expectUnsupportedSwitch(control: Locator) {
      await expect(control).toBeDisabled();
      await expect(control).toHaveAttribute("aria-checked", "false");
      await control.locator("..").hover();
      await expect(
        page
          .locator('[data-slot="tooltip-content"][data-open]')
          .filter({ hasText: "GitLab sign-in isn't configured" }),
      ).toBeVisible();
      await page.mouse.move(0, 0);
    }
    await expectUnsupportedSwitch(page.getByTestId(`loop-enabled-${loop.id}`));
    await page.getByTestId(`loop-row-${loop.id}`).click();
    await expectUnsupportedSwitch(page.getByTestId("loop-enabled"));
  });

  test("Run as uses measured end alignment while a condition Select starts at its trigger", async ({
    page,
    request,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    await page.getByTestId("loops-create").click();
    await chooseOption(page.getByTestId("loop-run-as"), "");
    const runAs = page.getByTestId("loop-run-as");
    await runAs.click();
    const selectPopup = page.locator('[data-slot="select-content"][data-open]');
    await expectAlignedPopup(runAs, selectPopup, "end");
    await page.keyboard.press("Escape");
    await expect(selectPopup).toHaveCount(0);
    await chooseOption(page.getByTestId("loop-provider"), "webhook");
    await page.getByTestId("loop-sample-payload").fill(JSON.stringify({ message: "Release" }));
    await page.getByTestId("loop-add-condition").click();
    await chooseConditionPath(page.getByTestId("loop-condition-path-0"), "payload.message");
    const operator = page.getByTestId("loop-condition-op-0");
    await operator.click();
    await expectAlignedPopup(operator, selectPopup, "start");
    await page.keyboard.press("Escape");
    await expect(selectPopup).toHaveCount(0);
  });

  async function checkedSchedule(page: Page, request: APIRequestContext) {
    const gate = await installSignalGate(page);
    const f = await setup(page, request, { repo: true });
    runtime = f.runtime;
    const preview = Promise.withResolvers<undefined>();
    const allowPreview = Promise.withResolvers<undefined>();
    let saves = 0;
    function hold(exists: boolean) {
      const arrived = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const verdict = { exists, arrived, release };
      pending = verdict;
      return verdict;
    }
    let pending: ReturnType<typeof hold> | undefined;
    await page.route("**/api/trpc/**", async (route) => {
      const url = new URL(route.request().url());
      const names = decodeURIComponent(url.pathname.split("/api/trpc/")[1] ?? "").split(",");
      if (names.includes("loop.create") || names.includes("loop.publish")) saves++;
      if (
        names.includes("loop.previewSchedule") &&
        !url.searchParams.get("input")?.includes('"from"')
      ) {
        const response = await route.fetch();
        preview.resolve(undefined);
        await allowPreview.promise;
        return route.fulfill({ response });
      }
      const index = names.indexOf("project.checkBranchExists");
      if (index === -1) return route.continue();
      expect(names.filter((name) => name === "project.checkBranchExists")).toHaveLength(1);
      const check = pending;
      const exists = check?.exists ?? true;
      if (check) {
        check.arrived.resolve(undefined);
        await check.release.promise;
      }
      const result = { result: { data: superjson.serialize({ exists }) } };
      if (!url.searchParams.has("batch")) return route.fulfill({ json: result });
      // Keep all co-batched metadata real; only the provider branch verdict is controlled.
      const response = await route.fetch();
      const batch = z.array(z.unknown()).parse(await response.json());
      expect(batch).toHaveLength(names.length);
      batch[index] = result;
      await route.fulfill({ json: batch });
    });
    await page.getByTestId("loops-create").click();
    await page.getByTestId("loop-name").fill("Checked schedule");
    await chooseOption(page.getByTestId("loop-provider"), "schedule");
    await page.getByTestId("loop-schedule-cron").fill("15 8 * * MON");
    await page.getByTestId("loop-schedule-timezone").fill("Europe/London");
    await fillMilkdown(page.getByTestId("loop-title"), "Weekly report");
    await execution(page, f);
    await page.getByTestId("loop-product-code").click();
    const save = page.getByTestId("loop-save");
    const branch = page.getByTestId("loop-base-branch");
    const first = page.waitForResponse((r) => r.url().includes("project.checkBranchExists"));
    await branch.fill("release");
    await first;
    await expect(save).toBeEnabled();
    const switchDefault = (repoUrl: string, forgeRepoId: string) =>
      f.client.e2e.historicalBranchFixture.mutate({
        kind: "sibling-default",
        projectId: f.project.id,
        repoUrl,
        forgeRepoId,
      });
    return {
      f,
      gate,
      save,
      branch,
      hold,
      switchDefault,
      preview,
      allowPreview,
      saves: () => saves,
    };
  }

  test("a held default branch check cannot authorize a Loop on the replacement repository", async ({
    page,
    request,
  }) => {
    const { f, gate, save, branch, hold, switchDefault, preview, allowPreview, saves } =
      await checkedSchedule(page, request);
    await save.click();
    await preview.promise;
    await gate.hold(f.project.id);
    const replacement = hold(false);
    try {
      await switchDefault("https://github.com/other/demo", "782");
      await gate.received("projectChanged");
      await replacement.arrived.promise;
      await expect(save).toBeDisabled();
      await expect(branch).toHaveValue("release");
      await page.getByTestId("loop-name").fill("Edited schedule");
      allowPreview.resolve(undefined);
      await expect(page.getByText("Check the base branch and save again.").first()).toBeVisible();
      expect(saves()).toBe(0);
    } finally {
      allowPreview.resolve(undefined);
      replacement.release.resolve(undefined);
      await gate.release();
    }
    const missing = page.getByText("Base branch does not exist");
    await expect(missing).toBeVisible();
    await expect(save).toBeDisabled();
    const restored = hold(true);
    try {
      await switchDefault("https://github.com/third/demo", "783");
      await restored.arrived.promise;
      await expect(save).toBeDisabled();
      await expect(page.getByText("Checking base branch…")).toBeVisible();
      await expect(missing).toHaveCount(0);
    } finally {
      restored.release.resolve(undefined);
    }
    await expect(save).toBeEnabled();
    await expect(missing).toHaveCount(0);
    await expect(branch).toHaveValue("release");
    await expect(page.getByTestId("loop-name")).toHaveValue("Edited schedule");
    await save.click();
    await expect(page.getByTestId("loop-editor")).toBeHidden();
    expect(saves()).toBe(1);
    expect(await f.client.loop.list.query({ projectId: f.project.id })).toContainEqual(
      expect.objectContaining({ name: "Edited schedule" }),
    );
  });

  for (const timing of ["before", "after"]) {
    test(`disabled warm branch check cannot authorize a Loop when A replies ${timing} flush`, async ({
      page,
      request,
    }) => {
      const { f, gate, save, branch, hold, switchDefault, preview, allowPreview, saves } =
        await checkedSchedule(page, request);
      const projectId = f.project.id;
      const signal = () => publishUserSignal(page, { kind: "projectChanged", projectId });
      const flush = () => page.waitForRequest((r) => r.url().includes("project.list"));
      const a = hold(true);
      try {
        // Drain the first signal's batch while its positive refresh is held.
        const firstFlush = flush();
        await signal();
        await Promise.all([a.arrived.promise, firstFlush]);
        await expect(save).toBeDisabled();
        await page.getByTestId("loop-product-other").click();
        await expect(branch).toBeHidden();
        await page.getByTestId("loop-name").fill("Retained schedule");
        await gate.hold(projectId);
        await switchDefault("https://github.com/other/demo", "782");
        await gate.received("projectChanged");
        if (timing === "after") {
          const secondFlush = flush();
          await gate.release();
          await secondFlush;
        }
        const old = page.waitForResponse((r) => r.url().includes("project.checkBranchExists"));
        a.release.resolve(undefined);
        await (await old).finished();
        const b = hold(false);
        try {
          await page.getByTestId("loop-product-code").click();
          await expect(branch).toHaveValue("release");
          await expect(page.getByText("Checking base branch…")).toBeVisible();
          await b.arrived.promise;
          await expect(save).toBeDisabled();
          expect(saves()).toBe(0);
        } finally {
          b.release.resolve(undefined);
        }
        await expect(page.getByText("Base branch does not exist")).toBeVisible();
        await expect(save).toBeDisabled();
        const retry = hold(true);
        try {
          await signal();
          await retry.arrived.promise;
          await expect(save).toBeDisabled();
          expect(saves()).toBe(0);
        } finally {
          retry.release.resolve(undefined);
        }
        await expect(save).toBeEnabled();
        await expect(branch).toHaveValue("release");
        await expect(page.getByTestId("loop-name")).toHaveValue("Retained schedule");
        await save.click();
        await preview.promise;
        expect(saves()).toBe(0);
        allowPreview.resolve(undefined);
        await expect(page.getByTestId("loop-editor")).toBeHidden();
        expect(saves()).toBe(1);
        expect(await f.client.loop.list.query({ projectId })).toContainEqual(
          expect.objectContaining({ name: "Retained schedule" }),
        );
      } finally {
        a.release.resolve(undefined);
        allowPreview.resolve(undefined);
        await gate.release();
      }
    });
  }

  test("Require plan approval is offered for Code loops and for conversation Other loops", async ({
    page,
    request,
  }) => {
    const f = await setup(page, request, { repo: true });
    runtime = f.runtime;
    const conversation = await f.client.workflow.create.mutate({
      projectId: f.project.id,
      name: "Approval-conversation",
      coordinatorRoleId: f.workflow.coordinatorRoleId,
      roleIds: [],
      isCollabWorkflow: true,
    });
    if (!conversation) throw new Error("Missing conversation workflow");
    await reopenLoops(page, f);
    await page.getByTestId("loops-create").click();
    await page.getByTestId("loop-product-code").click();
    const approval = page.getByRole("switch", { name: "Require plan approval", exact: true });
    const chooseWorkflow = async (id: string) => {
      await page.getByTestId("task-setup-workflow-trigger").click();
      await page.getByTestId("task-setup-workflow-option-" + id).click();
      await page.getByTestId("task-setup-workflow-trigger").click();
    };
    const facilitatorCopy =
      "The coordinator submits a plan for your approval before creating child tasks.";
    const coordinatorCopy = "The coordinator waits for your approval before executing its plan.";
    // A Code loop offers plan approval for either workflow; a conversation
    // workflow's facilitator plans its child tasks.
    await chooseWorkflow(conversation.id);
    await expect(page.getByTestId("loop-editor")).toContainText("Check in dev server");
    await expect(approval).toBeVisible();
    await expect(page.getByTestId("loop-editor")).toContainText(facilitatorCopy);
    await chooseWorkflow(f.workflow.id);
    await expect(approval).toBeVisible();
    await expect(page.getByTestId("loop-editor")).toContainText(coordinatorCopy);
    // An Other loop offers it only for a conversation workflow.
    await page.getByTestId("loop-product-other").click();
    await expect(page.getByTestId("loop-editor")).not.toContainText("Check in dev server");
    await expect(approval).toHaveCount(0);
    await chooseWorkflow(conversation.id);
    await expect(approval).toBeVisible();
    await expect(page.getByTestId("loop-editor")).toContainText(facilitatorCopy);
  });

  test("runtime routing offers Initiator and a deleted fixed runtime needs repair", async ({
    page,
    request,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    await f.client.e2e.registerFixtureTrigger.mutate({ projectId: f.project.id });
    const saved = await seedAvailabilityLoop(f, ["request"]);
    await reopenLoops(page, f);
    await page.getByTestId(`loop-row-${saved.id}`).click();
    await expect(page.getByTestId("loop-editor")).toContainText("Runs on the selected runtime.");
    await expect(page.getByTestId("loop-editor")).not.toContainText(
      "refused when they have no eligible one",
    );
    await chooseOption(page.getByTestId("loop-runtime-routing"), "initiator");
    await expect(page.getByTestId("loop-runtime")).toHaveCount(0);
    await expect(page.getByTestId("loop-editor")).toContainText(
      "Runs on the triggering person's Dedicated runtime; refused when they have no eligible one.",
    );
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor")).toBeHidden();
    expect((await f.client.loop.get.query({ loopId: saved.id })).revision).toMatchObject({
      runtimeRouting: "initiator",
      runtimeId: null,
    });
    await page.getByTestId(`loop-row-${saved.id}`).click();
    await chooseOption(page.getByTestId("loop-runtime-routing"), "runtime");
    await expect(page.getByTestId("loop-editor")).toContainText("Runs on the selected runtime.");
    await chooseOption(page.getByTestId("loop-runtime"), f.runtime.runtimeId);
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor")).toBeHidden();
    await f.runtime.close();
    runtime = null;
    await f.client.runtime.delete.mutate({ id: f.runtime.runtimeId });
    await reopenLoops(page, f);
    await expect(page.getByTestId(`loop-row-${saved.id}`)).toContainText(
      "Needs a runtime — choose a runtime.",
    );
    expect((await f.client.loop.get.query({ loopId: saved.id })).revision?.runtimeId).toBeNull();
    await page.getByTestId(`loop-row-${saved.id}`).click();
    await expect(page.getByTestId("loop-no-runtime")).toHaveText("No runtime available");
    await page.getByRole("group", { name: "No runtime available", exact: true }).hover();
    await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(
      "Ask an admin to add a Shared runtime or dedicate one to you in this organization.",
    );
    await expect(page.getByTestId("loop-runtime")).toHaveCount(0);
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor-footer-error")).toHaveText(
      "Needs a runtime — choose a runtime.",
    );
    // A new loop misses only its runtime: Save moves to the text in the
    // picker's place, whose tooltip says what to do.
    await reopenLoops(page, f);
    await page.getByTestId("loops-create").click();
    await chooseOption(page.getByTestId("loop-provider"), "e2e_loop_fixture");
    await page.getByTestId("task-setup-workflow-trigger").click();
    await page.getByTestId("task-setup-workflow-option-" + f.workflow.id).click();
    await page.getByTestId("task-setup-workflow-trigger").click();
    await page.getByTestId("loop-save").press("Enter");
    await expect(page.getByTestId("loop-required-summary")).toHaveText("Choose runtime to save");
    await expect(
      page.getByRole("group", { name: "No runtime available", exact: true }),
    ).toBeFocused();
    const reason = page.locator('[data-slot="tooltip-content"][data-open]');
    await expect(reason).toContainText("Choose a runtime");
    await expect(reason).toContainText("Ask an admin to add a Shared runtime");
  });

  for (const width of [1280, 900, 390]) {
    test(`explicit forge setup, permissions and invalid workflow — ${String(width)}`, async ({
      page,
      request,
      browser,
    }) => {
      const probe: NonNullable<FakeProviderOpResults["probe"]> = () => ({
        ok: true,
        value: { gitProvider: "github", defaultBranch: "main", repoId: null },
      });
      const f = await setup(page, request, { providerOps: { probe } });
      runtime = f.runtime;
      await page.setViewportSize({ width, height: 900 });
      const notice = page.getByTestId("forge-automation-notice");
      await expect(notice).toHaveCount(0);
      const forge = await f.client.e2e.seedForgeConnection.mutate({
        projectId: f.project.id,
        workflowId: f.workflow.id,
        runtimeId: f.runtime.runtimeId,
        provider: "github",
        auth: "pat",
        installationId: Math.floor(Math.random() * 1000000000) + 1,
        fixtureOrigin: "http://127.0.0.1:1",
        providerUserId: String(Math.floor(Math.random() * 1_000_000_000) + 100),
        repoPath: "acme/api",
      });
      await reopenLoops(page, f);
      await expect(notice).toContainText("Forge automation not configured");
      const repositoryLink = notice.getByRole("button", { name: "Repository & Git", exact: true });
      const row = page
        .locator(`[id="forge-${forge.remoteId}"]`)
        .getByTestId("forge-automation-row");
      const configure = row.getByRole("button", { name: "Configure", exact: true });
      const change = row.getByTestId("forge-automation-change");
      const openRepository = () => repositoryLink.click();
      await expect(repositoryLink).toBeEnabled();
      await expect(repositoryLink).toHaveClass(/btn-attention/);
      await expect(page.getByRole("button", { name: "Forge events", exact: true })).toHaveClass(
        /btn-ghost/,
      );
      await expect(notice).toContainText(
        "Choose a runtime, workflows and member to activate forge automation.",
      );
      const member = await memberPage(browser, request, f);
      const selectedRunAs = await member.client.user.getSelf.query();
      if (!selectedRunAs) throw new Error("Missing selected member");
      try {
        await member.page.setViewportSize({ width, height: 900 });
        const memberNotice = member.page.getByTestId("forge-automation-notice");
        await expect(memberNotice).toContainText("Forge automation not configured");
        await expect(memberNotice).toContainText(
          "Choose a runtime, workflows and member to activate forge automation.",
        );
        await memberNotice.getByRole("button", { name: "Repository & Git", exact: true }).click();
        const memberRow = member.page
          .locator(`[id="forge-${forge.remoteId}"]`)
          .getByTestId("forge-automation-row");
        await expect(memberRow).toContainText("Ask an organization admin to manage automation.");
        await expect(memberRow.getByRole("button", { name: "Configure", exact: true })).toHaveCount(
          0,
        );
      } finally {
        await member.context.close();
      }
      const conversation = await f.client.workflow.create.mutate({
        projectId: f.project.id,
        name: "Chosen-conversation",
        coordinatorRoleId: f.workflow.coordinatorRoleId,
        roleIds: [],
        isCollabWorkflow: true,
      });
      if (!conversation) throw new Error("Missing conversation workflow");
      const blocked = await f.client.runtime.create.mutate({
        accountId: f.user.organizationId,
        assigneeUserId: f.self.id,
        name: "Incoming runtime",
      });
      incompatibleRuntime = await connectFakeRuntime(f.client, origin(), {
        created: blocked,
        ackCommands: true,
        results: { ProviderOp: { probe } },
      });
      await reopenLoops(page, f);
      await openRepository();
      await configure.click();
      const form = page.getByTestId("forge-automation-form");
      async function expectFieldError(label: string, message: string) {
        const field = form.getByRole("combobox", { name: label, exact: true });
        await expect(field).toHaveAttribute("aria-invalid", "true");
        await field.hover();
        await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(message);
      }
      await expect(page.getByText("Connect forge automation", { exact: true })).toBeVisible();
      await expect(form.getByRole("button", { name: "Connect", exact: true })).toBeDisabled();
      for (const label of ["Runtime", "Code workflow", "Conversation workflow", "Run as"])
        await expect(form.getByRole("combobox", { name: label, exact: true })).toHaveText(/Choose/);
      await chooseForgeField(page, form, "Runtime", "Incoming runtime (Dedicated)");
      await chooseForgeField(page, form, "Code workflow", f.workflow.name);
      await chooseForgeField(page, form, "Conversation workflow", conversation.name);
      await chooseForgeField(page, form, "Run as", selectedRunAs.name);
      await form.getByRole("button", { name: "Connect", exact: true }).click();
      await expectFieldError(
        "Runtime",
        "A dedicated runtime can only run tasks created by its assignee — choose a shared runtime or use Initiator routing.",
      );
      for (const label of ["Code workflow", "Conversation workflow", "Run as"])
        await expect(form.getByRole("combobox", { name: label, exact: true })).toHaveAttribute(
          "aria-invalid",
          "false",
        );
      await screenshot(page, `forge-connect-runtime-error-${String(width)}`);
      await chooseForgeField(page, form, "Runtime", "Incoming runtime (Shared)");
      await screenshot(page, `forge-connect-${String(width)}`);
      await form.getByRole("button", { name: "Connect", exact: true }).click();
      await expect(form).toHaveCount(0);
      await expect(page.getByTestId("forge-automation-notice")).toHaveCount(0);
      await expect(
        row.getByText(`Connection defaults: Runtime: Incoming runtime · Code: ${f.workflow.name}`, {
          exact: true,
        }),
      ).toBeVisible();
      await expect(
        row.getByText(`Conversation: ${conversation.name} · Run as: ${selectedRunAs.name}`, {
          exact: true,
        }),
      ).toBeVisible();
      for (const name of ["Reconnect", "Change", "Edit loops"])
        await expect(row.getByRole("button", { name, exact: true })).toHaveClass(/btn-ghost/);
      if (width < 640) {
        await expect(row).toHaveCSS("flex-direction", "column");
        await expect
          .poll(async () =>
            row.evaluate((element) => {
              const summary = element.firstElementChild?.getBoundingClientRect();
              const controls = element.lastElementChild?.getBoundingClientRect();
              return Boolean(summary && controls && controls.top >= summary.bottom);
            }),
          )
          .toBe(true);
      }
      await change.click();
      await expect(form.getByRole("combobox", { name: "Runtime", exact: true })).toContainText(
        "Incoming runtime",
      );
      await expect(
        form.getByRole("combobox", { name: "Code workflow", exact: true }),
      ).toContainText(f.workflow.name);
      await expect(
        form.getByRole("combobox", { name: "Conversation workflow", exact: true }),
      ).toContainText(conversation.name);
      await expect(form.getByRole("combobox", { name: "Run as", exact: true })).toContainText(
        selectedRunAs.name,
      );
      await expect(form.getByRole("alert")).toHaveCount(0);
      await form.getByRole("button", { name: "Cancel", exact: true }).click();
      const before = await f.client.loop.list.query({ projectId: f.project.id });
      expect(
        before
          .filter((loop) => loop.action === "create")
          .flatMap((loop) => loop.subscription?.eventTypes ?? [])
          .sort(),
      ).toEqual(
        [
          ...["comment.created", "issue.updated", "pr.updated", "review.submitted"].flatMap(
            (event) => [`github.${event}`, `github.${event}`],
          ),
          "github.issue.updated",
        ].sort(),
      );
      expect(
        before
          .filter((loop) => loop.action === "follow_up")
          .flatMap((loop) => loop.subscription?.eventTypes ?? [])
          .sort(),
      ).toEqual(
        ["comment.created", "review.submitted", "ci", "deployment", "release", "tag"]
          .map((event) => `github.${event}`)
          .sort(),
      );
      const reconnectResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().includes("projectRemotes.connectForgeAutomation"),
      );
      await page.getByRole("button", { name: "Reconnect", exact: true }).click();
      const reconnected = await reconnectResponse;
      expect(reconnected.ok()).toBe(true);
      expect(reconnected.request().postDataJSON()).toMatchObject({
        "0": { json: { remoteId: forge.remoteId } },
      });
      expect(z.array(jsonValueSchema).parse(await reconnected.json())).toMatchObject([
        { result: { data: { json: { configured: true } } } },
      ]);
      await expect(page.getByRole("button", { name: "Reconnect", exact: true })).toBeEnabled();
      await expect(row).toContainText(`Code: ${f.workflow.name}`);
      await screenshot(page, `forge-configured-buttons-${String(width)}`);
      await settingsTab(page, "Loops", "loops");
      await expect(page.getByTestId("forge-automation-notice")).toHaveCount(0);
      expect(await f.client.loop.list.query({ projectId: f.project.id })).toEqual(before);
      await expect(
        f.client.workflow.delete.mutate({ projectId: f.project.id, id: f.workflow.id }),
      ).rejects.toThrow("current loop heads");
      const replacement = await f.client.workflow.create.mutate({
        projectId: f.project.id,
        name: "Replacement-code",
        coordinatorRoleId: f.workflow.coordinatorRoleId,
        roleIds: [],
      });
      if (!replacement) throw new Error("Missing replacement workflow");
      await f.client.e2e.seedArchivedForgeWorkflow.mutate({
        projectId: f.project.id,
        workflowId: f.workflow.id,
      });
      await expect(page.getByTestId("forge-automation-notice")).toContainText(
        `Code workflow “${f.workflow.name}” is archived.`,
      );
      await expect(page.getByRole("button", { name: "Edit loops", exact: true })).toHaveCount(0);
      await expect(page.getByTestId("loop-invalid").first()).toContainText("Invalid");
      await expect(page.getByTestId("loop-invalid").first()).toContainText("archived");
      const label = before.find((row) => row.systemKey?.endsWith(":issue-label"));
      if (!label) throw new Error("Missing issue seed");
      await page.getByTestId(`loop-row-${label.id}`).click();
      await expect(page.getByText(/Invalid · Workflow.*archived/).first()).toBeVisible();
      await screenshot(page, `forge-invalid-${String(width)}`);
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await expect(page.getByRole("button", { name: "Reconnect", exact: true })).toHaveCount(0);
      await openRepository();
      await change.click();
      await expect(
        form.getByRole("combobox", { name: "Code workflow", exact: true }),
      ).toContainText("Unavailable choice");
      await expectFieldError("Code workflow", `Code workflow “${f.workflow.name}” is archived.`);
      await expect(form.getByRole("button", { name: "Connect", exact: true })).toBeDisabled();
      await screenshot(page, `forge-change-archived-${String(width)}`);
      await chooseForgeField(page, form, "Code workflow", replacement.name);
      await expect(
        form.getByRole("combobox", { name: "Code workflow", exact: true }),
      ).toHaveAttribute("aria-invalid", "false");
      await form.getByRole("button", { name: "Connect", exact: true }).click();
      await expect(form).toHaveCount(0);
      await expect(page.getByTestId("forge-automation-notice")).toHaveCount(0);
      expect(
        (
          await f.client.projectRemotes.forgeAutomation.query({
            accountId: f.user.organizationId,
            projectId: f.project.id,
            remoteId: forge.remoteId,
          })
        ).status,
      ).toMatchObject({ state: "configured", choices: { implementWorkflowId: replacement.id } });
      const repaired = await f.client.loop.list.query({ projectId: f.project.id });
      for (const loop of repaired) {
        expect(loop.invalidReason).toBeNull();
        if (loop.action === "create")
          expect(loop.revision?.workflowId).toBe(
            loop.systemKey?.endsWith(":converse") ? conversation.id : replacement.id,
          );
      }
      await expect(row).toBeVisible();
      await expect(row.getByTestId("forge-automation-change")).toBeVisible();
      await expect(page.getByTestId("forge-automation-row")).toContainText(
        `Code: ${replacement.name}`,
      );
      await screenshot(page, `forge-change-recovered-${String(width)}`);
      await settingsTab(page, "Loops", "loops");
      const selectedMembership = (
        await f.client.member.list.query({ accountId: f.user.organizationId })
      ).find((row) => row.userId === selectedRunAs.id);
      if (!selectedMembership) throw new Error("Missing selected membership");
      await f.client.member.remove.mutate({
        accountId: f.user.organizationId,
        memberId: selectedMembership.memberId,
      });
      await expect(page.getByTestId("forge-automation-notice")).toContainText(
        "Run as member is no longer in this organization.",
      );
      await expect(page.getByTestId("loop-invalid").first()).toBeVisible();
      await expect(page.getByRole("button", { name: "Reconnect", exact: true })).toHaveCount(0);
      await openRepository();
      await change.click();
      await expect(form.getByRole("combobox", { name: "Run as", exact: true })).toContainText(
        "Unavailable choice",
      );
      await expectFieldError("Run as", "Run as member is no longer in this organization.");
      await screenshot(page, `forge-change-departed-${String(width)}`);
      await chooseForgeField(page, form, "Run as", f.self.name);
      await form.getByRole("button", { name: "Connect", exact: true }).click();
      await expect(form).toHaveCount(0);
      await expect(page.getByTestId("forge-automation-notice")).toHaveCount(0);
      const reauthorized = await f.client.loop.list.query({ projectId: f.project.id });
      expect(
        reauthorized.every(
          (loop) => loop.revision?.runAsUserId === f.self.id && !loop.invalidReason,
        ),
      ).toBe(true);
      const owner = { accountId: f.user.organizationId, projectId: f.project.id };
      const sibling = await f.client.e2e.attachProjectRemote.mutate({
        projectId: f.project.id,
        name: "sibling",
        repoUrl: "https://github.com/acme/changed",
        defaultBranch: "main",
        forgeRepoId: "8",
      });
      await f.client.projectRemotes.setDefault.mutate({
        ...owner,
        remoteId: sibling.id,
        version: (await f.client.projectRemotes.get.query(owner)).version,
      });
      expect(
        (
          await f.client.projectRemotes.forgeAutomation.query({
            ...owner,
            remoteId: forge.remoteId,
          })
        ).status,
      ).toMatchObject({ state: "configured", choices: { implementWorkflowId: replacement.id } });
      expect(
        (
          await f.client.projectRemotes.forgeAutomation.query({
            ...owner,
            remoteId: sibling.id,
          })
        ).status,
      ).toMatchObject({ state: "unconfigured", ready: false });
      await reopenLoops(page, f);
      await notice
        .filter({ hasText: "sibling" })
        .getByRole("button", { name: "Repository & Git", exact: true })
        .click();
      const siblingRow = page
        .locator(`[id="forge-${sibling.id}"]`)
        .getByTestId("forge-automation-row");
      await expect(siblingRow).toContainText("Check repository identity and access");
      await expect(siblingRow.getByRole("button", { name: "Reconnect", exact: true })).toHaveCount(
        0,
      );

      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    });
  }

  for (const width of [1280, 390]) {
    test(
      "forge Test match evaluates the seeded label and commandless CI payloads — " + String(width),
      async ({ page, request }) => {
        const f = await setup(page, request);
        runtime = f.runtime;
        const owner = await f.client.task.create.mutate({
          projectId: f.project.id,
          workflowId: f.workflow.id,
          slug: "ci-owner",
          title: "CI owner",
          content: "CI owner",
          deliverable: "answer",
        });
        const converse = await f.client.workflow.create.mutate({
          projectId: f.project.id,
          name: "Forge-conversation",
          coordinatorRoleId: f.workflow.coordinatorRoleId,
          roleIds: [],
          isCollabWorkflow: true,
        });
        if (!converse) throw new Error("Missing conversation workflow");
        await f.client.e2e.seedForgeLoopPreviews.mutate({
          projectId: f.project.id,
          taskId: owner.id,
          runtimeId: f.runtime.runtimeId,
          implementWorkflowId: f.workflow.id,
          converseWorkflowId: converse.id,
          runAsUserId: f.self.id,
        });
        await reopenLoops(page, f);
        await page.setViewportSize({ width, height: 900 });
        const loops = await f.client.loop.list.query({ projectId: f.project.id });
        const label = loops.find((loop) => loop.systemKey?.endsWith(":issue-label"));
        const ci = loops.find((loop) => loop.systemKey?.endsWith(":follow-up:ci"));
        if (!label || !ci) throw new Error("Missing forge seeds");
        await page.getByTestId("loop-row-" + label.id).click();
        await page.getByTestId("loop-events-" + label.id).click();
        await page.getByTestId("loop-open-test-match").click();
        const payload = page.getByTestId("loop-test-payload");
        await expect(payload).toHaveValue(/"kind": "issue"/);
        const sample = jsonValueSchema.parse(JSON.parse(await payload.inputValue()));
        expect(sample).toMatchObject({
          kind: "issue",
          action: "labeled",
          label: "unc",
          labels: ["unc"],
          confidential: false,
        });
        await expect(page.getByTestId("loop-test-command")).toHaveValue("");
        await expect(page.getByTestId("loop-test-limitations")).toContainText(
          "No provider requests",
        );
        await page.getByTestId("loop-test-run").click();
        await expect(page.getByTestId("loop-test-result")).toHaveAttribute(
          "data-decision",
          "created",
        );
        await expect(page.getByTestId("loop-test-result")).toContainText("Would create a task");
        await page.getByTestId("loop-test-result").scrollIntoViewIfNeeded();
        await screenshot(page, "forge-label-match-preview");
        if (!isJsonObject(sample)) throw new Error("Expected canonical payload");
        await payload.fill(JSON.stringify({ ...sample, label: "other" }));
        await page.getByTestId("loop-test-run").click();
        await expect(page.getByTestId("loop-test-result")).toHaveAttribute(
          "data-decision",
          "ignored",
        );
        await page.getByTestId("loop-test-result").scrollIntoViewIfNeeded();
        await screenshot(page, "forge-label-filter-preview");
        await page.getByTestId("settings-modal-back").click();
        await page.getByTestId("settings-modal-back").click();
        await page.getByTestId("settings-modal-back").click();
        await page.getByTestId("loop-row-" + ci.id).click();
        await page.getByTestId("loop-events-" + ci.id).click();
        await page.getByTestId("loop-open-test-match").click();
        await expect(payload).toHaveValue(/"kind": "ci"/);
        await expect(page.getByTestId("loop-test-command")).toHaveCount(0);
        expect(JSON.parse(await payload.inputValue())).toMatchObject({
          kind: "ci",
          state: "failed",
          headSha: "a".repeat(40),
        });
        // A sample has no pinned machine delivery proof, even with a matching push.
        const preview = page.waitForResponse(
          (response) =>
            response.request().method() === "POST" && response.url().includes("loop.testMatch"),
        );
        await page.getByTestId("loop-test-run").click();
        const reply = await preview;
        expect(reply.ok()).toBe(true);
        expect(z.array(jsonValueSchema).parse(await reply.json())).toMatchObject([
          {
            result: {
              data: { json: { decision: "ignored", reason: "no_loop", targetTaskId: null } },
            },
          },
        ]);
        await expect(page.getByTestId("loop-test-result")).toHaveAttribute(
          "data-decision",
          "ignored",
        );
        await expect(page.getByTestId("loop-test-result")).toContainText(
          "No enabled loop was available to handle this event.",
        );
        await expect(page.getByTestId("loop-test-match").getByRole("alert")).toHaveCount(0);
        await page.getByTestId("loop-test-result").scrollIntoViewIfNeeded();
        await screenshot(page, "forge-commandless-ci-preview");
      },
    );

    test(`DORM-06 Schedule authoring ${String(width)}`, async ({ page, request }) => {
      const f = await setup(page, request);
      runtime = f.runtime;
      const conversation = await f.client.workflow.create.mutate({
        projectId: f.project.id,
        name: "Conversation",
        coordinatorRoleId: f.workflow.coordinatorRoleId,
        roleIds: [],
        isCollabWorkflow: true,
      });
      if (!conversation) throw new Error("Missing conversation workflow");
      await page.setViewportSize({ width, height: 900 });
      await page.clock.setFixedTime(new Date("2030-03-09T12:00:00Z"));
      await page.getByTestId("loops-create").click();
      await page.getByTestId("loop-name").fill("Daily Schedule report");
      const catalog = await f.client.loop.triggerCatalog.query({ projectId: f.project.id });
      await test.step("DORM-06-Picker-Labels", async () => {
        // Sources without a project connection are not offered.
        for (const provider of catalog.providers) {
          await page.getByTestId("loop-provider").click();
          // Open state, not a visible option: the last popup may still be
          // animating out, and an Escape on a closed select closes the dialog.
          await expect(page.getByTestId("loop-provider")).toHaveAttribute("aria-expanded", "true");
          await expect(page.getByTestId("loop-provider-option-schedule")).toBeVisible();
          const option = page.getByTestId("loop-provider-option-" + provider.id);
          if (!(await option.count())) {
            await page.keyboard.press("Escape");
            continue;
          }
          await option.click();
          await expect(page.getByTestId("loop-provider")).toHaveAttribute("aria-expanded", "false");
          const eventType = page.getByTestId("loop-event-type");
          await eventType.click();
          await expect(eventType).toHaveAttribute("aria-expanded", "true");
          for (const type of provider.types) {
            const eventOption = page.getByTestId("loop-event-type-option-" + type.type);
            await expect(eventOption).toBeVisible();
            await expect(eventOption).toContainText(type.label);
          }
          await page.keyboard.press("Escape");
          await expect(eventType).toHaveAttribute("aria-expanded", "false");
        }
      });
      await chooseOption(page.getByTestId("loop-provider"), "webhook");
      await page.getByTestId("loop-sample-payload").fill('{"message":');
      await chooseOption(page.getByTestId("loop-provider"), "schedule");
      await expect(page.getByTestId("loop-editor")).toContainText("Scheduled run");
      const timezone = page.getByTestId("loop-schedule-timezone");
      await expect(timezone).toHaveValue(
        await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
      );
      const cron = page.getByTestId("loop-schedule-cron");
      await cron.fill("30 2 * * *");
      await timezone.fill("America/New_York");
      const actionNote = page.getByText(
        "Schedules require a finishing regular workflow. Conversational workflows cannot be published.",
        { exact: true },
      );
      await expect(actionNote).toBeVisible();
      await actionNote.scrollIntoViewIfNeeded();
      await screenshot(page, "schedule-action-guidance-" + String(width));
      const preview = page.getByTestId("loop-schedule-preview");
      const expected = await f.client.loop.previewSchedule.query({
        projectId: f.project.id,
        cron: "30 2 * * *",
        timezone: "America/New_York",
        from: "2030-03-09T12:00:00.000Z",
      });
      if (!expected.ok) throw new Error("Missing production preview");
      await test.step("DORM-06-Preview", async () => {
        if (width === 1280) {
          const cronBox = await cron.boundingBox();
          const zoneBox = await timezone.boundingBox();
          // Separate settings rows: both controls share the right-aligned control column.
          expect(
            cronBox &&
              zoneBox &&
              Math.abs(cronBox.x + cronBox.width - (zoneBox.x + zoneBox.width)) <= 1 &&
              zoneBox.y > cronBox.y,
          ).toBe(true);
        }
        await expect(preview.locator("time")).toHaveCount(3);
        await expect
          .poll(() =>
            preview
              .locator("time")
              .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("datetime"))),
          )
          .toEqual(expected.fireTimes.map((time) => time.toISOString()));
        await expect(preview).toContainText("Mar 10, 2030, 03:30 GMT-4");
        await expect(page.getByTestId("loop-schedule-summary")).toContainText("At 02:30");
        await expect(page.getByTestId("loop-schedule-edit-note")).toContainText(
          "drops missed runs",
        );
        await cron.scrollIntoViewIfNeeded();
        for (const control of [
          cron,
          timezone,
          ...(await page.getByTestId("loop-schedule-fields").getByRole("button").all()),
        ]) {
          await control.scrollIntoViewIfNeeded();
          await expect(control).toBeInViewport({ ratio: 1 });
          const box = await control.boundingBox();
          expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
        }
        expect(
          await page
            .getByTestId("loop-schedule-fields")
            .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
        ).toBe(true);
        await cron.scrollIntoViewIfNeeded();
        await screenshot(page, "schedule-preview-" + String(width));
      });
      await fillMilkdown(page.getByTestId("loop-title"), "Daily report");
      const dedupeHelp = page.getByText(
        "Required for follow-up overlap. Leave empty for parallel or skip.",
        { exact: true },
      );
      await expect(dedupeHelp).toBeVisible();
      await dedupeHelp.scrollIntoViewIfNeeded();
      await screenshot(page, "schedule-dedupe-guidance-" + String(width));
      await execution(page, f);
      const schedule = page.getByTestId("loop-schedule-fields");
      await test.step("DORM-06-Invalid-Fields", async () => {
        await cron.fill("bad cron");
        await page.getByTestId("loop-save").click();
        await expect(schedule.getByRole("alert")).toContainText("Cron:");
        await expect(preview.locator("time")).toHaveCount(0);
        await cron.fill("30 2 * * *");
        await timezone.fill("Not/A_Zone");
        await page.getByTestId("loop-save").click();
        await expect(schedule.getByRole("alert")).toContainText("Timezone:");
        await timezone.fill("America/New_York");
        await page.getByTestId("loop-schedule-overlap-follow_up").click();
        await expect(page.getByTestId("loop-repeats-enabled")).toBeChecked();
        await expect(page.getByTestId("loop-repeats-max")).toHaveValue("3");
        await expect(
          page
            .getByTestId("loop-repeats-message")
            .locator('[data-template-path="payload.nominalFireAt"]'),
        ).toHaveAttribute("data-template-valid", "true");
        await page.getByTestId("loop-save").click();
        await expect(schedule.getByRole("alert")).toContainText("dedupe key");
        await fillMilkdown(page.getByTestId("loop-dedupe-key"), "daily-report");
        await page.getByTestId("loop-repeats-enabled").uncheck();
        await expect(page.getByTestId("loop-repeats-max")).toBeHidden();
        await page.getByTestId("loop-save").click();
        await expect(schedule.getByRole("alert")).toContainText(
          "Follow-up overlap requires Repeats",
        );
        await expect(
          page.getByTestId("loop-repeats-enabled").locator("../../../..").getByRole("alert"),
        ).toContainText("Follow-up overlap requires Repeats");
        await schedule.scrollIntoViewIfNeeded();
        await screenshot(page, "schedule-field-errors-" + String(width));
        // Coming back to the options by keyboard reaches the reason.
        const followUp = page.getByTestId("loop-schedule-overlap-follow_up");
        await followUp.focus();
        await page.keyboard.press("Tab");
        await expect(followUp).not.toBeFocused();
        await page.keyboard.press("Shift+Tab");
        const option = schedule.locator("button:focus");
        await expect(option).toHaveAttribute("data-testid", /^loop-schedule-overlap-/);
        await expect(option).toHaveAccessibleDescription(/Follow-up overlap requires Repeats/);
        await page.getByTestId("loop-repeats-enabled").check();
        await replaceMilkdown(page.getByTestId("loop-repeats-message"), "");
        await page.getByTestId("loop-save").click();
        await expect(schedule.getByRole("alert")).toContainText("Repeats on with a message");
        await replaceMilkdown(page.getByTestId("loop-repeats-message"), "Prepare the next report");
        for (const policy of ["parallel", "skip"]) {
          await page.getByTestId("loop-schedule-overlap-" + policy).click();
          await page.getByTestId("loop-save").click();
          await expect(schedule.getByRole("alert")).toContainText("refuse a dedupe key");
        }
        await page.getByTestId("loop-schedule-overlap-follow_up").click();
        await page.getByTestId("task-setup-workflow-trigger").click();
        await page.getByTestId("task-setup-workflow-option-" + conversation.id).click();
        await page.getByTestId("task-setup-workflow-trigger").click();
        await page.getByTestId("loop-save").click();
        await expect(
          page.getByTestId("task-setup-workflow-trigger").locator("..").getByRole("alert"),
        ).toContainText("finishing regular workflow");
        await execution(page, f);
        // A fraction fails native step validation; the editor must still receive the submit.
        await page.getByTestId("loop-repeats-max").fill("1.5");
        await page.getByTestId("loop-save").click();
        await expect(
          page.getByTestId("loop-repeats-enabled").locator("../../../..").getByRole("alert"),
        ).toContainText("Max repeats must be a whole number");
        // Incomplete numeric text survives a Repeats toggle and still refuses Save.
        const max = page.getByTestId("loop-repeats-max");
        await max.fill("");
        await max.pressSequentially("e");
        await page.getByTestId("loop-repeats-enabled").uncheck();
        await expect(max).toBeHidden();
        await page.getByTestId("loop-repeats-enabled").check();
        await expect(max).toBeVisible();
        expect(await max.evaluate((input: HTMLInputElement) => input.validity.badInput)).toBe(true);
        await page.getByTestId("loop-save").click();
        await expect(
          page.getByTestId("loop-repeats-enabled").locator("../../../..").getByRole("alert"),
        ).toContainText("Max repeats must be a whole number");
        await max.fill("5");
      });
      await page.getByTestId("loop-save").click();
      await expect(page.getByTestId("loop-editor")).toBeHidden();
      const saved = (await f.client.loop.list.query({ projectId: f.project.id })).find(
        (row) => row.name === "Daily Schedule report",
      );
      if (!saved) throw new Error("Missing Schedule loop");
      const row = page.getByTestId("loop-row-" + saved.id);
      await test.step("DORM-06-Persisted-Settings", async () => {
        await expect(row).toContainText("Scheduled run");
        await expect(row).not.toContainText("tick");
        await row.click();
        await expect(cron).toHaveValue("30 2 * * *");
        await expect(timezone).toHaveValue("America/New_York");
        await expect(page.getByTestId("loop-schedule-overlap-follow_up")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await expect(page.getByTestId("loop-repeats-enabled")).toBeChecked();
        await expect(page.getByTestId("loop-repeats-message")).toContainText(
          "Prepare the next report",
        );
        await expect(page.getByTestId("loop-repeats-max")).toHaveValue("5");
      });
      await page.getByTestId("settings-modal-back").click();
      await test.step("DORM-06-Follow-Up", async () => {
        const first = await f.client.e2e.runScheduleTick.mutate({
          projectId: f.project.id,
          loopId: saved.id,
        });
        expect(first.decision).toBe("created");
        expect(first.taskId).not.toBeNull();
        if (!first.taskId) throw new Error("Missing scheduled task");
        expect(
          (await f.client.task.snapshot.query({ projectId: f.project.id, taskId: first.taskId }))
            ?.task.source,
        ).toBe("schedule");
        const next = await f.client.e2e.runScheduleTick.mutate({
          projectId: f.project.id,
          loopId: saved.id,
        });
        expect(next).toEqual({
          decision: "followup",
          taskId: first.taskId,
          messages: [
            "Event schedule.tick, outside this task's channels.\n\nPrepare the next report",
          ],
        });
      });
      await test.step("DORM-06-Events-Labels", async () => {
        await row.click();
        await page.getByTestId("loop-events-" + saved.id).click();
        await expect(page.getByTestId("loop-event-label")).toHaveCount(2);
        for (const label of await page.getByTestId("loop-event-label").all())
          await readableEventLabel(label, "Schedule · Scheduled run");
        await screenshot(page, "schedule-events-readable-" + String(width));
        await expect(page.getByTestId("loop-events-view")).toContainText("Scheduled run");
        await page.getByTestId("loop-open-test-match").click();
        await expect(page.getByTestId("loop-test-event-type")).toContainText("Scheduled run");
        await expect(page.getByTestId("loop-test-event-type")).not.toContainText("tick");
        await screenshot(page, "schedule-events-test-match-" + String(width));
      });
      await page.getByTestId("settings-modal-back").click();
      await expect(page.getByTestId("loop-events-view")).toBeVisible();
      await page.getByTestId("settings-modal-back").click();
      await expect(page.getByTestId("loop-editor")).toBeVisible();
      await page.getByTestId("settings-modal-back").click();
      await test.step("DORM-06-Skip-Parallel", async () => {
        for (const policy of ["skip", "parallel"] as const) {
          await page.getByTestId("loops-create").click();
          await page.getByTestId("loop-name").fill("Schedule " + policy);
          await chooseOption(page.getByTestId("loop-provider"), "schedule");
          await cron.fill("15 8 * * MON");
          await timezone.fill("Europe/London");
          await page.getByTestId("loop-schedule-overlap-" + policy).click();
          await fillMilkdown(page.getByTestId("loop-title"), "Weekly report");
          await execution(page, f);
          await page.getByTestId("loop-save").click();
          await expect(page.getByTestId("loop-editor")).toBeHidden();
          const published = (await f.client.loop.list.query({ projectId: f.project.id })).find(
            (row) => row.name === "Schedule " + policy,
          );
          if (!published) throw new Error("Missing " + policy + " schedule");
          await page.getByTestId("loop-row-" + published.id).click();
          await expect(cron).toHaveValue("15 8 * * MON");
          await expect(timezone).toHaveValue("Europe/London");
          await expect(page.getByTestId("loop-schedule-overlap-" + policy)).toHaveAttribute(
            "aria-pressed",
            "true",
          );
          await page.getByTestId("settings-modal-back").click();
          const one = await f.client.e2e.runScheduleTick.mutate({
            projectId: f.project.id,
            loopId: published.id,
          });
          const two = await f.client.e2e.runScheduleTick.mutate({
            projectId: f.project.id,
            loopId: published.id,
          });
          expect(one.decision).toBe("created");
          if (policy === "parallel") {
            expect(two.decision).toBe("created");
            expect(two.taskId).not.toBe(one.taskId);
          } else expect(two.decision).toBe("refused");
        }
      });
    });
  }

  for (const width of [1280, 390]) {
    test(`DORM-06 Provider round trips ${String(width)}`, async ({ page, request }) => {
      await test.step("DORM-06-Provider-Round-Trips", async () => {
        const f = await setup(page, request);
        runtime = f.runtime;
        await page.setViewportSize({ width, height: 900 });
        await page.getByTestId("loops-create").click();
        await page.getByTestId("loop-name").fill("Schedule round trip");
        const provider = page.getByTestId("loop-provider");
        await chooseOption(provider, "schedule");
        await page.getByTestId("loop-schedule-cron").fill("15 8 * * MON");
        await page.getByTestId("loop-schedule-timezone").fill("Europe/London");
        await page.getByTestId("loop-schedule-overlap-parallel").click();
        await fillMilkdown(page.getByTestId("loop-title"), "Round trip");
        await execution(page, f);
        await chooseOption(provider, "webhook");
        await chooseOption(page.getByTestId("loop-webhook-auth"), "static_header");
        await page.getByTestId("loop-webhook-header").fill("x-round-trip");
        await page.getByTestId("loop-sample-payload").fill('{"message":"webhook"}');
        await chooseOption(provider, "schedule");
        await expect(page.getByTestId("loop-schedule-cron")).toHaveValue("15 8 * * MON");
        await expect(page.getByTestId("loop-schedule-timezone")).toHaveValue("Europe/London");
        await expect(page.getByTestId("loop-schedule-overlap-parallel")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await expect(page.getByTestId("loop-sample-payload")).toHaveCount(0);
        await page.getByTestId("loop-schedule-cron").scrollIntoViewIfNeeded();
        await screenshot(page, "round-trip-schedule-restored-" + String(width));
        await page.getByTestId("loop-save").click();
        await expect(page.getByTestId("loop-editor")).toBeHidden();
        const schedule = (await f.client.loop.list.query({ projectId: f.project.id })).find(
          (entry) => entry.name === "Schedule round trip",
        );
        if (!schedule) throw new Error("Missing round-trip Schedule");
        expect(schedule.subscription?.authorityConfig).toMatchObject({
          cron: "15 8 * * MON",
          timezone: "Europe/London",
          overlapPolicy: "parallel",
        });
        expect(schedule.subscription?.samplePayload).toBeNull();
        const first = await f.client.e2e.runScheduleTick.mutate({
          projectId: f.project.id,
          loopId: schedule.id,
        });
        const second = await f.client.e2e.runScheduleTick.mutate({
          projectId: f.project.id,
          loopId: schedule.id,
        });
        expect(first.decision).toBe("created");
        expect(second.decision).toBe("created");
        expect(second.taskId).not.toBe(first.taskId);
        await page.getByTestId("loop-row-" + schedule.id).click();
        await expect(page.getByTestId("loop-schedule-overlap-parallel")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await page.getByTestId("settings-modal-back").click();

        await page.getByTestId("loops-create").click();
        await page.getByTestId("loop-name").fill("Webhook round trip");
        await chooseOption(provider, "webhook");
        await chooseOption(page.getByTestId("loop-webhook-auth"), "static_header");
        await page.getByTestId("loop-webhook-header").fill("x-retained-webhook");
        await page.getByTestId("loop-sample-payload").fill('{"message":"webhook retained"}');
        await fillMilkdown(page.getByTestId("loop-title"), "Webhook retained");
        await execution(page, f);
        await chooseOption(provider, "schedule");
        await chooseOption(provider, "webhook");
        await expect(page.getByTestId("loop-webhook-auth")).toHaveAttribute(
          "data-value",
          "static_header",
        );
        await expect(page.getByTestId("loop-webhook-header")).toHaveValue("x-retained-webhook");
        await expect(page.getByTestId("loop-sample-payload")).toHaveValue(
          '{"message":"webhook retained"}',
        );
        await page.getByTestId("loop-webhook-header").scrollIntoViewIfNeeded();
        await screenshot(page, "round-trip-webhook-restored-" + String(width));
        await page.getByTestId("loop-save").click();
        const reveal = page
          .getByRole("dialog")
          .filter({ has: page.getByTestId("loop-reveal-secret") });
        await expect(reveal).toBeVisible();
        await reveal.getByRole("button", { name: "Done", exact: true }).click();
        const webhook = (await f.client.loop.list.query({ projectId: f.project.id })).find(
          (entry) => entry.name === "Webhook round trip",
        );
        expect(webhook?.subscription?.authorityConfig).toMatchObject({
          authMode: "static_header",
          authHeaderName: "x-retained-webhook",
        });
      });
    });
  }

  test("typed numeric in condition publishes and matches a real webhook POST", async ({
    page,
    request,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    await page.getByTestId("loops-create").click();
    await page.getByTestId("loop-name").fill("Numeric allowlist");
    await chooseOption(page.getByTestId("loop-provider"), "webhook");
    await page.getByTestId("loop-sample-payload").fill('{"code":500}');
    await fillMilkdown(page.getByTestId("loop-title"), "Status {payload.code}");
    await execution(page, f);
    await page.getByTestId("loop-add-condition").click();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await humanConditionPath(
        page.getByTestId("loop-condition-path-0"),
        "payload.c",
        "payload.code",
        "webhook-condition-" + String(width),
      );
      await screenshot(page, "webhook-condition-chip-" + String(width));
    }
    await chooseOption(page.getByTestId("loop-condition-op-0"), "in");
    await page.getByLabel("Condition 1 value", { exact: true }).fill("500, invalid");
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor-error")).toHaveCount(0);
    await expect(page.getByTestId("loop-editor-footer-error")).toContainText(
      "each in value must be number",
    );
    await expect(page.getByLabel("Condition 1 value", { exact: true })).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(await f.client.loop.list.query({ projectId: f.project.id })).toHaveLength(0);
    await page.getByLabel("Condition 1 value", { exact: true }).fill("500, 502");
    await page.getByTestId("loop-save").click();
    const reveal = page.getByRole("dialog").filter({ has: page.getByTestId("loop-reveal-secret") });
    await expect(reveal).toBeVisible();
    const url = await page.getByTestId("loop-reveal-url").inputValue();
    const secret = await page.getByTestId("loop-reveal-secret").inputValue();
    await reveal.getByRole("button", { name: "Done", exact: true }).click();
    const saved = (await f.client.loop.list.query({ projectId: f.project.id }))[0];
    if (!saved) throw new Error("Missing published allowlist");
    await expect(page.getByTestId("loop-row-" + saved.id)).toContainText("Inbound request");
    expect(saved.subscription?.conditions).toEqual([
      { path: "payload.code", op: "in", value: [500, 502] },
    ]);
    await page.getByTestId("loop-row-" + saved.id).click();
    await page.getByTestId("loop-events-" + saved.id).click();
    await page.getByTestId("loop-open-test-match").click();
    await expect(page.getByTestId("loop-test-event-type")).toContainText("Inbound request");
    await page.getByTestId("loop-test-run").click();
    await expect(page.getByTestId("loop-test-result")).toHaveAttribute("data-decision", "created");
    const body = '{"code":500}';
    const response = await page.request.post(new URL(url).pathname, {
      headers: {
        "content-type": "application/json",
        "x-unc-signature": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
      },
      data: body,
    });
    expect(response.status()).toBe(202);
    await expect
      .poll(async () =>
        (await f.client.loop.listEvents.query({ loopId: saved.id })).events.map((e) => e.decision),
      )
      .toContain("created");
    const event = (await f.client.loop.listEvents.query({ loopId: saved.id })).events.find(
      (e) => e.decision === "created",
    );
    if (!event?.taskId) throw new Error("Missing webhook task");
    const taskId = event.taskId;
    await expect
      .poll(
        async () =>
          (await f.client.task.snapshot.query({ projectId: f.project.id, taskId }))?.taskState
            .phase,
      )
      .not.toBe("setup");
    expect(await f.client.task.get.query({ projectId: f.project.id, id: taskId })).toMatchObject({
      runtimeId: f.runtime.runtimeId,
    });
    const coordinator = (
      await f.client.e2e.agentRows.query({ projectId: f.project.id, taskId })
    ).agents.find((agent) => agent.wireName === "coordinator");
    expect(coordinator).toMatchObject({ runtimeId: f.runtime.runtimeId });
    await expect
      .poll(() =>
        f.runtime
          .commands()
          .some(
            ({ command }) =>
              command.type === "SpawnAgent" && Number(command.agentId) === coordinator?.id,
          ),
      )
      .toBe(true);
    expect(saved.revision).toMatchObject({
      runtimeRouting: "runtime",
      runtimeId: f.runtime.runtimeId,
    });
    expect(
      (await f.client.task.get.query({ projectId: f.project.id, id: event.taskId }))?.title,
    ).toBe("Status 500");
    await page.getByTestId("settings-modal-back").click();
    await expect(page.getByTestId("loop-event-" + event.id)).toContainText("Inbound request");
  });

  test("editor repair: visible save errors, live unknown paths and read-only responsive fields", async ({
    page,
    request,
    browser,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    const destination = await f.client.outgoingWebhooks.create.mutate({
      projectId: f.project.id,
      name: "Result receiver",
      url: "https://editor.webhook.e2e.test/result",
      enabled: true,
      authHeader: null,
    });
    await page.reload();
    await openProjectSettings(page, f.project.id, "loops");
    await page.setViewportSize({ width: 1280, height: 900 });
    const loopsPage = page.getByTestId("project-settings-loops");
    await expect(loopsPage.getByRole("heading", { level: 3 })).toHaveText("Loops Early access");
    await expect(loopsPage.getByTestId("loops-early-access")).toBeVisible();
    const subscriptionWarning = loopsPage.getByTestId("loops-subscription-warning");
    await expect(subscriptionWarning).toBeVisible();
    await expect(subscriptionWarning).toContainText('§3, "Use of our Services"');
    await expect(
      subscriptionWarning.getByRole("link", { name: "anthropic.com/legal" }),
    ).toHaveAttribute("href", "https://www.anthropic.com/legal");
    // First block under the heading: directly after the header row, before filters.
    await expect(loopsPage.locator(":scope > :nth-child(2)")).toHaveAttribute(
      "data-testid",
      "loops-subscription-warning",
    );
    await page.getByTestId("loops-create").click();
    await page.getByTestId("loop-name").fill("Editor repair");
    await chooseOption(page.getByTestId("loop-provider"), "webhook");
    await expect(page.getByText("Loop · Create · Webhook", { exact: true })).toBeVisible();
    await page.getByTestId("loop-sample-payload").fill('{"title":"Release"}');
    await fillMilkdown(page.getByTestId("loop-title"), "Handle {payload.missing}");
    const unknown = page
      .getByTestId("loop-title")
      .locator('[data-template-path="payload.missing"]');
    await expect(unknown).toHaveAttribute("data-template-valid", "false");
    await expect(unknown).toHaveAttribute("title", "Unknown path");
    await page.getByTestId("loop-sample-payload").fill('{"missing":"Known now"}');
    await expect(unknown).toHaveAttribute("data-template-valid", "true");
    await page.getByTestId("loop-sample-payload").fill('{"title":"Release"}');
    await expect(unknown).toHaveAttribute("data-template-valid", "false");
    await execution(page, f);
    await chooseOption(page.getByTestId("loop-add-channel"), { label: "Result receiver" });
    await expect(page.getByRole("switch", { name: "Result for Result receiver" })).toBeChecked();
    await expect(page.getByTestId("loop-editor")).toContainText(
      "Channels are attached to the task. Channels with Result enabled receive the final Result. Public channels of a private origin require Share consent; unchecked channels are available for explicit agent posts.",
    );
    await expect(page.getByTestId("loop-editor")).toContainText("Webhook");
    await expect(page.getByTestId("loop-editor")).not.toContainText("outgoing_webhook");
    await page.getByTestId("loop-save").click();
    const footerError = page.getByTestId("loop-editor-footer-error");
    await expect(footerError).toContainText("payload.missing");
    await expect(footerError).toBeFocused();
    await expect(footerError).toBeInViewport();
    await expect(page.getByTestId("loop-editor-actions").getByRole("alert")).toHaveCount(1);
    await expect(page.getByTestId("loop-title").locator("..")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await screenshot(page, "editor-admin-save-error-1280");
    await replaceMilkdown(page.getByTestId("loop-title"), "Handle {payload.title}");
    await page.getByTestId("loop-name").scrollIntoViewIfNeeded();
    await screenshot(page, "editor-admin-1280");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId("loop-name").scrollIntoViewIfNeeded();
    await expect(page.getByTestId("loop-name")).toBeInViewport({ ratio: 1 });
    await expect
      .poll(async () => (await page.getByTestId("loop-name").boundingBox())?.width ?? 0)
      .toBeGreaterThanOrEqual(200);
    // The pane is the scroller; switch hit areas at row edges overflow into its padding.
    await noHorizontalScroll(page, page.getByTestId("settings-subview-content"));
    await expect(page.getByText("Loop · Create · Webhook", { exact: true })).toBeVisible();
    await screenshot(page, "editor-admin-390");
    await page.getByTestId("loop-save").click();
    const reveal = page.getByRole("dialog").filter({ has: page.getByTestId("loop-reveal-secret") });
    await expect(reveal).toBeVisible();
    await reveal.getByRole("button", { name: "Done", exact: true }).click();
    await expect(page.getByTestId("loop-editor")).toBeHidden();
    const saved = (await f.client.loop.list.query({ projectId: f.project.id })).find(
      (loop) => loop.name === "Editor repair",
    );
    if (!saved) throw new Error("Missing editor repair loop");
    if (saved.revision?.config.action !== "create") throw new Error("Expected create revision");
    expect(saved.revision.config.channels).toContainEqual(
      expect.objectContaining({ destination: { destinationId: destination.id } }),
    );
    const member = await memberPage(browser, request, f);
    try {
      await expect(member.page.getByTestId("loops-subscription-warning")).toBeVisible();
      await member.page.getByTestId("loop-row-" + saved.id).click();
      const title = member.page.getByTestId("loop-title");
      await expect(title.locator("..")).toHaveAttribute("aria-disabled", "true");
      await expect(title.locator("..")).toHaveClass(/opacity-60/);
      await expect(title.locator('[contenteditable="true"]')).toHaveCount(0);
      await expect(
        member.page.getByText("Type { to insert a field from the payload or event."),
      ).toHaveCount(0);
      await expect(member.page.getByRole("button", { name: "Remove channel" })).toHaveCount(0);
      await screenshot(member.page, "editor-member-1280");
      await member.page.setViewportSize({ width: 390, height: 844 });
      await noHorizontalScroll(member.page, member.page.getByTestId("settings-subview-content"));
      await screenshot(member.page, "editor-member-390");
      await expect(member.page.getByTestId("loop-enabled")).toBeDisabled();
      await member.page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(member.page.getByTestId("loop-editor")).toBeHidden();
    } finally {
      await member.context.close();
    }
  });

  test("Slack catalog controls and DM Events are visible to another project member", async ({
    page,
    request,
    browser,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    await page.setViewportSize({ width: 1280, height: 900 });
    const workspaceId = "T" + unique();
    const integration = await f.client.e2e.seedSlackIntegration.mutate({
      projectId: f.project.id,
      runtimeId: f.runtime.runtimeId,
      workflowId: f.workflow.id,
      externalWorkspaceId: workspaceId,
      externalWorkspaceName: "Loop workspace",
      botToken: "xoxb-loop-fixture",
      signingSecret: "loop-fixture-signing",
      botUserId: "U_LOOP_BOT",
    });
    const detail = await f.client.directory.getAccountIntegration.query({
      id: integration.accountIntegrationId,
    });
    await f.client.directory.grantProjectAccess.mutate({
      accountIntegrationId: integration.accountIntegrationId,
      projectId: f.project.id,
      accessRevision: detail.accessRevision,
    });
    await page.reload();
    await openProjectSettings(page, f.project.id, "loops");
    const mention = (await f.client.loop.list.query({ projectId: f.project.id })).find(
      (row) => row.systemKey === `slack:${integration.accountIntegrationId}:mention`,
    );
    if (!mention) throw new Error("Missing real Slack mention seed");
    await expect(page.getByTestId("loop-row-" + mention.id)).toContainText("Mention");
    await expect(page.getByTestId("loop-row-" + mention.id)).not.toContainText("slack.mention");
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.getByTestId("loop-row-" + mention.id).click();
      await humanConditionPath(
        page.getByTestId("loop-condition-path-0"),
        "event.command.",
        "event.command.addressed",
        "slack-seeded-condition-" + String(width),
      );
      const index = await page.getByTestId("loop-condition").count();
      await page.getByTestId("loop-add-condition").click();
      await humanConditionPath(
        page.getByTestId("loop-condition-path-" + String(index)),
        "event.command.a",
        "event.command.addressed",
        "slack-fresh-condition-" + String(width),
      );
      await chooseOption(page.getByTestId("loop-condition-value-" + String(index)), "true");
      await screenshot(page, "slack-condition-chips-" + String(width));
      await page.getByTestId("loop-save").click();
      await expect(page.getByTestId("loop-editor")).toBeHidden();
      const saved = await f.client.loop.get.query({ loopId: mention.id });
      expect(
        saved.subscription?.conditions.every(
          (condition) => condition.path === "event.command.addressed",
        ),
      ).toBe(true);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByTestId("loop-row-" + mention.id).click();
    await expect(page.getByTestId("loop-condition-path-0")).toHaveAttribute(
      "data-value",
      "event.command.addressed",
    );
    await replaceMilkdown(page.getByTestId("loop-replies-message"), "Command {event.command.verb}");
    await screenshot(page, "slack-command-editor-1280");
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor")).toBeHidden();
    const persisted = await f.client.loop.get.query({ loopId: mention.id });
    expect(persisted.revision?.config).toMatchObject({
      followups: { replies: { message: "Command {event.command.verb}" } },
    });
    await page.getByTestId("loop-row-" + mention.id).click();
    await page.getByTestId("loop-events-" + mention.id).click();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.getByTestId("loop-events-view")).toContainText(
        "Test match is a preview only",
      );
      await screenshot(page, "events-empty-preview-only-" + String(width));
    }
    await page.getByTestId("loop-open-test-match").click();
    await expect(page.getByTestId("loop-test-event-type")).toContainText("Mention");
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const normalized = page.getByTestId("loop-test-normalized");
      await noHorizontalScroll(page, normalized);
      for (const id of ["loop-test-command", "loop-test-text"])
        await noHorizontalScroll(page, page.getByTestId(id));
      await normalized.scrollIntoViewIfNeeded();
      await screenshot(page, "slack-normalized-fields-" + String(width));
      await expect(page.getByTestId("loop-test-command")).toHaveAttribute("spellcheck", "false");
      await expect(page.getByTestId("loop-test-payload")).toHaveAttribute("spellcheck", "false");
      if (width === 1280) {
        expect(JSON.parse(await page.getByTestId("loop-test-command").inputValue())).toEqual({
          addressed: true,
          verb: "implement",
          projectSlug: f.project.slug,
          roles: [],
        });
        await page.getByTestId("loop-test-run").click();
        await expect(page.getByTestId("loop-test-result")).toHaveAttribute(
          "data-decision",
          "created",
        );
      }
      await page.getByTestId("loop-test-payload").fill("{");
      await page.getByTestId("loop-test-run").click();
      await expect(page.getByRole("alert")).toHaveText("Payload: enter valid JSON.");
      await page
        .getByTestId("loop-test-payload")
        .fill(JSON.stringify({ channelId: "C_SAMPLE", ts: "1.0" }));
      await page.getByTestId("loop-test-command").fill("{");
      await page.getByTestId("loop-test-run").click();
      await expect(page.getByRole("alert")).toHaveText(
        "Command (event.command): enter valid JSON.",
      );
      await page.getByTestId("loop-test-command").fill('{"addressed":"yes"}');
      await page.getByTestId("loop-test-run").click();
      await expect(page.getByRole("alert")).toContainText("event.command.verb: required");
      await expect(page.getByRole("alert")).toContainText(
        "event.command.addressed: expected boolean",
      );
      await screenshot(page, "slack-test-errors-" + String(width));
      await page.getByTestId("loop-test-text").fill("Implement the Slack preview regression");
      const command = {
        addressed: false,
        verb: "implement",
        projectSlug: f.project.slug,
        roles: [],
      };
      await page.getByTestId("loop-test-command").fill(JSON.stringify(command));
      await page.getByTestId("loop-test-run").click();
      await expect(page.getByTestId("loop-test-result")).toContainText("actual: false");
      await page
        .getByTestId("loop-test-command")
        .fill(JSON.stringify({ ...command, addressed: true }));
      await page.getByTestId("loop-test-run").click();
      const preview = page.getByTestId("loop-test-result");
      await expect(preview).toHaveAttribute("data-decision", "created");
      await expect(preview).toContainText("Implement the Slack preview regression");
      await expect(preview.getByTestId("loop-test-channel")).toHaveText(
        "Slack · #C_SAMPLE thread · Where triggered · Result on",
      );
      await expect(preview.getByTestId("loop-test-channel").locator("span")).toHaveCount(0);
      await preview.scrollIntoViewIfNeeded();
      await noHorizontalScroll(page, normalized);
      await screenshot(page, "slack-normalized-preview-" + String(width));
    }
    await page.getByTestId("settings-modal-back").click();
    await page.getByTestId("settings-modal-back").click();
    await f.client.directory.mapIdentity.mutate({
      accountIntegrationId: integration.accountIntegrationId,
      externalUserId: "U_LOOP_HUMAN",
      userId: f.self.id,
    });
    const dmSeed = (await f.client.loop.list.query({ projectId: f.project.id })).find(
      (row) => row.systemKey === `slack:${integration.accountIntegrationId}:dm`,
    );
    if (!dmSeed) throw new Error("Missing real Slack DM seed");
    await f.client.loop.setEnabled.mutate({ loopId: dmSeed.id, enabled: true });
    async function sendDm(channelId: string, threadTs: string, eventText: string) {
      await f.client.e2e.setSlackFakeThread.mutate({
        projectId: f.project.id,
        integrationId: integration.id,
        channelId,
        rootTs: threadTs,
        messages: [{ ts: threadTs, userId: "U_LOOP_HUMAN", text: eventText }],
      });
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A_E2E_FAKE",
        event_time: Math.floor(Date.now() / 1000),
        team_id: workspaceId,
        event_id: "Ev" + unique(),
        event: {
          type: "message",
          channel_type: "im",
          channel: channelId,
          user: "U_LOOP_HUMAN",
          ts: threadTs,
          text: eventText,
        },
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const ingress = await page.request.post(
        `/api/integrations/slack/${integration.accountIntegrationId}/events`,
        {
          headers: {
            "content-type": "application/json",
            "x-slack-request-timestamp": timestamp,
            "x-slack-signature":
              "v0=" +
              createHmac("sha256", "loop-fixture-signing")
                .update(`v0:${timestamp}:${body}`)
                .digest("hex"),
          },
          data: body,
        },
      );
      expect(ingress.status()).toBe(200);
    }
    await sendDm("D_SIGNED", "1930000000.000100", "Signed DM ingress regression");
    await expect
      .poll(
        async () =>
          (await f.client.loop.listEvents.query({ loopId: dmSeed.id })).events.some(
            (event) => event.decision === "created" && event.taskId !== null,
          ),
        { timeout: 60_000 },
      )
      .toBe(true);
    const createdEvent = (await f.client.loop.listEvents.query({ loopId: dmSeed.id })).events.find(
      (event) => event.decision === "created",
    );
    if (!createdEvent?.taskId) throw new Error("Signed Slack seed did not create a task");
    const task = await f.client.task.snapshot.query({
      projectId: f.project.id,
      taskId: createdEvent.taskId,
    });
    expect(task?.task.source).toBe("slack");
    expect(task?.task.title).toContain("Signed DM ingress regression");
    const identities = await f.client.directory.listIdentities.query({
      accountIntegrationId: integration.accountIntegrationId,
    });
    const identity = identities.find((row) => row.externalUserId === "U_LOOP_HUMAN");
    if (!identity) throw new Error("Missing Slack identity");
    await f.client.directory.unmapIdentity.mutate({
      accountIntegrationId: integration.accountIntegrationId,
      identityId: identity.id,
    });
    await sendDm("D_IDENTITY_HOLD", "1930000000.000200", "Waiting for a Slack link");
    await expect
      .poll(
        async () =>
          (await f.client.loop.listEvents.query({ loopId: dmSeed.id })).events.some(
            (event) => event.decision === "awaiting_identity",
          ),
        { timeout: 60_000 },
      )
      .toBe(true);
    const heldEvent = (await f.client.loop.listEvents.query({ loopId: dmSeed.id })).events.find(
      (event) => event.decision === "awaiting_identity",
    );
    if (!heldEvent) throw new Error("Missing Slack identity hold");
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.reload();
    await openProjectSettings(page, f.project.id, "loops");
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await noHorizontalScroll(page, page.getByTestId("project-settings-loops"));
      if (width === 1280) {
        await expect(
          page.getByRole("columnheader", { name: "Runs as", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("columnheader", { name: "Attaches channels", exact: true }),
        ).toBeVisible();
        await screenshot(page, "loops-labeled-table-1280");
      }
      if (width === 390) {
        const card = page.getByTestId("loop-row-" + dmSeed.id);
        await expect(card.getByText("Runs as", { exact: true })).toBeVisible();
        await expect(card.getByText("Attaches channels", { exact: true })).toBeVisible();
        await screenshot(page, "loops-labeled-cards-390");
      }
      await expect(page.getByTestId("loop-row-" + dmSeed.id)).toContainText("Direct message");
      await page.getByTestId("loop-row-" + dmSeed.id).click();
      await page.getByTestId("loop-events-" + dmSeed.id).click();
      await expect(page.getByTestId("loop-event-" + createdEvent.id)).toContainText("Created");
      await expect(page.getByTestId("loop-event-" + createdEvent.id)).toContainText(
        "Direct message",
      );
      await expect(page.getByTestId("loop-event-" + createdEvent.id)).not.toContainText(
        "slack.dm_message",
      );
      const heldRow = page.getByTestId("loop-event-" + heldEvent.id);
      const heldReason =
        "Held until the sender links their Slack account to unc. It expires if they don't.";
      await expect(heldRow.getByTestId("loop-event-decision")).toHaveText("Awaiting sign-in");
      await expect(heldRow).toContainText(heldReason);
      await noHorizontalScroll(page, heldRow);
      await heldRow.click();
      const drawer = page.getByTestId("loop-delivery-drawer");
      await expect(drawer.getByTestId("loop-event-decision")).toHaveText("Awaiting sign-in");
      await expect(drawer).toContainText(heldReason);
      await drawer.getByRole("button", { name: "Close", exact: true }).click();
      await screenshot(page, "signed-slack-created-" + String(width));
      await page.getByTestId("settings-modal-back").click();
      await expect(page.getByTestId("loop-editor")).toBeVisible();
      await page.getByTestId("settings-modal-back").click();
    }
    const unknownChannel = await f.client.loop.create.mutate({
      projectId: f.project.id,
      name: "Saved unknown Slack channel",
      runAsUserId: f.self.id,
      action: "create",
      workflowId: f.workflow.id,
      runtimeId: f.runtime.runtimeId,
      trigger: {
        provider: "slack",
        eventTypes: ["slack.mention"],
        authorityConfig: { connectionId: integration.accountIntegrationId },
        filter: { subject: { channelId: "C_UNDISCOVERED" } },
      },
      config: { title: "Unknown channel" },
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    // Navigate to the project before reopening its settings query.
    await gotoResolved(page, origin() + "/api/go/project/" + f.project.id);
    await openProjectSettings(page, f.project.id, "loops");
    await page.getByTestId("loop-row-" + unknownChannel.id).click();
    const savedChannelPicker = page.getByTestId("loop-filter-subject.channelId");
    await expect(savedChannelPicker).toHaveAttribute("data-value", "C_UNDISCOVERED");
    await expect(savedChannelPicker).toContainText("Unavailable channel (C_UNDISCOVERED)");
    await chooseOption(savedChannelPicker, { label: "Whole workspace" });
    await expect(savedChannelPicker).toHaveAttribute("data-value", "");
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor")).toBeHidden();
    expect(
      (await f.client.loop.get.query({ loopId: unknownChannel.id })).subscription?.routingKey,
    ).toBeNull();
    await page.getByTestId("loops-create").click();
    await page.getByTestId("loop-name").fill("Private DM observer");
    await chooseOption(page.getByTestId("loop-provider"), "slack");
    await chooseOption(page.getByTestId("loop-connection"), { label: "Loop workspace" });
    await expect(page.getByTestId("loop-connection")).toContainText("Loop workspace");
    const channelPicker = page.getByTestId("loop-filter-subject.channelId");
    await expect(channelPicker).toHaveAttribute("data-value", "");
    await expect(channelPicker).toContainText("Whole workspace");
    const destinations = await f.client.loop.listDestinations.query({
      projectId: f.project.id,
    });
    const channels = destinations.filter(
      (option) =>
        option.provider === "slack" &&
        option.kind === "channel" &&
        option.destination.installationId === integration.accountIntegrationId &&
        typeof option.destination.channel === "string",
    );
    await channelPicker.click();
    await expect(
      page.locator('[data-testid^="loop-filter-subject.channelId-option-"]'),
    ).toHaveCount(channels.length + 1);
    for (const option of channels) {
      const channel = option.destination.channel;
      if (typeof channel !== "string") throw new Error("Expected Slack channel ID");
      await expect(
        page.getByTestId("loop-filter-subject.channelId-option-" + channel),
      ).toContainText(option.label);
    }
    await page.keyboard.press("Escape");
    await chooseOption(page.getByTestId("loop-event-type"), "slack.dm_message");
    await fillMilkdown(page.getByTestId("loop-title"), "DM task");
    await execution(page, f);
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor")).toBeHidden();
    const saved = (await f.client.loop.list.query({ projectId: f.project.id })).find(
      (row) => row.name === "Private DM observer",
    );
    if (!saved) throw new Error("Missing Slack loop");
    const event = await f.client.e2e.seedDmLoopEvent.mutate({ loopId: saved.id });
    const longLabelEvents = [];
    for (const [eventType, label] of [
      ["slack.message_deleted", "Slack · Message deleted"],
      ["slack.state", "Slack · Connection state"],
    ] as const) {
      const seeded = await f.client.e2e.seedDmLoopEvent.mutate({
        loopId: saved.id,
        eventType,
      });
      longLabelEvents.push({ ...seeded, label });
    }
    const member = await memberPage(browser, request, f);
    try {
      for (const width of [1280, 390]) {
        await member.page.setViewportSize({ width, height: 900 });
        await member.page.getByTestId("loop-row-" + saved.id).click();
        await member.page.getByTestId("loop-events-" + saved.id).click();
        const row = member.page.getByTestId("loop-event-" + event.id);
        for (const entry of longLabelEvents)
          await readableEventLabel(
            member.page.getByTestId("loop-event-" + entry.id).getByTestId("loop-event-label"),
            entry.label,
          );
        await screenshot(member.page, "slack-long-events-readable-" + String(width));
        await expect(row).toContainText("Ignored");
        await expect(member.page.getByText("dm-content-sentinel")).toHaveCount(0);
        await screenshot(member.page, "dm-events-" + String(width));
        await row.click();
        const drawer = member.page.getByTestId("loop-delivery-drawer");
        await expect(drawer).toContainText("dm-content-sentinel");
        await expect(drawer).toContainText("Rendered intent");
        await expect(drawer).toContainText("Outbound operations");
        await screenshot(member.page, "dm-event-drawer-" + String(width));
        await drawer.getByRole("button", { name: "Close", exact: true }).click();
        await member.page.getByTestId("settings-modal-back").click();
        await expect(member.page.getByTestId("loop-editor")).toBeVisible();
        await member.page.getByTestId("settings-modal-back").click();
      }
    } finally {
      await member.context.close();
    }
  });

  test("R4: mobile row controls, readable previews and repeated keyboard reorder", async ({
    page,
    request,
    browser,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    const destinations = await Promise.all(
      ["pagerduty-relay", "ci-callback-with-a-rather-long-name"].map((name) =>
        f.client.outgoingWebhooks.create.mutate({
          projectId: f.project.id,
          name,
          url: "https://result.webhook.e2e.test/" + name,
          authHeader: null,
          enabled: true,
        }),
      ),
    );
    const created = [];
    for (const name of ["Alerts", "Builds", "Deployments"]) {
      created.push(
        await f.client.loop.create.mutate({
          projectId: f.project.id,
          name,
          action: "create",
          runAsUserId: f.self.id,
          workflowId: f.workflow.id,
          runtimeId: f.runtime.runtimeId,
          trigger: {
            provider: "webhook",
            eventTypes: ["request"],
            samplePayload: { title: "Investigate" },
            conditions: [{ path: "payload.title", op: "eq", value: "Investigate" }],
            authorityConfig: { authMode: "hmac_sha256", authHeaderName: "x-unc-signature" },
          },
          config: {
            title: "{payload.title}",
            product: "other",
            channels: destinations.map((d) => ({
              provider: "outgoing_webhook",
              kind: "http_webhook",
              destination: { destinationId: d.id },
              result: true,
              triggerOrigin: false,
            })),
          },
        }),
      );
    }
    await f.client.loop.reorder.mutate({
      projectId: f.project.id,
      orderedLoopIds: created.map((t) => t.id),
    });
    const loop = created[0];
    const issued = loop?.revealOnce;
    if (
      !loop ||
      !issued ||
      typeof issued !== "object" ||
      Array.isArray(issued) ||
      typeof issued.url !== "string" ||
      typeof issued.secret !== "string"
    )
      throw new Error("Missing webhook fixture");
    await page.reload();
    await openProjectSettings(page, f.project.id, "loops");
    const row = page.getByTestId("loop-row-" + loop.id);
    await expect(row).toContainText("pagerduty-relay");
    await expect(row).toContainText("+1");
    const grip = row.getByTestId("loop-reorder-handle");
    const before = (await f.client.loop.list.query({ projectId: f.project.id })).map((t) => t.id);
    await grip.focus();
    const reorderGate = await gateCommandProcedure(page, "loop.reorder");
    try {
      await grip.press("ArrowDown");
      await expect.poll(() => reorderGate.calls.length).toBe(1);
      reorderGate.release("refuse");
      const toast = page.locator("[data-sonner-toast]").filter({ hasText: REFUSAL_MESSAGE });
      await expect(toast).toHaveCount(1);
      await expect(page.getByRole("alert").filter({ hasText: REFUSAL_MESSAGE })).toHaveCount(0);
      await expect(grip).toBeFocused();
    } finally {
      await reorderGate.dispose();
    }
    await grip.press("ArrowDown");
    await expect(page.getByTestId("loops-reorder-announcement")).toContainText(
      "Moved to position 2 of 3",
    );
    await expect(grip).toBeFocused();
    await grip.press("ArrowDown");
    await expect(page.getByTestId("loops-reorder-announcement")).toContainText(
      "Moved to position 3 of 3",
    );
    await expect(grip).toBeFocused();
    expect((await f.client.loop.list.query({ projectId: f.project.id })).map((t) => t.id)).toEqual([
      ...before.filter((id) => id !== loop.id),
      loop.id,
    ]);
    const within = async (control: Locator) => {
      await expect(control).toBeVisible({ timeout: 25_000 });
      await control.scrollIntoViewIfNeeded();
      // Keep a gutter inside the settings viewport, including fractional row edges.
      await control.evaluate((element) => {
        const viewport = element.closest('[data-slot="tabs-content"]');
        if (viewport)
          viewport.scrollTop += Math.max(
            0,
            element.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom + 16,
          );
      });
      await expect(control).toBeInViewport({ ratio: 1 });
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box?.x).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
    };
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page
        .getByTestId("project-settings-loops")
        .locator('[data-slot="table-container"]')
        .evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    await within(row.getByTestId("loop-enabled-" + loop.id));
    await expect(row.getByText("Runs as", { exact: true })).toBeVisible();
    await expect(row.getByText("Attaches channels", { exact: true })).toBeVisible();
    await screenshot(page, "r4-loops-admin-390");
    for (const width of [768, 900, 1024]) {
      await settingsTableLayout(page, page.getByTestId("project-settings-loops"), width);
      await expect(row.getByText("Runs as", { exact: true })).toBeVisible();
      await expect(row.getByText("Attaches channels", { exact: true })).toBeVisible();
      await noHorizontalScroll(page, row);
      await screenshot(page, "r4-loops-admin-" + String(width));
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const body = JSON.stringify({ title: "Investigate" });
    const response = await page.request.post(new URL(issued.url).pathname, {
      headers: {
        "content-type": "application/json",
        "x-unc-signature":
          "sha256=" + createHmac("sha256", issued.secret).update(body).digest("hex"),
      },
      data: body,
    });
    expect(response.status()).toBe(202);
    await expect
      .poll(async () =>
        (await f.client.loop.listEvents.query({ loopId: loop.id })).events.some(
          (e) => e.decision === "created",
        ),
      )
      .toBe(true);
    const event = (await f.client.loop.listEvents.query({ loopId: loop.id })).events.find(
      (e) => e.decision === "created",
    );
    if (!event?.taskId) throw new Error("Missing created event");
    const channel = (await f.client.e2e.listTaskChannels.query({ taskId: event.taskId })).find(
      (c) => c.provider === "outgoing_webhook",
    );
    if (!channel) throw new Error("Missing delivery channel");
    const op = await f.client.e2e.seedOutboxOp.mutate({
      taskId: event.taskId,
      channelId: channel.id,
      status: "failed",
    });
    await f.client.e2e.setOutboxOpState.mutate({
      opId: op.id,
      status: "failed",
      lastErrorCode: "provider_rejected",
    });
    const ignoredBody = JSON.stringify({ title: "Not an alert" });
    expect(
      (
        await page.request.post(new URL(issued.url).pathname, {
          headers: {
            "content-type": "application/json",
            "x-unc-signature":
              "sha256=" + createHmac("sha256", issued.secret).update(ignoredBody).digest("hex"),
          },
          data: ignoredBody,
        })
      ).status(),
    ).toBe(202);
    await expect
      .poll(async () =>
        (await f.client.loop.listEvents.query({ loopId: loop.id })).events.some(
          (e) => e.decision === "ignored" && !e.taskId,
        ),
      )
      .toBe(true);
    await row.click();
    await page.getByTestId("loop-events-" + loop.id).click();
    const eventRow = page.getByTestId("loop-event-" + event.id);
    await expect(eventRow).toBeVisible();
    expect(
      await page
        .getByTestId("loop-events-view")
        .locator('[data-slot="table-container"]')
        .evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    await within(eventRow.getByTestId("loop-repair-retry"));
    await within(eventRow.getByTestId("loop-repair-dismiss"));
    await expect(eventRow.getByText("Task", { exact: true })).toBeVisible();
    await expect(eventRow.getByText("Delivery", { exact: true })).toBeVisible();
    await expect(page.getByText(/retained 30 days/i)).toHaveCount(1);
    const ignored = page
      .getByTestId("loop-events-view")
      .getByRole("row")
      .filter({ hasText: "Ignored" });
    await expect(ignored).toContainText("Task —");
    await expect(ignored.getByText("Delivery", { exact: true })).toBeVisible();
    await expect(ignored.getByTestId("loop-delivery-state")).toHaveText("—");

    await screenshot(page, "r4-events-admin-390");
    for (const width of [768, 900, 1024]) {
      await settingsTableLayout(page, page.getByTestId("loop-events-view"), width);
      await expect(eventRow.getByText("Task", { exact: true })).toBeVisible();
      await expect(eventRow.getByText("Delivery", { exact: true })).toBeVisible();
      await noHorizontalScroll(page, eventRow);
      await screenshot(page, "r4-events-admin-" + String(width));
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await f.client.e2e.setOutboxOpState.mutate({ opId: op.id, status: "unconfirmed" });
    await within(eventRow.getByTestId("loop-repair-resend"));
    await within(eventRow.getByTestId("loop-repair-dismiss"));
    await page.getByTestId("loop-open-test-match").click();
    await expect(page.getByTestId("settings-modal-back")).toHaveCount(1);
    await expect(page.getByText("Alerts · Test match", { exact: true })).toBeVisible();
    const testMatchSubtitle = page.getByText(
      "Dry run against this loop — creates nothing, sends nothing.",
      { exact: true },
    );
    await expect(testMatchSubtitle).toHaveCSS("white-space", "normal");
    expect(
      await testMatchSubtitle.evaluate(
        (element) =>
          element.scrollWidth <= element.clientWidth &&
          element.scrollHeight <= element.clientHeight,
      ),
    ).toBe(true);
    await page.getByTestId("loop-test-run").click();
    await expect(page.getByTestId("loop-test-channel").first()).toContainText("Webhook");
    await expect(page.getByTestId("loop-test-result")).not.toContainText("destinationId");
    await page.getByTestId("settings-modal-back").click();
    await expect(page.getByTestId("loop-events-view")).toBeVisible();
    await page.getByTestId("settings-modal-back").click();
    await expect(page.getByTestId("loop-editor")).toBeVisible();
    await page.getByTestId("settings-modal-back").click();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByTestId("settings-modal-tab-integrations").click();
    await page.setViewportSize({ width: 390, height: 844 });
    const webhookRow = page.getByTestId("outgoing-webhook-row-" + destinations[1]?.id);
    expect(
      await page
        .getByTestId("outgoing-webhooks")
        .locator('[data-slot="table-container"]')
        .evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    await within(webhookRow.getByTestId("outgoing-webhook-test"));
    await within(webhookRow.getByRole("button", { name: /Actions for/ }));
    await screenshot(page, "r4-outgoing-admin-390");
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(webhookRow.getByTestId("outgoing-webhook-test")).toBeInViewport({ ratio: 1 });
    await expect(webhookRow.getByRole("button", { name: /Actions for/ })).toBeInViewport({
      ratio: 1,
    });
    await screenshot(page, "r4-outgoing-admin-1280");
    await page.getByTestId("settings-modal-tab-loops").click();
    await screenshot(page, "r4-loops-admin-1280");
    const member = await memberPage(browser, request, f);
    try {
      const memberRow = member.page.getByTestId("loop-row-" + loop.id);
      await expect(memberRow).toContainText("+1");
      await screenshot(member.page, "r4-loops-member-1280");
      await member.page.setViewportSize({ width: 390, height: 844 });
      await within(memberRow.getByTestId("loop-enabled-" + loop.id));
      await screenshot(member.page, "r4-loops-member-390");
    } finally {
      await member.context.close();
    }
  });

  for (const width of [1280, 390]) {
    test(`loop editor required fields keep fixed chrome and the saved loop toggles ${width}`, async ({
      page,
      request,
    }) => {
      const f = await setup(page, request);
      runtime = f.runtime;
      await page.getByTestId("loops-create").click();
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.getByTestId("loop-name").fill("Webhook build");
      await chooseOption(page.getByTestId("loop-provider"), "webhook");
      await page.getByTestId("loop-sample-payload").fill(JSON.stringify({ message: "Release" }));
      await fillMilkdown(page.getByTestId("loop-title"), "Build {payload.message}");
      await chooseOption(page.getByTestId("loop-run-as"), "");
      const header = page.getByTestId("settings-modal-back").locator("..");
      const originalHeaderBox = await header.boundingBox();
      if (!originalHeaderBox) throw new Error("Missing editor header");
      const outerScrollOffsets = () =>
        header.evaluate((element) => {
          const offsets = [];
          for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
            offsets.push([ancestor.scrollTop, ancestor.scrollLeft]);
          }
          return offsets;
        });
      const originalOuterOffsets = await outerScrollOffsets();
      const expectFixedChrome = async () => {
        await expect(header).toBeInViewport({ ratio: 1 });
        await expect(header.locator("span").first()).toBeInViewport({ ratio: 1 });
        expect((await header.boundingBox())?.y).toBe(originalHeaderBox.y);
        expect(await outerScrollOffsets()).toEqual(originalOuterOffsets);
        if (width === 390) {
          await expect(page.getByTestId("settings-modal-close")).toBeInViewport({ ratio: 1 });
          await expect(page.getByRole("combobox", { name: "Settings section" })).toBeInViewport({
            ratio: 1,
          });
        }
      };
      await page.getByTestId("loop-save").click();
      for (const [id, message] of [
        ["loop-run-as", "Choose a Run as member"],
        ["loop-runtime", "Choose a runtime"],
        ["task-setup-workflow-trigger", "Choose a workflow"],
      ] as const) {
        await expect(page.getByTestId(id)).toHaveAttribute("aria-invalid", "true");
        await expect(page.getByRole("alert").filter({ hasText: message })).toHaveCount(1);
      }
      const firstInvalid = page.getByTestId("loop-run-as");
      await expect(firstInvalid).toBeFocused();
      await expect(firstInvalid).toBeInViewport({ ratio: 1 });
      await expectFixedChrome();
      const headerBox = await page.getByTestId("settings-modal-back").locator("..").boundingBox();
      const fieldBox = await firstInvalid.boundingBox();
      if (!headerBox || !fieldBox) throw new Error("Missing validation geometry");
      expect(fieldBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
      const requiredSummary = page.getByTestId("loop-required-summary");
      const expectFlushFooter = async () => {
        const actions = page.getByTestId("loop-editor-actions");
        await expect(actions).toBeInViewport({ ratio: 1 });
        await expect
          .poll(() =>
            actions.evaluate((element) => {
              let pane = element.parentElement;
              while (pane && !["auto", "scroll"].includes(getComputedStyle(pane).overflowY))
                pane = pane.parentElement;
              if (!pane) throw new Error("Missing loop editor scroll pane");
              const edge =
                pane.getBoundingClientRect().bottom -
                parseFloat(getComputedStyle(pane).borderBottomWidth);
              return Math.abs(element.getBoundingClientRect().bottom - edge);
            }),
          )
          .toBeLessThanOrEqual(1);
        await expect(actions).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      };
      await expect(requiredSummary).toHaveText(
        "Choose a Run as member, workflow and runtime to save",
      );
      await expect(requiredSummary).toBeInViewport({ ratio: 1 });
      await expectFlushFooter();
      await screenshot(page, "required-save-flush-footer-" + String(width));
      await expect
        .poll(async () => {
          const colors = await page
            .locator(
              '[data-testid="loop-run-as"], [data-testid="loop-runtime"], [data-testid="task-setup-workflow-trigger"]',
            )
            .evaluateAll((fields) =>
              fields.map((field) => {
                const style = getComputedStyle(field);
                // A picker has no border: it draws the same line inside its box.
                return parseFloat(style.borderTopWidth) > 0
                  ? style.borderTopColor
                  : /([^\s,]+\([^)]*\)) 0px 0px 0px 1px inset/.exec(style.boxShadow)?.[1];
              }),
            );
          return colors.length === 3 && colors.every((color) => color === colors[0]);
        })
        .toBe(true);
      await execution(page, f);
      await expectFixedChrome();
      await expect(page.getByTestId("loop-runtime")).toHaveAttribute("aria-invalid", "false");
      await expect(page.getByTestId("task-setup-workflow-trigger")).toHaveAttribute(
        "aria-invalid",
        "false",
      );
      await page.getByTestId("loop-save").click();
      await expect(page.getByRole("alert")).toHaveCount(1);
      await expect(page.getByRole("alert")).toHaveText("Choose a Run as member");
      await expect(firstInvalid).toBeFocused();
      await expect(firstInvalid).toBeInViewport({ ratio: 1 });
      await expectFixedChrome();
      await expect(requiredSummary).toHaveText("Choose a Run as member to save");
      await expect(requiredSummary).toBeInViewport({ ratio: 1 });
      await expectFlushFooter();
      await chooseOption(page.getByTestId("loop-run-as"), f.self.id);
      await page.getByTestId("loop-save").click();
      const reveal = page
        .getByRole("dialog")
        .filter({ has: page.getByTestId("loop-reveal-secret") });
      await reveal.getByRole("button", { name: "Done", exact: true }).click();
      await expect(page.getByTestId("loop-editor")).toBeHidden();
      const created = (await f.client.loop.list.query({ projectId: f.project.id })).find(
        (t) => t.name === "Webhook build",
      );
      if (!created) throw new Error("Missing webhook loop");
      const listEnabled = page.getByTestId("loop-enabled-" + created.id);
      await listEnabled.click();
      await expect(listEnabled).not.toBeChecked();
      await expect(listEnabled).toBeEnabled();
      await page.getByTestId("loop-row-" + created.id).click();
      const editorEnabled = page.getByTestId("loop-enabled");
      await expect(editorEnabled).not.toBeChecked();
      await editorEnabled.click();
      await expect(editorEnabled).toBeChecked();
      await expect(editorEnabled).toBeEnabled();
      await expect
        .poll(async () => (await f.client.loop.get.query({ loopId: created.id })).enabled)
        .toBe(true);
    });
  }

  test("AC1/4/6: typed webhook loop, dry run, admission, delivery repairs and persisted placeholders", async ({
    page,
    request,
    browser,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    const destination = await f.client.outgoingWebhooks.create.mutate({
      projectId: f.project.id,
      name: "Result receiver",
      url: "https://results.webhook.e2e.test/private-path",
      enabled: true,
      authHeader: null,
    });
    // API fixture writes do not invalidate the browser's destination cache.
    await page.reload();
    await openProjectSettings(page, f.project.id, "loops");
    await page.getByTestId("loops-create").click();
    await page.getByTestId("loop-name").fill("Webhook triage");
    await chooseOption(page.getByTestId("loop-provider"), "webhook");
    const payload = {
      title: "Investigate outage",
      kind: "alert",
      id: "alert-1",
      a_b: { c_d: "stable" },
    };
    await page.getByTestId("loop-sample-payload").fill(JSON.stringify(payload));
    await execution(page, f);
    await fillMilkdown(page.getByTestId("loop-title"), "Invalid {payload.missing}");
    await fillMilkdown(page.getByTestId("loop-brief"), "Preserve {payload.a_b.c_d}");
    await fillMilkdown(page.getByTestId("loop-dedupe-key"), "{payload.id}");
    await page.getByTestId("loop-add-condition").click();
    await chooseConditionPath(page.getByTestId("loop-condition-path-0"), "payload.kind");
    await page.getByLabel("Condition 1 value", { exact: true }).fill("alert");
    await chooseOption(page.getByTestId("loop-add-channel"), { label: "Result receiver" });
    await expect(
      page.getByRole("switch", { name: "Result for Result receiver", exact: true }),
    ).toBeChecked();
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor-footer-error")).toContainText(
      /missing|unknown|path/i,
    );
    expect(await f.client.loop.list.query({ projectId: f.project.id })).toHaveLength(0);
    const background = captureBackgroundErrors(page);
    try {
      const title = page.getByTestId("loop-title");
      await replaceMilkdown(title, "Handle ");
      await title.locator('[contenteditable="true"]').pressSequentially("{");
      await page.getByRole("option", { name: "payload.title", exact: true }).click();
      await expect(title.locator('[data-template-path="payload.title"]')).toBeVisible();
      // Paste exercises the single-line normalizer independently of keyboard input.
      const dedupe = page.getByTestId("loop-dedupe-key");
      await dedupe.locator('[contenteditable="true"]').press("ControlOrMeta+A");
      await paste(dedupe, "{payload.id}\n");
      await expect(dedupe.locator('[data-template-path="payload.id"]')).toBeVisible();
      await screenshot(page, "webhook-editor");
      await page.getByTestId("loop-save").click();
      const reveal = page
        .getByRole("dialog")
        .filter({ has: page.getByTestId("loop-reveal-secret") });
      await expect(reveal).toBeVisible();
      const url = await page.getByTestId("loop-reveal-url").inputValue();
      const secret = await page.getByTestId("loop-reveal-secret").inputValue();
      if (!secret) throw new Error("Missing reveal-once secret");
      await screenshot(page, "webhook-reveal-once", [page.getByTestId("loop-reveal-secret")]);
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: () => Promise.reject(new Error("Fixture blocks clipboard writes")) },
        });
      });
      await reveal
        .getByTestId("loop-reveal-url")
        .locator("..")
        .getByRole("button", { name: "Copy" })
        .click();
      await expect(
        page.locator("[data-sonner-toast]").filter({ hasText: "Could not copy to clipboard" }),
      ).toHaveCount(1);
      await expect(page.getByTestId("loop-editor-footer-error")).toHaveCount(0);
      await reveal.getByRole("button", { name: "Done", exact: true }).click();
      const saved = (await f.client.loop.list.query({ projectId: f.project.id }))[0];
      if (!saved) throw new Error("Loop not saved");
      expect(saved.revision?.config).toMatchObject({
        title: "Handle {payload.title}",
        brief: "Preserve {payload.a_b.c_d}",
      });
      await page.reload();
      await openProjectSettings(page, f.project.id, "loops");
      await page.getByTestId("loop-row-" + saved.id).click();
      await expect(page.getByTestId("loop-brief")).toContainText("{payload.a_b.c_d}");
      for (const action of [
        {
          procedure: "loop.rotateCredentials",
          trigger: "loop-rotate-secret",
          title: "Rotate secret?",
          submit: "Rotate secret",
        },
        {
          procedure: "loop.delete",
          trigger: "loop-delete",
          title: "Remove loop?",
          submit: "Remove",
        },
      ]) {
        const gate = await gateCommandProcedure(page, action.procedure);
        try {
          const trigger = page.getByTestId(action.trigger);
          await trigger.click();
          const dialog = page.getByRole("alertdialog", { name: action.title });
          const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
          const confirm = dialog.getByRole("button", { name: action.submit, exact: true });
          await confirm.click();
          await expect.poll(() => gate.calls.length).toBe(1);
          await expect(cancel).toBeDisabled();
          await page.keyboard.press("Escape");
          await expect(dialog).toBeVisible();
          gate.release("refuse");
          await expect(dialog.getByTestId("loop-editor-confirm-error")).toHaveText(REFUSAL_MESSAGE);
          await expect(page.getByTestId("loop-editor-footer-error")).toHaveCount(0);
          await cancel.click();
          await trigger.click();
          await expect(dialog.getByTestId("loop-editor-confirm-error")).toHaveCount(0);
          await cancel.click();
        } finally {
          await gate.dispose();
        }
      }

      expect((await f.client.loop.get.query({ loopId: saved.id })).revision?.config).toMatchObject({
        brief: "Preserve {payload.a_b.c_d}",
      });
      await page.getByTestId("loop-events-" + saved.id).click();
      await page.getByTestId("loop-open-test-match").click();
      await page.getByTestId("loop-test-run").click();
      await expect(page.getByTestId("loop-test-result")).toHaveAttribute(
        "data-decision",
        "created",
      );
      const preview = page.getByTestId("loop-test-result");
      await expect(preview).toContainText("Handle Investigate outage");
      await expect(preview).toContainText("Would create a task");
      await expect(preview).not.toContainText("Created a task.");
      await expect(page.getByTestId("loop-test-channel")).toHaveCount(1);
      // The preview is complete before the authenticated request is admitted.
      const body = JSON.stringify(payload);
      const response = await page.request.post(new URL(url).pathname, {
        headers: {
          "content-type": "application/json",
          "x-unc-signature": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
        },
        data: body,
      });
      expect(response.status()).toBe(202);
      await expect
        .poll(async () =>
          (await f.client.loop.listEvents.query({ loopId: saved.id })).events.map(
            (e) => e.decision,
          ),
        )
        .toContain("created");
      const event = (await f.client.loop.listEvents.query({ loopId: saved.id })).events.find(
        (e) => e.decision === "created",
      );
      if (!event?.taskId) throw new Error("Admitted event has no task");
      const taskId = event.taskId;
      expect((await f.client.task.get.query({ projectId: f.project.id, id: taskId }))?.title).toBe(
        "Handle Investigate outage",
      );
      await page.getByTestId("settings-modal-back").click();
      const eventRow = page.getByTestId("loop-event-" + event.id);
      await expect(eventRow).toContainText("Created");
      await expect(eventRow).toContainText("Created a task.");
      await expect(eventRow.getByRole("link", { name: /#\d+/ })).toBeVisible();
      const channels = await f.client.e2e.listTaskChannels.query({ taskId: event.taskId });
      const channel = channels.find(
        (c) => c.provider === "outgoing_webhook" && c.coordinates.destinationId === destination.id,
      );
      if (!channel) throw new Error("Missing attached webhook channel");
      const op = await f.client.e2e.seedOutboxOp.mutate({
        taskId: event.taskId,
        channelId: channel.id,
        status: "failed",
      });
      await f.client.e2e.setOutboxOpState.mutate({
        opId: op.id,
        status: "failed",
        lastErrorCode: "provider_rejected",
      });
      await eventRow.click();
      const drawer = page.getByTestId("loop-delivery-drawer");
      await expect(drawer).toContainText("Normalized event");
      await expect(drawer).toContainText("Investigate outage");
      const operation = page.getByTestId("loop-outbox-op-" + op.id);
      await expect(operation.getByTestId("loop-repair-retry")).toBeVisible({ timeout: 25_000 });
      const member = await memberPage(browser, request, f);
      try {
        await member.page.getByTestId("loop-row-" + saved.id).click();
        await member.page.getByTestId("loop-events-" + saved.id).click();
        const memberEvent = member.page.getByTestId("loop-event-" + event.id);
        await expect(memberEvent.getByTestId("loop-delivery-state")).toHaveAttribute(
          "data-state",
          "failed",
        );
        await expect(member.page.getByTestId(/^loop-repair-/)).toHaveCount(0);
        await memberEvent.click();
        await expect(member.page.getByTestId("loop-outbox-op-" + op.id)).toBeVisible();
        await expect(member.page.getByTestId(/^loop-repair-/)).toHaveCount(0);
      } finally {
        await member.context.close();
      }
      const retryGate = await gateCommandProcedure(page, "integrationOutbox.retry");
      try {
        await operation.getByTestId("loop-repair-retry").click();
        await expect.poll(() => retryGate.calls.length).toBe(1);
        retryGate.release("refuse");
        await expect(operation.getByTestId("loop-delivery-repair-error")).toHaveText(
          REFUSAL_MESSAGE,
        );
        await expect(page.getByText(REFUSAL_MESSAGE, { exact: true })).toHaveCount(1);
      } finally {
        await retryGate.dispose();
      }
      await operation.getByTestId("loop-repair-retry").click();
      await expect
        .poll(
          async () =>
            (await f.client.integrationOutbox.listForLoop.query({ loopId: saved.id })).find(
              (item) => item.id === op.id,
            )?.status,
        )
        .not.toBe("failed");
      await f.client.e2e.setOutboxOpState.mutate({ opId: op.id, status: "unconfirmed" });
      await expect(operation.getByTestId("loop-repair-resend")).toBeVisible({
        timeout: 25_000,
      });
      await expect(operation.getByTestId("loop-repair-dismiss")).toBeVisible();
      await operation.getByTestId("loop-repair-resend").click();
      const resendGate = await gateCommandProcedure(page, "integrationOutbox.resend");
      try {
        await page.getByTestId("loop-repair-confirm").click();
        await expect.poll(() => resendGate.calls.length).toBe(1);
        resendGate.release("refuse");
        const confirm = page.getByRole("alertdialog", { name: "Resend delivery?" });
        await expect(confirm.getByTestId("loop-repair-confirm-error")).toHaveText(REFUSAL_MESSAGE);
        await expect(page.getByText(REFUSAL_MESSAGE, { exact: true })).toHaveCount(1);
        await confirm.getByRole("button", { name: "Cancel" }).click();
        await operation.getByTestId("loop-repair-resend").click();
        await expect(confirm.getByTestId("loop-repair-confirm-error")).toHaveCount(0);
      } finally {
        await resendGate.dispose();
      }
      await page.getByTestId("loop-repair-confirm").click();
      await expect
        .poll(
          async () =>
            (await f.client.integrationOutbox.listForLoop.query({ loopId: saved.id })).find(
              (item) => item.id === op.id,
            )?.resendCount,
        )
        .toBe(1);
      await f.client.e2e.setOutboxOpState.mutate({ opId: op.id, status: "unconfirmed" });
      await expect(operation.getByTestId("loop-repair-dismiss")).toBeVisible({
        timeout: 25_000,
      });
      await operation.getByTestId("loop-repair-dismiss").click();
      await page.getByTestId("loop-repair-confirm").click();
      await expect(operation.getByTestId("loop-delivery-state")).toHaveAttribute(
        "data-state",
        "dismissed",
      );
      await expect(page.getByRole("alertdialog")).toBeHidden();
      await screenshot(page, "loop-event-envelope");
      await drawer.getByRole("button", { name: "Close", exact: true }).click();
      await expect(drawer).toBeHidden();
      await page.getByTestId("settings-modal-tab-integrations").click();
      await expect(page.getByTestId("outgoing-webhook-row-" + destination.id)).toContainText(
        "unconfirmed",
      );
    } finally {
      await background.expectAllowed([
        /tRPC error CONFLICT: This exact command was refused by the test gate: .*(integrationOutbox\.(retry|resend)|loop\.(delete|rotateCredentials))/,
      ]);
      background.dispose();
    }
  });

  test("machine follow-up Run-as and typed boolean/list conditions survive create and seeded publish", async ({
    page,
    request,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    await f.client.e2e.registerFixtureTrigger.mutate({ projectId: f.project.id });
    await reopenLoops(page, f);
    await page.getByTestId("loops-create").click();
    await page.getByTestId("loop-action-follow_up").click();
    await chooseOption(page.getByTestId("loop-provider"), "e2e_loop_fixture");
    await chooseOption(page.getByTestId("loop-connection"), { label: "Fixture connection" });
    await expect(page.getByTestId("loop-run-as")).toHaveCount(0);
    await chooseOption(page.getByTestId("loop-event-type"), "machine_reply");
    await expect(page.getByTestId("loop-run-as")).toHaveAttribute("data-value", f.self.id);
    await chooseOption(page.getByTestId("loop-run-as"), "");
    await chooseOption(page.getByTestId("loop-run-as"), f.self.id);
    await page.getByTestId("loop-name").fill("Machine conditions");
    await page.getByTestId("loop-add-condition").click();
    await chooseConditionPath(page.getByTestId("loop-condition-path-0"), "payload.confidential");
    await chooseOption(page.getByTestId("loop-condition-value-0"), "false");
    await page.getByTestId("loop-add-condition").click();
    await chooseConditionPath(page.getByTestId("loop-condition-path-1"), "payload.labels");
    // A list offers only list operators; the row lands on contains.
    await expect(page.getByTestId("loop-condition-op-1")).toHaveAttribute("data-value", "contains");
    await page.getByTestId("loop-condition-op-1").click();
    await expect(page.getByTestId("loop-condition-op-1-option-eq")).toHaveCount(0);
    await page.getByTestId("loop-condition-op-1-option-contains").click();
    await page.getByTestId("loop-condition-value-1").fill("bug");
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor")).toBeHidden();
    const created = (await f.client.loop.list.query({ projectId: f.project.id })).find(
      (t) => t.name === "Machine conditions",
    );
    if (!created) throw new Error("Missing machine follow-up");
    expect(created.revision?.runAsUserId).toBe(f.self.id);
    expect(created.subscription?.filter).toEqual({});
    expect(created.subscription?.conditions).toEqual([
      { path: "payload.confidential", op: "eq", value: false },
      { path: "payload.labels", op: "contains", value: "bug" },
    ]);
    await page.getByTestId("loop-row-" + created.id).click();
    await expect(page.getByTestId("loop-condition-path-1")).toHaveAttribute(
      "data-value",
      "payload.labels",
    );
    await expect(page.getByTestId("loop-condition-value-0")).toHaveAttribute("data-value", "false");
    await page.getByTestId("loop-condition-value-1").fill("release");
    await chooseOption(page.getByTestId("loop-condition-value-0"), "true");
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor")).toBeHidden();
    const published = await f.client.loop.get.query({ loopId: created.id });
    expect(published.revision?.runAsUserId).toBe(f.self.id);
    expect(published.subscription?.conditions).toEqual([
      { path: "payload.confidential", op: "eq", value: true },
      { path: "payload.labels", op: "contains", value: "release" },
    ]);
    await page.getByTestId("loop-row-" + created.id).click();
    await page.getByRole("button", { name: "Remove condition" }).first().click();
    await page.getByRole("button", { name: "Remove condition" }).first().click();
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor")).toBeHidden();
    expect(
      (await f.client.loop.get.query({ loopId: created.id })).subscription?.conditions,
    ).toEqual([]);

    const seeded = await f.client.e2e.seedLoop.mutate({
      projectId: f.project.id,
      definition: {
        projectId: f.project.id,
        name: "Seeded machine follow-up",
        action: "follow_up",
        runAsUserId: f.self.id,
        trigger: {
          provider: "e2e_loop_fixture",
          eventTypes: ["machine_reply"],
          authorityConfig: { id: f.project.id },
        },
        config: {
          ownerResolver: "payload_task",
          messages: { machine_reply: "{payload.message}" },
          channelReplies: "",
          attachAsChannel: false,
        },
      },
    });
    await reopenLoops(page, f);
    await page.getByTestId("loop-row-" + seeded.id).click();
    await expect(page.getByTestId("loop-run-as")).toHaveAttribute("data-value", f.self.id);
    await page.getByTestId("loop-name").fill("Seeded machine edited");
    await replaceMilkdown(
      page.getByTestId("loop-followup-message-machine_reply"),
      "Edited {payload.message}",
    );
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor")).toBeHidden();
    const revision = (await f.client.loop.get.query({ loopId: seeded.id })).revision;
    expect(revision?.revisionNumber).toBe(2);
    expect(revision?.runAsUserId).toBe(f.self.id);
    expect(revision?.config).toMatchObject({
      messages: { machine_reply: "Edited {payload.message}" },
    });
  });

  test("AC2/2b: fixture connection, source filters, create/follow-up revisions and drag priority", async ({
    page,
    request,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    const background = captureBackgroundErrors(page);
    try {
      await f.client.e2e.registerFixtureTrigger.mutate({ projectId: f.project.id });
      await f.client.loop.setConnectionDefaultProject.mutate({
        provider: "e2e_loop_fixture",
        connectionKey: f.project.id,
        projectId: f.project.id,
      });
      // Reload refetches the catalog registered by the gated fixture.
      await page.reload();
      await openProjectSettings(page, f.project.id, "loops");
      await page.getByTestId("loops-create").click();
      await page.getByTestId("loop-name").fill("Fixture create");
      await chooseOption(page.getByTestId("loop-provider"), "e2e_loop_fixture");
      await chooseOption(page.getByTestId("loop-connection"), { label: "Fixture connection" });
      await page.getByTestId("loop-filter-subject.channel").fill("incoming");
      await fillMilkdown(page.getByTestId("loop-title"), "Fixture {payload.message}");
      await fillMilkdown(page.getByTestId("loop-brief"), "Nested-safe {payload.message}");
      await execution(page, f);
      await page.getByTestId("loop-save").click();
      await expect(page.getByTestId("loop-editor")).toBeHidden();
      let created = (await f.client.loop.list.query({ projectId: f.project.id })).find(
        (t) => t.name === "Fixture create",
      );
      if (!created) throw new Error("Missing create loop");
      expect(created.subscription).toMatchObject({
        authorityConfig: { id: f.project.id },
        filter: { subject: { channel: "incoming" } },
        routingKey: "incoming",
        eventTypes: ["request"],
      });
      await page.getByTestId("loop-row-" + created.id).click();
      await expect(page.getByTestId("loop-connection")).toHaveAttribute("data-value", f.project.id);
      await expect(page.getByTestId("loop-filter-subject.channel")).toHaveValue("incoming");
      await page.getByTestId("loop-name").fill("Fixture create published");
      await page.getByTestId("loop-save").click();
      await expect(page.getByTestId("loop-editor")).toBeHidden();
      created = await f.client.loop.get.query({ loopId: created.id });
      expect(created.revision?.revisionNumber).toBe(2);
      await page.getByTestId("loops-create").click();
      await page.getByTestId("loop-action-follow_up").click();
      await page.getByTestId("loop-name").fill("Fixture follow-up");
      await chooseOption(page.getByTestId("loop-provider"), "e2e_loop_fixture");
      await chooseOption(page.getByTestId("loop-connection"), { label: "Fixture connection" });
      await chooseOption(page.getByTestId("loop-event-type"), "reply");
      await page.getByTestId("loop-filter-subject.channel").fill("replies");
      await expect(page.getByTestId("loop-owner-resolver")).toContainText("Task from payload");
      await replaceMilkdown(page.getByTestId("loop-followup-message-reply"), "{payload.message}");
      await page.getByTestId("loop-attach-channel").click();
      const channelReplies = page
        .getByTestId("loop-channel-replies")
        .locator('[contenteditable="true"]');
      await channelReplies.press("ControlOrMeta+A");
      await channelReplies.press("Backspace");
      await expect(page.getByTestId("loop-context-only")).toBeVisible();
      await screenshot(page, "fixture-followup-editor");
      await page.getByTestId("loop-save").click();
      await expect(page.getByTestId("loop-editor")).toBeHidden();
      const followup = (await f.client.loop.list.query({ projectId: f.project.id })).find(
        (t) => t.name === "Fixture follow-up",
      );
      if (!followup) throw new Error("Missing follow-up");
      expect(followup.subscription).toMatchObject({
        authorityConfig: { id: f.project.id },
        filter: { subject: { channel: "replies" } },
        routingKey: "replies",
        eventTypes: ["reply"],
      });
      expect(followup.revision?.config).toMatchObject({
        action: "follow_up",
        ownerResolver: "payload_task",
        messages: { reply: "{payload.message}" },
        channelReplies: "",
        attachAsChannel: true,
      });
      await page.reload();
      await openProjectSettings(page, f.project.id, "loops");
      await page.getByTestId("loop-row-" + followup.id).click();
      await expect(page.getByTestId("loop-connection")).toHaveAttribute("data-value", f.project.id);
      await page.getByTestId("loop-name").fill("Fixture follow-up published");
      await page.getByTestId("loop-save").click();
      await expect(page.getByTestId("loop-editor")).toBeHidden();
      expect(
        (await f.client.loop.get.query({ loopId: followup.id })).revision?.revisionNumber,
      ).toBe(2);
      const builtIn = await f.client.e2e.seedLoop.mutate({
        projectId: f.project.id,
        definition: {
          projectId: f.project.id,
          name: "Built-in fixture",
          action: "create",
          runAsUserId: f.self.id,
          workflowId: f.workflow.id,
          runtimeId: f.runtime.runtimeId,
          trigger: {
            provider: "e2e_loop_fixture",
            eventTypes: ["request"],
            authorityConfig: { id: f.project.id },
          },
          config: { title: "Built-in", product: "other" },
        },
      });
      await page.reload();
      await openProjectSettings(page, f.project.id, "loops");
      await page.getByTestId("loop-enabled-" + builtIn.id).click();
      await expect
        .poll(async () => (await f.client.loop.get.query({ loopId: builtIn.id })).enabled)
        .toBe(false);
      await page.getByTestId("loop-row-" + builtIn.id).click();
      await expect(page.getByTestId("loop-delete")).toHaveCount(0);
      await expect(
        page.getByText("Built-in — can be disabled, not deleted", { exact: true }),
      ).toBeVisible();
      await page.getByTestId("settings-modal-back").click();
      const before = (await f.client.loop.list.query({ projectId: f.project.id })).map((t) => t.id);
      const first = page.getByTestId("loop-row-" + before[0]);
      const last = page.getByTestId("loop-row-" + builtIn.id);
      await last.scrollIntoViewIfNeeded();
      const from = await last.getByTestId("loop-reorder-handle").boundingBox();
      const to = await first.boundingBox();
      if (!from || !to) throw new Error("Missing drag geometry");
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + 20, to.y + to.height / 2, { steps: 15 });
      await page.mouse.up();
      await expect
        .poll(async () =>
          (await f.client.loop.list.query({ projectId: f.project.id })).map((t) => t.id),
        )
        .toEqual([builtIn.id, ...before.filter((id) => id !== builtIn.id)]);
    } finally {
      await background.expectNone();
      background.dispose();
    }
  });

  for (const diagnostic of ["unavailable", "unknown"] as const) {
    test(
      "availability: " + diagnostic + " additions explain the connection requirement",
      async ({ page, request }) => {
        const f = await setup(page, request);
        runtime = f.runtime;
        const reason =
          diagnostic === "unavailable"
            ? "Required event subscription is missing"
            : "Event diagnostic has not been refreshed";
        await availabilityFixture(page, f, {
          request: eventAvailability("available"),
          reply: eventAvailability(diagnostic, reason),
        });
        await reopenLoops(page, f);
        await page.getByTestId("loops-create").click();
        await chooseOption(page.getByTestId("loop-provider"), "e2e_loop_fixture");
        const eventType = page.getByTestId("loop-event-type");
        const reply = page.getByTestId("loop-event-type-option-reply");
        await expect(eventType).toHaveAttribute("data-value", "request");
        await expect(page.getByTestId("loop-event-availability-request")).toHaveText(
          "Choose a connection to check event availability",
        );
        await eventType.click();
        await expect(eventType).toHaveAttribute("aria-expanded", "true");
        await expect(reply).toHaveAttribute("data-disabled");
        await expect(reply).toContainText("Choose a connection to check event availability");
        await page.keyboard.press("Escape");
        await expect(eventType).toHaveAttribute("aria-expanded", "false");
        const connection = page.getByTestId("loop-connection");
        await chooseOption(connection, f.project.id);
        await expect(page.getByTestId("loop-event-availability-request")).toHaveCount(0);
        await eventType.click();
        await expect(eventType).toHaveAttribute("aria-expanded", "true");
        await expect(reply).toHaveAttribute("data-disabled");
        await expect(reply).toContainText(reason);
        await expect(reply).toHaveCSS("pointer-events", "none");
        await page.keyboard.press("Escape");
        await expect(eventType).toHaveAttribute("aria-expanded", "false");
        await expect(eventType).toHaveAttribute("data-value", "request");
        await expect(connection).toBeEnabled();
        await expect(connection).toHaveAttribute("data-value", f.project.id);
      },
    );
  }

  test("availability: an existing unavailable event allows unrelated saves", async ({
    page,
    request,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    await availabilityFixture(page, f, {
      request: eventAvailability("unavailable", "Required permission is missing"),
      reply: eventAvailability("unknown", "No current capability diagnostic"),
    });
    const saved = await seedAvailabilityLoop(f, ["request"]);
    await reopenLoops(page, f);
    await page.getByTestId("loop-row-" + saved.id).click();
    const eventType = page.getByTestId("loop-event-type");
    await expect(eventType).toHaveAttribute("data-value", "request");
    await expect(eventType).toBeEnabled();
    await expect(page.getByTestId("loop-event-availability-request")).toHaveText(
      "Required permission is missing",
    );
    await eventType.click();
    await expect(page.getByTestId("loop-event-type-option-request")).not.toHaveAttribute(
      "data-disabled",
    );
    await expect(page.getByTestId("loop-event-type-option-reply")).toHaveAttribute("data-disabled");
    await expect(page.getByTestId("loop-event-type-option-reply")).toContainText(
      "No current capability diagnostic",
    );
    await page.keyboard.press("Escape");
    await page.getByTestId("loop-name").fill("Availability renamed without changing events");
    await page.getByTestId("loop-save").click();
    await expect(page.getByTestId("loop-editor")).toBeHidden();
    const updated = await f.client.loop.get.query({ loopId: saved.id });
    expect(updated.name).toBe("Availability renamed without changing events");
    expect(updated.subscription?.eventTypes).toEqual(["request"]);
  });

  test("availability: switching connections and a gated refresh preserve selections", async ({
    page,
    request,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    const fixture = await availabilityFixture(page, f, {
      request: eventAvailability("available"),
      reply: eventAvailability("unavailable", "Reply events are not subscribed"),
    });
    fixture.state.alternate = {
      request: eventAvailability("unknown", "Alternate connection has no current diagnostic"),
      reply: eventAvailability("available"),
    };
    const saved = await seedAvailabilityLoop(f, ["request"]);
    await reopenLoops(page, f);
    await page.getByTestId("loop-row-" + saved.id).click();
    const eventType = page.getByTestId("loop-event-type");
    const reply = page.getByTestId("loop-event-type-option-reply");
    await eventType.click();
    await expect(reply).toHaveAttribute("data-disabled");
    await page.keyboard.press("Escape");
    await chooseOption(page.getByTestId("loop-connection"), fixture.alternateKey);
    await expect(eventType).toHaveAttribute("data-value", "request");
    await expect(page.getByTestId("loop-event-availability-request")).toHaveText(
      "Alternate connection has no current diagnostic",
    );
    await eventType.click();
    await expect(reply).not.toHaveAttribute("data-disabled");
    await reply.click();
    await chooseOption(page.getByTestId("loop-connection"), f.project.id);
    // The selected event stays selected; its reason shows below the select.
    await expect(eventType).toHaveAttribute("data-value", "reply");
    await expect(page.getByTestId("loop-event-availability-reply")).toHaveText(
      "Reply events are not subscribed",
    );
    // Re-enter from persisted state while the next capability response is held.
    fixture.state.primary = {
      request: eventAvailability("unknown", "Refreshed request diagnostic is unknown"),
      reply: eventAvailability("available"),
    };
    const gate = fixture.holdNext();
    try {
      await reopenLoops(page, f);
      await page.getByTestId("loop-row-" + saved.id).click();
      await gate.entered;
      await expect(eventType).toHaveAttribute("data-value", "request");
      await expect(page.getByTestId("loop-connection")).toBeDisabled();
      await eventType.click();
      await expect(reply).toHaveAttribute("data-disabled");
      await page.keyboard.press("Escape");
      gate.release();
      await expect(page.getByTestId("loop-event-availability-request")).toHaveText(
        "Refreshed request diagnostic is unknown",
      );
      await eventType.click();
      await expect(reply).not.toHaveAttribute("data-disabled");
      await reply.click();
      await expect(eventType).toHaveAttribute("data-value", "reply");
    } finally {
      gate.release();
    }
  });

  test("mobile neighboring settings: Integrations and Repository & Git fields stay readable", async ({
    page,
    request,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    await page.setViewportSize({ width: 390, height: 900 });
    const sectionPicker = page.getByRole("combobox", { name: "Settings section" });
    await sectionPicker.click();
    await page.getByRole("option", { name: "Integrations", exact: true }).click();
    // The previous panel stays in the DOM while its exit transition runs.
    const integrations = page.getByRole("tabpanel", { name: "Integrations", exact: true });
    await expect(page.getByTestId("outgoing-webhooks")).toBeVisible();
    await noHorizontalScroll(page, integrations);
    await screenshot(page, "neighbor-integrations-390");

    await sectionPicker.click();
    await page.getByRole("option", { name: "General", exact: true }).click();
    const repository = page.getByRole("heading", { name: "Repository & Git", exact: true });
    await repository.scrollIntoViewIfNeeded();
    await expect(repository).toBeInViewport({ ratio: 1 });
    await noHorizontalScroll(page, page.getByRole("tabpanel", { name: "General", exact: true }));
    const attach = page.getByTestId("project-remote-attach-open");
    await noHorizontalScroll(page, attach);
    await screenshot(page, "neighbor-repository-390");
    await attach.click();
    const form = page.getByTestId("project-remote-form");
    const url = page.getByTestId("project-remote-url-input");
    await url.scrollIntoViewIfNeeded();
    await expect(url).toBeInViewport({ ratio: 1 });
    await expect(url).toHaveCSS("width", "358px");
    await noHorizontalScroll(page, form);
    await screenshot(page, "neighbor-attach-repository-390");
  });

  test("AC5: draft and saved outgoing webhook tests, edit, last delivery and member projection", async ({
    page,
    request,
    browser,
  }) => {
    const f = await setup(page, request);
    runtime = f.runtime;
    const background = captureBackgroundErrors(page);
    try {
      await page.getByTestId("settings-modal-tab-integrations").click();
      await page.getByTestId("outgoing-webhook-add").click();
      await page.getByTestId("outgoing-webhook-name").fill("PagerDuty relay production");
      await page
        .getByTestId("outgoing-webhook-url")
        .fill("https://draft.webhook.e2e.test/hidden-path");
      await page.getByTestId("outgoing-webhook-auth-name").fill("Authorization");
      await page.getByTestId("outgoing-webhook-auth-value").fill("test-only-write-once");
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        for (const id of [
          "outgoing-webhook-name",
          "outgoing-webhook-url",
          "outgoing-webhook-auth-name",
          "outgoing-webhook-auth-value",
        ]) {
          const field = page.getByTestId(id);
          await field.scrollIntoViewIfNeeded();
          await expect(field).toBeInViewport({ ratio: 1 });
          await expect(field).toHaveCSS("width", width === 390 ? "358px" : "320px");
        }
        await noHorizontalScroll(page, page.getByTestId("outgoing-webhook-form"));
        await page
          .getByTestId("outgoing-webhook-url")
          .fill("https://no-such-endpoint.invalid/hook");
        await page.getByTestId("outgoing-webhook-test").click();
        const status = page.getByTestId("outgoing-webhook-form").getByRole("status");
        await expect(status).toHaveText("Could not connect to the endpoint. Nothing was sent.");
        await expect(status).toHaveCSS("white-space", "normal");
        await noHorizontalScroll(page, status);
        await screenshot(page, "webhook-failure-form-" + String(width));
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      await page
        .getByTestId("outgoing-webhook-url")
        .fill("https://draft.webhook.e2e.test/hidden-path");
      await page.getByTestId("outgoing-webhook-test").click();
      await expect(page.getByTestId("outgoing-webhook-form").getByRole("status")).toContainText(
        "200 OK",
      );
      expect(
        (await f.client.outgoingWebhooks.list.query({ projectId: f.project.id })).destinations,
      ).toHaveLength(0);
      await page.getByTestId("outgoing-webhook-save").click();
      await expect(page.getByTestId("outgoing-webhook-form")).toBeHidden();
      const destination = (await f.client.outgoingWebhooks.list.query({ projectId: f.project.id }))
        .destinations[0];
      if (!destination) throw new Error("Missing destination");
      const row = page.getByTestId("outgoing-webhook-row-" + destination.id);
      async function openChannelPicker() {
        await page.getByTestId("settings-modal-tab-loops").click();
        await page.getByTestId("loops-create").click();
        const trigger = page.getByTestId("loop-add-channel");
        await trigger.click();
        await expect(trigger).toHaveAttribute("aria-expanded", "true");
        return page.getByRole("listbox");
      }
      async function returnToIntegrations() {
        const trigger = page.getByTestId("loop-add-channel");
        await page.keyboard.press("Escape");
        await expect(trigger).toHaveAttribute("aria-expanded", "false");
        await page.getByTestId("settings-modal-back").click();
        await page.getByTestId("settings-modal-tab-integrations").click();
      }
      // The destination catalog must refresh through UI mutations, without reload.
      await expect(
        (await openChannelPicker()).getByRole("option", {
          name: "PagerDuty relay production",
          exact: true,
        }),
      ).toBeAttached();
      await returnToIntegrations();
      await expect(row).toContainText("Never");
      const longAuthName = "X-PagerDuty-Integration-Signature";
      await page.getByTestId("outgoing-webhook-add").click();
      await page.getByTestId("outgoing-webhook-name").fill("Slack-style relay");
      await page
        .getByTestId("outgoing-webhook-url")
        .fill(
          "https://slack.webhook.e2e.test/services/T0123456789/B0123456789/long-signature-path",
        );
      await page.getByTestId("outgoing-webhook-auth-name").fill(longAuthName);
      await page.getByTestId("outgoing-webhook-auth-value").fill("test-only-signature");
      await page.getByTestId("outgoing-webhook-save").click();
      await expect(page.getByTestId("outgoing-webhook-form")).toBeHidden();
      const longDestination = (
        await f.client.outgoingWebhooks.list.query({ projectId: f.project.id })
      ).destinations.find((value) => value.name === "Slack-style relay");
      if (!longDestination) throw new Error("Missing long-header destination");
      const longRow = page.getByTestId("outgoing-webhook-row-" + longDestination.id);
      await page.setViewportSize({ width: 1280, height: 900 });
      const beforeHeight = await row.evaluate((el) => el.getBoundingClientRect().height);
      await row.getByTestId("outgoing-webhook-test").click();
      await expect(page.getByText(/^Test send: 200 OK/)).toBeVisible();
      await expect(row.getByRole("status")).toHaveCount(0);
      expect(await row.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(
        beforeHeight + 1,
      );
      const cells = row.getByRole("cell");
      expect((await cells.nth(0).boundingBox())?.width).toBeGreaterThanOrEqual(170);
      expect((await cells.nth(1).boundingBox())?.width).toBeGreaterThanOrEqual(200);
      for (const index of [0, 1, 2]) {
        await expect(cells.nth(index)).toHaveCSS("white-space", "normal");
        expect(
          await cells.nth(index).evaluate((element) => element.scrollWidth - element.clientWidth),
        ).toBeLessThanOrEqual(1);
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      await expect(
        row.getByRole("button", { name: "Actions for PagerDuty relay production" }),
      ).toBeInViewport({
        ratio: 1,
      });
      const table = page.getByTestId("outgoing-webhooks").locator('[data-slot="table-container"]');
      expect(await table.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const menu = await row
        .getByRole("button", { name: "Actions for PagerDuty relay production" })
        .boundingBox();
      const bounds = await table.boundingBox();
      if (!menu || !bounds) throw new Error("Missing webhook actions geometry");
      expect(menu.x + menu.width).toBeLessThanOrEqual(bounds.x + bounds.width);
      await screenshot(page, "outgoing-test-result-1280");
      const section = page.getByTestId("outgoing-webhooks");
      for (const width of [390, 768, 900, 1024, 1280]) {
        await settingsTableLayout(page, section, width);
        for (const savedRow of [row, longRow]) {
          await savedRow.scrollIntoViewIfNeeded();
          await expect(savedRow).toBeInViewport({ ratio: 1 });
          await expect
            .poll(async () => (await savedRow.getByRole("cell").nth(1).boundingBox())?.width ?? 0)
            .toBeGreaterThanOrEqual(200);
          expect((await savedRow.boundingBox())?.height).toBeLessThan(300);
          for (const cell of await savedRow.getByRole("cell").all()) {
            await noHorizontalScroll(page, cell);
          }
        }
        const commonAuth = row.getByTitle("Authorization", { exact: true });
        await expect(commonAuth).toHaveCSS("white-space", "nowrap");
        expect(
          await commonAuth.evaluate((element) => element.scrollWidth - element.clientWidth),
        ).toBeLessThanOrEqual(1);
        const longAuth = longRow.getByTitle(longAuthName, { exact: true });
        await expect(longAuth).toHaveCSS("white-space", "nowrap");
        await expect(longAuth).toHaveCSS("text-overflow", "ellipsis");
        if (width !== 1280) {
          await expect(row.getByText("Auth header", { exact: true })).toBeVisible();
          await expect(row.getByText("Last delivery", { exact: true })).toBeVisible();
        }
        await screenshot(page, "webhook-saved-layout-" + String(width));
      }
      await page.setViewportSize({ width: 1280, height: 900 });

      await row.getByRole("button", { name: "Actions for PagerDuty relay production" }).click();
      await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      await page.getByTestId("outgoing-webhook-name").fill("PagerDuty relay edited");
      await page.getByTestId("outgoing-webhook-save").click();
      await expect(page.getByTestId("outgoing-webhook-form")).toBeHidden();
      await expect(row).toContainText("PagerDuty relay edited");
      await expect(row).toContainText("Never");
      const listing = await f.client.outgoingWebhooks.list.query({ projectId: f.project.id });
      expect(listing.destinations[0]?.lastDelivery).toBeNull();
      const deleteGate = await gateCommandProcedure(page, "outgoingWebhooks.delete");
      try {
        const openDelete = async () => {
          await row.getByRole("button", { name: "Actions for PagerDuty relay edited" }).click();
          await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
        };
        await openDelete();
        const dialog = page.getByRole("alertdialog", { name: "Delete outgoing webhook?" });
        const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
        await dialog.getByRole("button", { name: "Delete", exact: true }).click();
        await expect.poll(() => deleteGate.calls.length).toBe(1);
        await expect(cancel).toBeDisabled();
        await page.keyboard.press("Escape");
        await expect(dialog).toBeVisible();
        deleteGate.release("refuse");
        await expect(dialog.getByTestId("outgoing-webhook-delete-error")).toHaveText(
          REFUSAL_MESSAGE,
        );
        await expect(page.getByText(REFUSAL_MESSAGE, { exact: true })).toHaveCount(1);
        await cancel.click();
        await expect(row).toBeVisible();
        await openDelete();
        await expect(dialog.getByTestId("outgoing-webhook-delete-error")).toHaveCount(0);
        await cancel.click();
      } finally {
        await deleteGate.dispose();
      }
      await screenshot(page, "outgoing-webhooks-admin");
      const renamedPicker = await openChannelPicker();
      await expect(
        renamedPicker.getByRole("option", { name: "PagerDuty relay edited", exact: true }),
      ).toBeAttached();
      await expect(
        renamedPicker.getByRole("option", { name: "PagerDuty relay production", exact: true }),
      ).toHaveCount(0);
      await returnToIntegrations();
      const member = await memberPage(browser, request, f);
      try {
        await member.page.getByTestId("settings-modal-tab-integrations").click();
        const section = member.page.getByTestId("outgoing-webhooks");
        const memberRow = member.page.getByTestId("outgoing-webhook-row-" + destination.id);
        await expect(memberRow).toContainText("PagerDuty relay edited");
        await expect(memberRow).toContainText("draft.webhook.e2e.test");
        await expect(memberRow).not.toContainText("hidden-path");
        await expect(memberRow).not.toContainText("Authorization");
        await expect(memberRow.getByRole("cell")).toHaveCount(2);
        await expect(section.getByRole("columnheader", { name: "Last delivery" })).toHaveCount(0);
        await expect(member.page.getByTestId("outgoing-webhook-add")).toHaveCount(0);
        await expect(section.getByTestId("outgoing-webhook-test")).toHaveCount(0);
        for (const width of [390, 768, 900, 1024, 1280]) {
          await settingsTableLayout(member.page, section, width);
          await memberRow.scrollIntoViewIfNeeded();
          await expect(memberRow).toBeInViewport({ ratio: 1 });
          for (const cell of await memberRow.getByRole("cell").all()) {
            await noHorizontalScroll(member.page, cell);
          }
          await screenshot(member.page, "outgoing-webhooks-member-" + String(width));
        }
      } finally {
        await member.context.close();
      }
      await row.getByRole("button", { name: "Actions for PagerDuty relay edited" }).click();
      await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
      const confirmation = page.getByRole("alertdialog");
      await confirmation.getByRole("button", { name: "Delete", exact: true }).click();
      await expect(confirmation).toBeHidden();
      await expect(row).toBeHidden();
      await expect(
        (await openChannelPicker()).getByRole("option", {
          name: "PagerDuty relay edited",
          exact: true,
        }),
      ).toHaveCount(0);
      await returnToIntegrations();
    } finally {
      await background.expectAllowed([
        /tRPC error CONFLICT: This exact command was refused by the test gate: .*outgoingWebhooks\.delete/,
      ]);
      background.dispose();
    }
  });
});
