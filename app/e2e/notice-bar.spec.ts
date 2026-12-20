import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { loginViaApi } from "./helpers/login";
import { createTrpcClient } from "./helpers/trpc-client";
import { openAccountSettings } from "./helpers/sidebar";

const UI_TIMEOUT = 20_000;

test("lists project git email overrides by organization and persists an edit", async ({
  page,
  request,
  baseURL,
}) => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const primarySlug = `identity-a-${suffix}`;
  const secondarySlug = `identity-b-${suffix}`;
  const seed = await seedAuthUserAndOrg(request, {
    email: `identity-${suffix}@example.com`,
    password: "password12345",
    handle: `identity-${suffix}`,
    organizationHandle: primarySlug,
  });
  await loginViaApi(page, seed);
  const cookie = (await page.context().cookies())
    .map(({ name, value }) => `${name}=${value}`)
    .join("; ");
  const client = createTrpcClient(baseURL ?? "http://localhost:3000", cookie);
  const second = await client.account.create.mutate({ slug: secondarySlug });
  const hostSlug = `host-${suffix}`;
  const foreignSlug = `shared-${suffix}`;
  const host = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: hostSlug,
  });
  const foreign = await client.projectRemotes.createForAccount.mutate({
    accountId: second.id,
    slug: foreignSlug,
  });
  expect(host).toBeDefined();
  expect(foreign).toBeDefined();

  await page.goto("/home");
  await openAccountSettings(page, "profile");
  const trigger = page.getByTestId("account-git-email-overrides");
  const popover = page.getByTestId("account-git-email-overrides-popover");
  await trigger.click();
  const hostGroup = popover.getByTestId(`account-git-email-override-org-${primarySlug}`);
  const foreignGroup = popover.getByTestId(`account-git-email-override-org-${secondarySlug}`);
  await expect(hostGroup.getByTestId(`account-git-email-override-${hostSlug}`)).toBeVisible();
  const field = foreignGroup.getByTestId(`account-git-email-override-${foreignSlug}`);
  await expect(field).toHaveAttribute("placeholder", seed.email);
  const override = `override-${suffix}@example.com`;
  await field.fill(override);
  await field.press("Enter");
  await expect
    .poll(
      async () =>
        (await client.user.listProjectGitEmails.query()).find((p) => p.projectId === foreign?.id)
          ?.gitEmail,
    )
    .toBe(override);
  await expect(trigger).toContainText("1 overridden");
  await field.press("Escape");
  await expect(popover).toBeHidden();

  await page.reload();
  await openAccountSettings(page, "profile");
  await trigger.click();
  await expect(field).toHaveValue(override);
});

/**
 * The global notice bar, driven by the duplicate-git-email check.
 *
 * Two things here are the point, and neither is visible in a unit test:
 *  - the bar is SSR'd from the layout, so it must be up on first paint with the
 *    shell already shortened beneath it;
 *  - dismissing goes mutation → server → `/ws/user` push, so the bar clearing
 *    WITHOUT a reload is what proves that round trip is wired end to end.
 */
