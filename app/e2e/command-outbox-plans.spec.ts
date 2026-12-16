import { expect, test, type Page } from "@playwright/test";
import {
  COMMAND_UI_TIMEOUT,
  commandRows,
  exerciseQueuedCommand,
  gateCommandFrames,
  gateCommandProcedure,
  REFUSAL_MESSAGE,
  openAlertDialog,
} from "./helpers/command-outbox";
import { fillCommandEditor, seedCommandFixture } from "./helpers/command-fixture";
import {
  expectNoCommandNotices,
  expectTranscriptTail,
  localCommandRow,
  openCommandDialog,
} from "./helpers/command-destinations";
import { blockCommandStorageWrites } from "./helpers/client-storage-block";
import { addPlanRegionComment } from "./helpers/plan-region-comment";

const FEEDBACK = "Please keep the exact plan owner";
const COMMENT = "Keep this region comment across remounts";
const cases = ["approve", "reject-feedback", "reject-comments", "comment"] as const;

async function expectRegionDraft(page: Page): Promise<void> {
  await page.getByRole("button", { name: "1 comment", exact: true }).click();
  await expect(page.locator("[data-comment-id]")).toHaveCount(1);
  await expect(page.locator("[data-comment-id]")).toContainText(COMMENT);
  await page.keyboard.press("Escape");
}

