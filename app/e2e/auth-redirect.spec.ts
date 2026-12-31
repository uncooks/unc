import { expect, test, type Page } from "@playwright/test";
import { commandRows, gateCommandProcedure } from "./helpers/command-outbox";
import { fillCommandEditor, seedCommandFixture } from "./helpers/command-fixture";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi, signInThroughForm } from "./helpers/login";
import { readInvitationToken, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { unroute } from "./helpers/routes";

/**
 * Auth loss on a signed-in page. Any tRPC `UNAUTHORIZED` sends the browser to
 * `/login?next=<current path>` once, and signing in returns there. The tRPC
 * cases abort `/api/auth/get-session`, so the websocket close probe cannot be
 * the one that redirects.
 */

async function blockSessionProbe(page: Page) {
  const pattern = "**/api/auth/get-session**";
  await page.route(pattern, (route) => route.abort("connectionfailed"));
  return () => unroute(page, pattern);
}

function loginUrlFor(path: string) {
  return new RegExp(
    `/login\\?next=${encodeURIComponent(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
  );
}

test.describe("Auth loss redirect", () => {
  test.describe.configure({ timeout: 120_000 });
  let fixture: Awaited<ReturnType<typeof seedCommandFixture>>;
  let origin = "";
  test.beforeAll(async ({ browser, request }, info) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    origin = info.project.use.baseURL ?? "";
    fixture = await seedCommandFixture(browser, request, origin);
  });
  test.afterAll(async () => {
    await fixture.runtime.close();
  });

  test("a tRPC UNAUTHORIZED redirects to /login and sign-in returns to the task", async ({
    page,
  }) => {
    const { task } = await fixture.createTask();
    await fixture.openTask(page, task.id);
    const path = new URL(page.url()).pathname;
    await expect(
      page
        .getByRole("main")
        .getByRole("heading", { name: `#${String(task.number)} Browser command fixture` }),
    ).toBeVisible();

    const unblock = await blockSessionProbe(page);
    const responseGate = Promise.withResolvers<undefined>();
    const trpcPattern = "**/api/trpc/**";
    await page.route(trpcPattern, async (route) => {
      const response = await route.fetch();
      await responseGate.promise;
      await route.fulfill({ response });
    });
    await page.context().clearCookies();
    try {
      await page.getByTestId("sidebar-global-search-trigger").click();
      await page.getByTestId("search-palette-input").fill("fixture");
    } finally {
      responseGate.resolve(undefined);
    }
    await expect(page).toHaveURL(loginUrlFor(path), { timeout: 20_000 });
    await unroute(page, trpcPattern);

    await unblock();
    await signInThroughForm(page, fixture.user);
    await expect(page).toHaveURL(new RegExp(`${path}$`), { timeout: 20_000 });
    await expect(
      page
        .getByRole("main")
        .getByRole("heading", { name: `#${String(task.number)} Browser command fixture` }),
    ).toBeVisible();
  });

  test("a command queued while signed out is sent once, with its id, after sign-in", async ({
    page,
  }) => {
    const { task } = await fixture.createTask();
    await fixture.openTask(page, task.id);
    const path = new URL(page.url()).pathname;
    const gate = await gateCommandProcedure(page, "task.sendCoordinatorInput");
    gate.release("pass");
    const message = `Queued while signed out ${String(Date.now())}`;
    await fillCommandEditor(page, message);

    const unblock = await blockSessionProbe(page);
    await page.context().clearCookies();
    await page.getByTestId("task-chat-send").click();
    await expect(page).toHaveURL(loginUrlFor(path), { timeout: 20_000 });
    const rows = await commandRows(page);
    expect(rows).toHaveLength(1);
    const commandId = rows[0]?.commandId;
    if (!commandId) throw new Error("queued command row missing");
    expect(gate.calls.map((call) => call.input.commandId)).toEqual([commandId]);

    await unblock();
    await signInThroughForm(page, fixture.user);
    await expect(page).toHaveURL(new RegExp(`${path}$`), { timeout: 20_000 });
    await expect(page.getByRole("main").getByText(message)).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => gate.calls.length, { timeout: 20_000 }).toBe(2);
    expect(gate.calls[1]?.input.commandId).toBe(commandId);
    // Give a duplicate send time to show up before asserting there was none.
    await page.waitForTimeout(2_000);
    expect(gate.calls).toHaveLength(2);
    await gate.dispose();
  });

  test("a removed member switching to a warm task lands on not-found", async ({
    browser,
    page,
    request,
  }) => {
    const first = (await fixture.createTask()).task;
    const second = (await fixture.createTask()).task;
    const unique = `${String(Date.now())}${crypto.randomUUID().slice(0, 6)}`;
    const member = await seedAuthUserAndOrg(request, {
      email: `pw-auth-member-${unique}@example.com`,
      password: "password12345",
      handle: `authmember-${unique}`,
      organizationHandle: `auth-member-${unique}`,
    });
    await fixture.client.invitation.create.mutate({
      accountId: fixture.user.organizationId,
      identifier: member.email,
      role: "member",
    });
    const memberContext = await browser.newContext();
    const memberPage = await memberContext.newPage();
    await loginViaApi(memberPage, member);
    const memberCookies = await memberContext.cookies();
    await memberContext.close();
    const memberClient = createTrpcClient(
      origin,
      memberCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    await memberClient.invitation.accept.mutate({ token: await readInvitationToken(member.email) });

    await loginViaApi(page, member);
    await page.goto(`${origin}/api/go/task/${first.id}`);
    await expect(page.getByTestId(`sidebar-task-link-${first.id}`)).toHaveClass(/task-sel/, {
      timeout: 20_000,
    });
    const secondLink = page.getByTestId(`sidebar-task-link-${second.id}`);
    await secondLink.click();
    await expect(secondLink).toHaveClass(/task-sel/);
    await page.getByTestId(`sidebar-task-link-${first.id}`).click();
    await expect(page.getByTestId(`sidebar-task-link-${first.id}`)).toHaveClass(/task-sel/);

    const members = await fixture.client.member.list.query({
      accountId: fixture.user.organizationId,
    });
    const memberId = members.find((row) => row.email === member.email.toLowerCase())?.memberId;
    if (!memberId) throw new Error("member row missing");
    await fixture.client.member.remove.mutate({
      accountId: fixture.user.organizationId,
      memberId,
    });

    // The revoked task socket may already have sent the page to not-found.
    await secondLink.click({ timeout: 2_000 }).catch(() => undefined);
    await expect(page).toHaveURL(/\/home$/, { timeout: 20_000 });
    await expect(page.getByTestId(`sidebar-task-link-${second.id}`)).toHaveCount(0);
  });
});