test.describe("Notice bar — duplicate git email", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let sharedGitEmail = "";

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-notice-${unique}@example.com`,
      password: "password12345",
      handle: `pwnotice-${unique}`,
      organizationHandle: `notice-e2e-org-${unique}`,
    });
    sharedGitEmail = `shared-${unique}@example.com`;
  });

  test("shows the collision, opens settings, and dismisses over the socket", async ({
    page,
    baseURL,
  }) => {
    const origin = baseURL ?? "http://localhost:3000";
    await loginViaApi(page, { email: seed.email, password: seed.password });

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);

    // The viewer takes the shared address first (no collision yet, so the guard
    // permits it), then a second member is seeded onto it directly — around
    // `user.update`, whose guard exists to refuse exactly that. The notice is
    // for collisions that already exist.
    const self = await client.user.getSelf.query();
    expect(self).not.toBeNull();
    await client.user.update.mutate({ id: self?.id ?? "", gitEmail: sharedGitEmail });
    await client.e2e.seedCollidingGitEmailMember.mutate({
      handle: `peer${String(Date.now()).slice(-8)}`,
      email: `peer-${String(Date.now()).slice(-8)}@example.com`,
      gitEmail: sharedGitEmail,
    });

    await page.goto("/home");

    const bar = page.getByTestId("notice-bar").filter({ hasText: sharedGitEmail });
    await expect(bar).toBeVisible({ timeout: UI_TIMEOUT });

    // The shell must start BELOW the bar, not under it — the desktop left
    // sidebar is `position: fixed`, which is the piece that regresses.
    const barBox = await bar.boundingBox();
    const sidebarBox = await page.getByTestId("sidebar-account-menu-trigger").boundingBox();
    expect(barBox).not.toBeNull();
    expect(sidebarBox).not.toBeNull();
    if (barBox && sidebarBox) {
      expect(sidebarBox.y).toBeGreaterThanOrEqual(barBox.y + barBox.height - 1);
    }

    // The card body is inert: a click on the message opens nothing.
    await bar.locator("p").click();
    await expect(page.locator("#account-git-email")).toHaveCount(0);

    // The action button opens account settings on Profile. Assert the Git
    // identity FIELD, not the rail tab — the tab is present whenever the modal
    // is mounted, whichever tab is active, so it would prove nothing.
    await bar.getByTestId("notice-bar-action").click();
    await expect(page.locator("#account-git-email")).toBeVisible({ timeout: UI_TIMEOUT });
    await page.keyboard.press("Escape");
    await expect(page.locator("#account-git-email")).toBeHidden({ timeout: UI_TIMEOUT });

    // Hold confirmation until the real height transition is paused halfway.
    // A fast pushed frame must not remove the well's transition chrome.
    let releaseDismiss: () => void = () => undefined;
    const dismissal = new Promise<void>((resolve) => {
      releaseDismiss = resolve;
    });
    await page.route("**/api/trpc/user.dismissNotice**", async (route) => {
      await dismissal;
      await route.continue();
    });
    const well = page.locator(".notice-well");
    await well.evaluate((element) => {
      const freeze = (event: Event) => {
        if (
          event.target !== element ||
          !(event instanceof TransitionEvent) ||
          event.propertyName !== "height"
        )
          return;
        const transition = element
          .getAnimations()
          .find(
            (animation) =>
              animation instanceof CSSTransition && animation.transitionProperty === "height",
          );
        if (transition) {
          transition.pause();
          transition.currentTime = 100;
        }
        element.removeEventListener("transitionrun", freeze);
      };
      element.addEventListener("transitionrun", freeze);
    });
    try {
      await page.getByTestId("notice-bar-dismiss").click();
      await expect
        .poll(() =>
          well.evaluate((element) =>
            element.getAnimations().some((animation) => animation.playState === "paused"),
          ),
        )
        .toBe(true);
      const halfway = await well.evaluate((element) => element.getBoundingClientRect().height);
      expect(halfway).toBeGreaterThan(0);
      if (!barBox) throw new Error("Notice bar geometry missing");
      expect(halfway).toBeLessThan(barBox.height);
      releaseDismiss();
      // No reload: card removal proves the server's pushed confirmation landed.
      await expect(bar).toHaveCount(0, { timeout: UI_TIMEOUT });
      await expect(well).toHaveCount(1);
      expect(await well.evaluate((element) => element.getBoundingClientRect().height)).toBe(
        halfway,
      );
      await well.evaluate((element) => {
        for (const animation of element.getAnimations()) animation.finish();
      });
      await expect
        .poll(() => well.evaluate((element) => element.getBoundingClientRect().height))
        .toBe(0);
    } finally {
      releaseDismiss();
      await page.unroute("**/api/trpc/user.dismissNotice**");
    }

    await page.reload();
    await expect(page.getByTestId("notice-bar").filter({ hasText: sharedGitEmail })).toBeHidden({
      timeout: UI_TIMEOUT,
    });
  });
});

test("Provider delivery warnings are account-scoped, user-dismissed and episode-fenced at 390px", async ({
  page,
  request,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const unique = crypto.randomUUID().slice(0, 8);
  const owner = await seedAuthUserAndOrg(request, {
    email: `provider-owner-${unique}@example.com`,
    password: "password12345",
    handle: `provider-owner-${unique}`,
    organizationHandle: `provider-owner-${unique}`,
  });
  await loginViaApi(page, owner);
  const origin = baseURL ?? "http://localhost:3000";
  const clientFor = async (target: typeof page) =>
    createTrpcClient(
      origin,
      (await target.context().cookies())
        .map((cookie) => `${cookie.name}=${cookie.value}`)
        .join("; "),
    );
  const client = await clientFor(page);
  const peerEmail = `provider-peer-${unique}@example.com`;
  await client.e2e.seedCollidingGitEmailMember.mutate({
    handle: `provider-peer-${unique}`,
    email: peerEmail,
    gitEmail: peerEmail,
  });
  const peerContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const otherContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const peer = await peerContext.newPage();
    await loginViaApi(peer, { email: peerEmail, password: "password12345" });
    const other = await seedAuthUserAndOrg(request, {
      email: `provider-other-${unique}@example.com`,
      password: "password12345",
      handle: `provider-other-${unique}`,
      organizationHandle: `provider-other-${unique}`,
    });
    const otherPage = await otherContext.newPage();
    await loginViaApi(otherPage, other);
    const otherClient = await clientFor(otherPage);
    const tasksFor = async (api: typeof client, accountId: string, suffix: string) => {
      const project = await api.projectRemotes.createForAccount.mutate({
        accountId,
        slug: `provider-${suffix}-${unique}`,
      });
      if (!project) throw new Error("Provider fixture project missing");
      const role = await api.role.create.mutate({
        projectId: project.id,
        name: "Coordinator",
        description: "Provider notice",
        systemPrompt: "Coordinate",
        agent: { type: "claude", model: "sonnet" },
      });
      if (!role) throw new Error("Provider fixture role missing");
      const workflow = await api.workflow.create.mutate({
        projectId: project.id,
        name: "Provider-notice",
        coordinatorRoleId: role.id,
        roleIds: [],
      });
      if (!workflow) throw new Error("Provider fixture workflow missing");
      return Promise.all(
        [1, 2].map((index) =>
          api.task.create.mutate({
            projectId: project.id,
            workflowId: workflow.id,
            slug: `provider-${suffix}-${String(index)}-${unique}`,
            title: `Private destination ${suffix}`,
            content: "Provider fixture",
            deliverable: "answer",
          }),
        ),
      );
    };
    const [first, second] = await tasksFor(client, owner.organizationId, "main");
    const [isolated] = await tasksFor(otherClient, other.organizationId, "other");
    if (!first || !second || !isolated) throw new Error("Provider fixture tasks missing");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/api/go/task/${first.id}`);
    await peer.goto("/home");
    await otherPage.goto("/home");
    const bar = (target: typeof page) => target.getByTestId("notice-bar");
    const gitlab = (target: typeof page) =>
      bar(target).filter({ hasText: "Deliveries to GitLab are failing." });
    const outcome = (
      taskId: string,
      provider: "gitlab" | "github",
      value: "failure" | "success",
      api = client,
    ) => api.e2e.recordProviderDeliveryOutcome.mutate({ taskId, provider, outcome: value });
    await outcome(first.id, "gitlab", "failure");
    await outcome(first.id, "gitlab", "failure");
    await expect(bar(page)).toHaveCount(0);
    await expect(bar(peer)).toHaveCount(0);
    await outcome(second.id, "gitlab", "failure");
    await expect(gitlab(page)).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(gitlab(peer)).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(bar(page)).toHaveCount(1);
    await expect(bar(page)).not.toContainText("Private destination");
    await expect(page.getByText("Delivery failures", { exact: true })).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(1);
    await page.getByTestId("notice-bar-dismiss").click();
    await expect(bar(page)).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect(gitlab(peer)).toBeVisible();
    await outcome(second.id, "gitlab", "failure");
    await expect(bar(page)).toHaveCount(0);
    await outcome(first.id, "gitlab", "success");
    await expect(bar(peer)).toHaveCount(0, { timeout: UI_TIMEOUT });
    for (let index = 0; index < 3; index++) await outcome(second.id, "gitlab", "failure");
    await expect(gitlab(page)).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(gitlab(peer)).toBeVisible({ timeout: UI_TIMEOUT });
    await outcome(first.id, "gitlab", "success");
    await expect(bar(page)).toHaveCount(0, { timeout: UI_TIMEOUT });
    for (let index = 0; index < 3; index++)
      await outcome(isolated.id, "gitlab", "failure", otherClient);
    await expect(gitlab(otherPage)).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(bar(page)).toHaveCount(0);
    await expect(bar(peer)).toHaveCount(0);
    for (let index = 0; index < 3; index++) await outcome(first.id, "github", "failure");
    await expect(bar(page).filter({ hasText: "Deliveries to GitHub are failing." })).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await outcome(second.id, "gitlab", "success");
    await expect(bar(page).filter({ hasText: "Deliveries to GitHub are failing." })).toBeVisible();
    await outcome(first.id, "github", "success");
    await expect(bar(page)).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect(gitlab(otherPage)).toBeVisible();
  } finally {
    await peerContext.close();
    await otherContext.close();
  }
});

