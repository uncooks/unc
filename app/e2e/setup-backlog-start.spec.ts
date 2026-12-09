import { expect, test } from "@playwright/test";
import { seedCommandFixture } from "./helpers/command-fixture";

test.describe("Setup, backlog and immediate start", () => {
  let fixture: Awaited<ReturnType<typeof seedCommandFixture>>;
  test.beforeAll(async ({ browser, request }, info) => {
    fixture = await seedCommandFixture(browser, request, info.project.use.baseURL ?? "");
  });
  test.afterAll(async () => {
    await fixture.runtime.close();
  });

  test("a setup task stays in backlog until the user starts", async ({ page }) => {
    const { client, projectId } = fixture;
    const { task } = await fixture.createTask({ created: true });
    await fixture.openTask(page, task.id);
    const row = page.getByTestId(`sidebar-task-link-${task.id}`).first();
    await expect(row).toBeVisible();
    await expect(row.getByRole("img")).toHaveCount(0);
    await expect(page.getByTestId("task-setup-queue-trigger")).toHaveCount(0);
    await expect(page.getByText("Approve & Queue", { exact: true })).toHaveCount(0);
    const listed = (await client.task.list.query({ projectId })).find(
      (item) => item.id === task.id,
    );
    expect(listed?.phase).toBe("setup");
    expect(listed).not.toHaveProperty("queueId");
    expect((await client.e2e.agentRows.query({ projectId, taskId: task.id })).agents).toEqual([]);
    await expect(page.getByTestId("task-setup-primary")).toBeEnabled();
    await page.getByTestId("task-setup-primary").click();
    await expect
      .poll(
        async () =>
          (await client.task.snapshot.query({ projectId, taskId: task.id }))?.taskState.phase,
      )
      .toBe("plan");
    await expect
      .poll(
        async () =>
          (await client.e2e.agentRows.query({ projectId, taskId: task.id })).agents.length,
      )
      .toBe(1);
  });

  test("plan review offers plain approval with no queue menu", async ({ page }) => {
    const { task } = await fixture.createTask({ plan: true });
    await fixture.openTask(page, task.id);
    await expect(page.getByTestId("plan-approve-full-primary")).toBeEnabled();
    await expect(page.getByTestId("plan-approve-full-chevron")).toHaveCount(0);
    await expect(page.getByText("Approve & Queue", { exact: true })).toHaveCount(0);
    await page.getByTestId("plan-approve-full-primary").click();
    await expect
      .poll(
        async () =>
          (
            await fixture.client.task.snapshot.query({
              projectId: fixture.projectId,
              taskId: task.id,
            })
          )?.taskState.phase,
      )
      .toBe("execute");
  });
});