test.describe("Plan commands at their transcript destination", () => {
  test.describe.configure({ timeout: 120_000 });
  let fixture: Awaited<ReturnType<typeof seedCommandFixture>>;
  test.beforeAll(async ({ browser, request }, info) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    fixture = await seedCommandFixture(browser, request, info.project.use.baseURL ?? "");
  });
  test.afterAll(async () => {
    await fixture.runtime.close();
  });

  for (const action of cases) {
    const kind =
      action === "approve" ? "approvePlan" : action === "comment" ? "commentOnPlan" : "rejectPlan";
    const variant =
      action === "comment"
        ? "plan-commented"
        : action.startsWith("reject")
          ? "plan-rejected"
          : "plan-approved";
    test(`${action} restores refusal drafts and confirms once`, async ({ page }) => {
      const frames = await gateCommandFrames(page);
      const { task } = await fixture.createTask({ plan: true });
      await fixture.openTask(page, task.id);
      await expect(page.getByTestId("plan-approve-full-primary")).toBeEnabled({ timeout: 20_000 });
      await exerciseQueuedCommand({
        page,
        taskId: task.id,
        frames,
        procedure: `task.${kind}`,
        pendingSelector: `[data-testid="local-command-row"][data-command-kind="${kind}"]`,
        refusalReusesCommandId: true,
        source: () => {
          const control =
            action === "approve"
              ? page.getByTestId("plan-approve-full-primary")
              : action === "reject-feedback"
                ? openCommandDialog(page).getByRole("button", { name: "Reject plan", exact: true })
                : action === "reject-comments"
                  ? page.getByTestId("plan-approve-full-reject")
                  : page.getByRole("button", { name: "Send", exact: true });
          return control.and(page.locator("button:enabled"));
        },
        destination: () => localCommandRow(page, kind),
        confirmed: () => page.getByTestId(`transcript-user-act-${variant}`),
        prepare: async () => {
          // Without comments Reject asks for feedback; a refusal reopens it filled.
          if (action === "reject-feedback") {
            if (await openCommandDialog(page).isVisible())
              await expect(
                openCommandDialog(page).locator('[contenteditable="true"]'),
              ).toContainText(FEEDBACK);
            else {
              await openAlertDialog(
                page,
                page.getByRole("button", { name: "Reject", exact: true }),
              );
              await fillCommandEditor(
                page,
                FEEDBACK,
                '[role="alertdialog"][data-open] [contenteditable="true"]',
              );
            }
          } else if (action === "reject-comments" || action === "comment") {
            if ((await page.getByRole("button", { name: "1 comment", exact: true }).count()) === 0)
              await addPlanRegionComment(page, "Keep the exact owner.", COMMENT);
          }
        },
        submit: () =>
          action === "approve"
            ? page.getByTestId("plan-approve-full-primary").click()
            : action === "reject-feedback"
              ? openCommandDialog(page)
                  .getByRole("button", { name: "Reject plan", exact: true })
                  .click()
              : page
                  .getByRole("button", {
                    name: action === "reject-comments" ? "Reject" : "Send",
                    exact: true,
                  })
                  .click(),
        afterRefusal: async () => {
          if (action === "reject-feedback") {
            await expect(openCommandDialog(page)).toBeVisible({ timeout: COMMAND_UI_TIMEOUT });
            await expect(openCommandDialog(page).locator('[contenteditable="true"]')).toContainText(
              FEEDBACK,
            );
          } else if (action === "reject-comments" || action === "comment")
            await expectRegionDraft(page);
          await expectNoCommandNotices(page);
        },
        confirm: async () => {
          if (action === "comment") await expectTranscriptTail(localCommandRow(page, kind));
          if (action.startsWith("reject") || action === "comment")
            await expect(localCommandRow(page, kind).locator(".chat-bubble.unsent")).toHaveCount(1);
          else await expect(localCommandRow(page, kind).locator(".chat-meta-row")).toHaveCount(1);
          await expectNoCommandNotices(page);
        },
      });
      await expectNoCommandNotices(page);
      if (action.startsWith("reject") || action === "comment") {
        const confirmed = page.getByTestId(`transcript-user-act-${variant}`);
        await expect(confirmed.locator(".chat-bubble")).toContainText(
          action === "reject-feedback" ? FEEDBACK : COMMENT,
        );
      }
      const plans = await fixture.client.task.planSlice.query({
        projectId: fixture.projectId,
        taskId: task.id,
      });
      expect(
        plans.plans.some(
          (plan) =>
            plan.approvalStatus ===
            (action === "comment"
              ? "pending"
              : action.startsWith("reject")
                ? "rejected"
                : "approved"),
        ),
      ).toBe(true);
    });
  }

  test("a plan Comment storage failure leaves the region draft and sends nothing", async ({
    page,
  }) => {
    const { task } = await fixture.createTask({ plan: true });
    await fixture.openTask(page, task.id);
    await addPlanRegionComment(page, "Keep the exact owner.", COMMENT);
    const gate = await gateCommandProcedure(page, "task.commentOnPlan");
    const restore = await blockCommandStorageWrites(page);
    try {
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await expect(page.locator("[data-sonner-toast]")).toBeVisible();
      await expect(page.getByTestId("plan-comment-content")).toBeVisible();
      await expectRegionDraft(page);
      expect(await commandRows(page)).toEqual([]);
      expect(gate.calls).toHaveLength(0);
      await expect(page.getByTestId("local-command-row")).toHaveCount(0);
      await expectNoCommandNotices(page);
    } finally {
      await restore();
      await gate.dispose();
    }
  });

  test("a reload refusal restores the plan region comment draft", async ({ page }) => {
    const { task } = await fixture.createTask({ plan: true });
    await fixture.openTask(page, task.id);
    await addPlanRegionComment(page, "Keep the exact owner.", COMMENT);
    const gate = await gateCommandProcedure(page, "task.commentOnPlan");
    try {
      await page.getByRole("button", { name: "Send", exact: true }).click();
      const pending = localCommandRow(page, "commentOnPlan");
      await expect(pending).toBeVisible();
      await expect.poll(async () => (await commandRows(page)).length).toBe(1);
      const row = (await commandRows(page))[0];
      if (!row) throw new Error("Saved plan command missing");
      expect(JSON.stringify(row.draft)).toContain(COMMENT);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(pending).toHaveAttribute("data-command-id", row.commandId);
      await expect(page.getByTestId("plan-comment-content")).toHaveCount(0);
      gate.release("refuse");
      await expect(
        page.locator("[data-sonner-toast]").filter({ hasText: REFUSAL_MESSAGE }),
      ).toBeVisible();
      await expect(pending).toHaveCount(0);
      await expect(page.getByTestId("plan-comment-content")).toBeVisible();
      await expectRegionDraft(page);
      await expectNoCommandNotices(page);
    } finally {
      await gate.dispose();
    }
  });

  test("a plan drawer decision stays open through pending and refusal, then closes on acceptance", async ({
    page,
  }) => {
    const { task } = await fixture.createTask({ plan: true });
    await fixture.openTask(page, task.id);
    await page.getByRole("button", { name: "Discuss", exact: true }).click();
    await page.getByTestId("sidebar-plan-open-latest").click();
    const source = () => page.getByTestId("plan-approve-drawer-primary");
    await expect(source()).toBeEnabled();
    const gate = await gateCommandProcedure(page, "task.approvePlan");
    try {
      await source().click();
      await expect(localCommandRow(page, "approvePlan")).toBeVisible();
      await expect(source()).toBeDisabled();
      await expectTranscriptTail(localCommandRow(page, "approvePlan"));
      gate.release("refuse");
      await expect(source()).toBeEnabled();
      await expect(localCommandRow(page, "approvePlan")).toHaveCount(0);
      gate.hold();
      await source().click();
      await expect(localCommandRow(page, "approvePlan")).toBeVisible();
      await expectTranscriptTail(localCommandRow(page, "approvePlan"));
      gate.release();
      await expect(localCommandRow(page, "approvePlan")).toHaveCount(0);
      await expect(source()).toHaveCount(0);
      try {
        await expect(page.getByTestId("transcript-user-act-plan-approved")).toHaveCount(1, {
          timeout: 20_000,
        });
      } catch (error) {
        console.error(
          "Plan drawer diagnostic",
          await page.locator("body").innerText(),
          await commandRows(page),
          await fixture.client.task.planSlice.query({
            projectId: fixture.projectId,
            taskId: task.id,
          }),
        );
        throw error;
      }
      await expectNoCommandNotices(page);
    } finally {
      await gate.dispose();
    }
  });
});