test("external failure notices cap at three and admin Retry clears a group", async ({
  page,
  request,
  baseURL,
}) => {
  const unique = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `external-${unique}@example.com`,
    password: "password12345",
    handle: `ext-${unique}`,
    organizationHandle: `ext-${unique}`,
  });
  await loginViaApi(page, seed);
  const cookies = (await page.context().cookies())
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  const client = createTrpcClient(baseURL ?? "http://localhost:3000", cookies);
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `provider-${unique}`,
  });
  if (!project) throw new Error("expected project");
  await client.e2e.seedExternalFailures.mutate({ projectId: project.id, count: 4 });
  // Phone width: the action is reachable as a button, not only by a card click.
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto("/home");
  const bar = page.getByTestId("notice-bar").filter({ hasText: "access refused" });
  await expect(bar).toBeVisible({ timeout: UI_TIMEOUT });
  await expect(bar).toContainText("MCP");
  await expect(bar).toContainText("+2 more");
  // The message body is inert: clicking it sends no retry.
  const retries: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("externalFailure.retry")) retries.push(req.url());
  });
  await bar.locator("p").click();
  await expect(bar.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  expect(retries).toHaveLength(0);
  await bar.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.poll(() => retries.length).toBe(1);
  await expect(bar).not.toContainText("MCP", { timeout: UI_TIMEOUT });
  await page.screenshot({
    path: process.env.UNC_EXTERNAL_FAILURE_SCREENSHOT ?? "/tmp/external-failure-notice.png",
  });
});

