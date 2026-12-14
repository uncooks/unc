import { expect, test } from "@playwright/test";
import { seedCommandFixture } from "./helpers/command-fixture";
import { commandRows, gateCommandProcedure, REFUSAL_MESSAGE } from "./helpers/command-outbox";
import { blockCommandStorageWrites } from "./helpers/client-storage-block";
import { expectNoCommandNotices } from "./helpers/command-destinations";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { openProjectSettings } from "./helpers/sidebar";

test.describe("Analytics gardening Manager creation", () => {
  test.describe.configure({ timeout: 120_000 });
  let fixture: Awaited<ReturnType<typeof seedCommandFixture>>;
  let origin = "";
  test.beforeAll(async ({ browser, request }, info) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    origin = info.project.use.baseURL ?? "";
    fixture = await seedCommandFixture(browser, request, origin);
    const kind = await fixture.client.memory.createKind.mutate({
      projectId: fixture.projectId,
      name: "test",
      description: "Gardening fixture",
    });
    if (!kind) throw new Error("Gardening memory kind missing");
    await fixture.client.memory.create.mutate({
      projectId: fixture.projectId,
      kindId: kind.id,
      description: "Unlinked gardening memory",
      content: "A gardening pass reviews this orphan memory.",
    });
  });
  test.afterAll(async () => {
    await fixture.runtime.close();
  });

  for (const storageBlocked of [false, true]) {
    test(
      storageBlocked
        ? "gardening creates a Manager independently of command-outbox storage"
        : "pending creation blocks duplicates and a refused creation can be retried",
      async ({ page }) => {
        await loginViaApi(page, fixture.user);
        await gotoResolved(page, `${origin}/api/go/project/${fixture.projectId}`);
        await openProjectSettings(page, fixture.projectId, "analytics");
        const button = page.getByTestId("analytics-gardening-pass");
        await expect(button).toBeEnabled({ timeout: 20_000 });
        const managers = () =>
          fixture.client.task.list.query({
            projectId: fixture.projectId,
            kinds: ["manager"],
          });
        const before = await managers();
        const gate = await gateCommandProcedure(page, "task.createManager");
        const restore = storageBlocked ? await blockCommandStorageWrites(page) : undefined;
        try {
          await button.click();
          await expect(button).toBeDisabled();
          await expect(button).toHaveText(/^Send gardening pass/);
          await expect(button.getByRole("status", { name: "Loading" })).toHaveCount(1);
          await expect.poll(() => gate.calls.length).toBe(1);
          const request = gate.calls[0]?.input;
          expect(request?.projectId).toBe(fixture.projectId);
          expect(request?.brief).toContain("Memory gardening pass");
          expect(request?.brief).toContain("Unlinked gardening memory");
          expect(request?.commandId).toEqual(expect.any(String));
          expect(await commandRows(page)).toEqual([]);
          expect(await managers()).toHaveLength(before.length);
          if (!storageBlocked) {
            gate.release("refuse");
            await expect(page.locator("[data-sonner-toast]")).toContainText(REFUSAL_MESSAGE);
            await expect(button).toBeEnabled();
            expect(await managers()).toHaveLength(before.length);
            expect(await commandRows(page)).toEqual([]);
            gate.hold();
            await button.click();
            await expect.poll(() => gate.calls.length).toBe(2);
            expect(gate.calls[1]?.input).toEqual(request);
          }
          gate.release();
          await expect(page).toHaveURL(/\/\d+$/);
          await expect.poll(async () => (await managers()).length).toBe(before.length + 1);
          const created = (await managers()).find(
            (task) => !before.some((prior) => prior.id === task.id),
          );
          expect(created?.title).toContain("Memory gardening pass");
          // Gardening lands in setup; Go is the user's.
          await expect(page.getByTestId("task-setup-primary")).toBeVisible();
          if (!created) throw new Error("gardening Manager missing");
          expect(
            (await fixture.client.task.get.query({ projectId: fixture.projectId, id: created.id }))
              ?.state.phase,
          ).toBe("setup");
          expect(await commandRows(page)).toEqual([]);
          await expectNoCommandNotices(page);
        } finally {
          await restore?.();
          await gate.dispose();
        }
      },
    );
  }
});
