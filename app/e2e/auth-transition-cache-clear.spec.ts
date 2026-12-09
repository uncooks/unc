import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { gotoResolved } from "./helpers/nav";
import {
  readClientCacheStore,
  readKvRows,
  readTaskEventRows,
  readCheckpointRows,
  readTaskSliceRows,
} from "./helpers/client-db";
import { seedCacheFixture, waitForDurableTask, holdCacheNetwork } from "./helpers/cache-first";
import { openAccountSettings } from "./helpers/sidebar";

test("sign-out purges five tables before navigation and a different user cannot restore the prior user's cache", async ({
  page,
  request,
  baseURL,
}) => {
  test.setTimeout(90_000);
  if (!baseURL) throw new Error("baseURL missing");
  const fixture = await seedCacheFixture(page, request, baseURL);
  const unique = `${Date.now()}${crypto.randomUUID().slice(0, 8)}`;
  const other = await seedAuthUserAndOrg(request, {
    email: `pw-other-${unique}@example.com`,
    password: "password12345",
    handle: `pwother-${unique}`,
    organizationHandle: `other-${unique}`,
  });
  await gotoResolved(page, `${baseURL}/api/go/task/${fixture.task.id}`);
  await expect(page.getByText(fixture.prose).first()).toBeVisible();
  await waitForDurableTask(page, fixture.task.id);
  await expect.poll(async () => (await readKvRows(page)).length).toBeGreaterThan(0);
  await expect
    .poll(async () => (await readClientCacheStore(page, "taskMeta")).length)
    .toBeGreaterThan(0);
  await openAccountSettings(page);
  await page.getByTestId("account-signout").click();
  await page.waitForURL("**/login");
  for (const name of ["kv", "taskEvents", "taskMeta", "checkpoint", "taskSlices"])
    expect(await readClientCacheStore(page, name), name).toEqual([]);

  const hold = await holdCacheNetwork(page);
  try {
    await page.getByTestId("login-email").fill(other.email);
    await page.getByTestId("login-password").fill(other.password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("**/home");
    await hold.started;
    await expect(page.getByTestId("client-cache-loading")).toHaveCount(0);
    expect(await readCheckpointRows(page)).toEqual([]);
    expect(await readTaskSliceRows(page)).toEqual([]);
    expect(await readTaskEventRows(page)).toEqual([]);
    await expect(page.getByTestId(`sidebar-task-link-${fixture.task.id}`)).toHaveCount(0);
    await expect(page.getByText(fixture.prose)).toHaveCount(0);
    hold.release();
    await expect(page.getByTestId(`sidebar-project-link-${fixture.project.id}`)).toHaveCount(0);
    await expect(page.getByText(fixture.title)).toHaveCount(0);
    await gotoResolved(page, `${baseURL}/api/go/task/${fixture.task.id}`);
    await expect(page.getByText(fixture.title)).toHaveCount(0);
    await expect(page.getByText(fixture.prose)).toHaveCount(0);
  } finally {
    await hold.dispose();
  }
});