test("external failure task notices are participant-only for non-admin members", async ({
  page,
  request,
  baseURL,
}) => {
  const unique = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `audience-${unique}@example.com`,
    password: "password12345",
    handle: `aud-${unique}`,
    organizationHandle: `aud-${unique}`,
  });
  await loginViaApi(page, seed);
  const cookies = (await page.context().cookies())
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  const client = createTrpcClient(baseURL ?? "http://localhost:3000", cookies);
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `audience-${unique}`,
  });
  if (!project) throw new Error("expected project");
  const email = `participant-${unique}@example.com`;
  const member = await client.e2e.seedCollidingGitEmailMember.mutate({
    email,
    handle: `part-${unique}`,
    gitEmail: email,
  });
  const outsiderEmail = `outside-${unique}@example.com`;
  await client.e2e.seedCollidingGitEmailMember.mutate({
    email: outsiderEmail,
    handle: `out-${unique}`,
    gitEmail: outsiderEmail,
  });
  await client.e2e.seedExternalFailures.mutate({
    projectId: project.id,
    participantId: member.userId,
  });
  await page.context().clearCookies();
  await loginViaApi(page, { email, password: "password12345" });
  // A phone viewport: the controls take their own row, so the failure reason
  // keeps the card's width rather than the leftovers beside the controls.
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto("/home");
  const bar = page.getByTestId("notice-bar").filter({ hasText: "access refused" });
  await expect(bar).toBeVisible({ timeout: UI_TIMEOUT });
  await expect(bar.getByRole("link", { name: "Open task" })).toHaveCount(1);
  await expect(bar.getByRole("link", { name: "Open task" })).toBeVisible();
  await expect(bar.getByTestId("notice-bar-action")).toHaveCount(0);
  await expect(bar.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  const layout = await bar.evaluate((card) => {
    const message = card.querySelector("p");
    return {
      overflow: card.scrollWidth - card.clientWidth,
      messageWidth: message?.getBoundingClientRect().width ?? 0,
      cardWidth: card.clientWidth,
    };
  });
  expect(layout.overflow).toBeLessThanOrEqual(0);
  expect(layout.messageWidth).toBeGreaterThan(layout.cardWidth * 0.6);
  await page.screenshot({
    path:
      process.env.UNC_EXTERNAL_FAILURE_MOBILE_SCREENSHOT ??
      "/tmp/external-failure-notice-participant-mobile.png",
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  // Leave the signed-in app first: once its cookies go, the open page would
  // redirect to /login and race the next sign-in.
  await page.goto("about:blank");
  await page.context().clearCookies();
  await loginViaApi(page, { email: outsiderEmail, password: "password12345" });
  await page.goto("/home");
  await expect(bar).toHaveCount(0);
});
