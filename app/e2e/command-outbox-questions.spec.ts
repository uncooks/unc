import { expect, test, type Page } from "@playwright/test";
import {
  commandRows,
  exerciseQueuedCommand,
  gateCommandEvidence,
  gateCommandFrames,
  gateCommandProcedure,
  REFUSAL_MESSAGE,
  openAlertDialog,
} from "./helpers/command-outbox";
import { fillCommandEditor, seedCommandFixture } from "./helpers/command-fixture";
import { createE2eMcpClient } from "./helpers/mcp";
import { blockCommandStorageWrites } from "./helpers/client-storage-block";
import { seedLegacyAcceptedCommand } from "./helpers/legacy-command";
import {
  expectNoCommandNotices,
  expectTranscriptTail,
  localCommandRow,
  openCommandDialog,
} from "./helpers/command-destinations";

const QUESTION = "Which delivery contract should this question use?";
const SECOND_QUESTION = "Wait for the migration before deploying this change to production?";
const ANSWER = "Keep the free-text override and selected option";
const DISMISS = "Please ask again after the migration";
const CHOICE = "Keep the selected option";
const answerEditor = (page: Page) => page.locator('[aria-label="Your answer"]');
const questionPanel = (page: Page) => page.locator("div.relative.flex.flex-col.gap-0.py-2.pl-6");

test.describe("Question commands at their transcript destination", () => {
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

  const seedQuestion = async (nullAsker = false, multi = false) => {
    const { task } = await fixture.createTask();
    if (nullAsker) {
      await fixture.client.e2e.injectTodo.mutate({
        projectId: fixture.projectId,
        taskId: task.id,
        kind: "question",
        content: QUESTION,
        targetType: "user",
        targetUser: fixture.user.handle,
      });
    } else {
      const mcp = await createE2eMcpClient(origin, {
        projectId: fixture.projectId,
        task: `task_${task.number}`,
        sub: "coordinator",
        role: "coordinator",
        executionGeneration: 0,
      });
      await mcp.callToolText("ask_user", {
        user: fixture.user.handle,
        questions: [
          { content: QUESTION, choices: [CHOICE, "Try another option"] },
          ...(multi ? [{ content: SECOND_QUESTION, choices: ["Yes", "No"] }] : []),
        ],
      });
    }
    return task;
  };

  const prepare = async (page: Page, dismiss: boolean, nullAsker = false) => {
    // A restored draft is ready to retry. Keep its settled editor state intact.
    if ((await answerEditor(page).textContent()) !== ANSWER) {
      if (!nullAsker) {
        await page.getByRole("button", { name: CHOICE }).click();
        await expect(page.getByRole("button", { name: CHOICE })).toHaveClass(/bg-primary\/10/);
      }
      await fillCommandEditor(page, ANSWER, '[aria-label="Your answer"]');
    }
    if (!nullAsker) {
      // Free text owns the highlight once Milkdown's debounced change reaches the question state.
      // Settle that edit before submitting and then testing a clear back to the chosen option.
      await expect(page.getByRole("button", { name: CHOICE })).not.toHaveClass(/bg-primary\/10/);
    }
    if (dismiss) {
      await openAlertDialog(page, page.getByRole("button", { name: "Dismiss", exact: true }));
      await fillCommandEditor(page, DISMISS, '[aria-labelledby="dismiss-msg-label"]');
    }
  };
  const submit = (page: Page, dismiss: boolean) =>
    dismiss
      ? openCommandDialog(page).getByRole("button", { name: "Dismiss", exact: true }).click()
      : page.getByRole("button", { name: "Answer", exact: true }).click();
  const assertDraft = async (page: Page, dismiss: boolean) => {
    await expect(questionPanel(page)).toHaveCount(1);
    if (dismiss) {
      await expect(openCommandDialog(page)).toBeVisible();
      await expect(page.locator('[aria-labelledby="dismiss-msg-label"]')).toContainText(DISMISS);
      await openCommandDialog(page).getByRole("button", { name: "Cancel", exact: true }).click();
    }
    await expect(answerEditor(page)).toContainText(ANSWER);
    await expect(answerEditor(page)).toBeEditable();
    // The answer editor stays editable during persistence. Wait for the source controls too.
    await expect(page.getByRole("button", { name: "Answer", exact: true })).toBeEnabled();
    await answerEditor(page).press("ControlOrMeta+a");
    await answerEditor(page).press("Backspace");
    await expect(answerEditor(page)).toHaveText("");
    await expect(page.getByRole("button", { name: CHOICE })).toHaveClass(/bg-primary\/10/);
    await fillCommandEditor(page, ANSWER, '[aria-label="Your answer"]');
    await expect(page.getByRole("button", { name: CHOICE })).not.toHaveClass(/bg-primary\/10/);
  };

  for (const dismiss of [false, true]) {
    const kind = dismiss ? "dismissUserQuestion" : "answerUserQuestion";
    test(`${kind} unmounts the panel, restores its draft on refusal and settles once`, async ({
      page,
    }) => {
      const frames = await gateCommandFrames(page);
      const task = await seedQuestion();
      await fixture.openTask(page, task.id);
      await expect(questionPanel(page)).toBeVisible({ timeout: 20_000 });
      await exerciseQueuedCommand({
        page,
        taskId: task.id,
        frames,
        procedure: `task.${kind}`,
        pendingSelector: `[data-testid="local-command-row"][data-command-kind="${kind}"]`,
        source: () => questionPanel(page),
        destination: () => localCommandRow(page, kind),
        confirmed: () =>
          page.getByTestId("directed-message").filter({ hasText: dismiss ? DISMISS : ANSWER }),
        prepare: () => prepare(page, dismiss),
        submit: () => submit(page, dismiss),
        afterRefusal: async () => {
          await assertDraft(page, dismiss);
          await expectNoCommandNotices(page);
        },
        confirm: async () => {
          await expectTranscriptTail(localCommandRow(page, kind));
          await expect(questionPanel(page)).toHaveCount(0);
          await expect(
            page.getByRole("button", { name: "Answer", exact: true, includeHidden: true }),
          ).toHaveCount(0);
          await expectNoCommandNotices(page);
        },
      });
      await expectNoCommandNotices(page);
    });

    test(`${kind} restores selected option and free text after a reload refusal`, async ({
      page,
    }) => {
      const gate = await gateCommandProcedure(page, `task.${kind}`);
      try {
        const task = await seedQuestion();
        await fixture.openTask(page, task.id);
        await prepare(page, dismiss);
        await submit(page, dismiss);
        await expect(localCommandRow(page, kind)).toBeVisible();
        await expect.poll(async () => (await commandRows(page)).length).toBe(1);
        const id = (await commandRows(page))[0]?.commandId;
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(localCommandRow(page, kind)).toHaveAttribute(
          "data-command-id",
          id ?? "missing",
        );
        await expect(questionPanel(page)).toHaveCount(0);
        gate.release("refuse");
        await expect(
          page.locator("[data-sonner-toast]").filter({ hasText: REFUSAL_MESSAGE }),
        ).toBeVisible();
        await expect(localCommandRow(page, kind)).toHaveCount(0);
        await assertDraft(page, dismiss);
        await expectNoCommandNotices(page);
      } finally {
        await gate.dispose();
      }
    });

    test(`${kind} refuses an IndexedDB write without sending or changing the draft`, async ({
      page,
    }) => {
      const gate = await gateCommandProcedure(page, `task.${kind}`);
      let restore: (() => Promise<void>) | undefined;
      try {
        const task = await seedQuestion();
        await fixture.openTask(page, task.id);
        await prepare(page, dismiss);
        restore = await blockCommandStorageWrites(page);
        await submit(page, dismiss);
        await expect(page.locator("[data-sonner-toast]")).toBeVisible();
        await expect(localCommandRow(page, kind)).toHaveCount(0);
        expect(await commandRows(page)).toEqual([]);
        expect(gate.calls).toHaveLength(0);
        await assertDraft(page, dismiss);
        await expectNoCommandNotices(page);
      } finally {
        await restore?.();
        await gate.dispose();
      }
    });
  }

  for (const multi of [false, true]) {
    test(`confirmed ${multi ? "multi-question" : "single-question"} answer keeps its row while stale question slices are held`, async ({
      page,
    }) => {
      page.setDefaultTimeout(15_000);
      const task = await seedQuestion(false, multi);
      const gate = await gateCommandProcedure(page, "task.answerUserQuestion");
      const evidence = await gateCommandEvidence(page, task.id);
      try {
        await fixture.openTask(page, task.id);
        if (multi) {
          await fillCommandEditor(page, ANSWER, `[aria-label="Your answer: ${QUESTION}"]`);
          await expect(
            page.getByRole("button", { name: QUESTION, exact: true }).locator("svg"),
          ).toBeVisible();
          await page.getByRole("button", { name: SECOND_QUESTION, exact: true }).click();
          await page.getByRole("button", { name: /^2 No$/ }).click();
        } else {
          await prepare(page, false);
        }
        evidence.hold();
        if (multi) await page.getByRole("button", { name: "Submit answers", exact: true }).click();
        else await submit(page, false);
        const pending = localCommandRow(page, "answerUserQuestion");
        await expect(pending).toBeVisible();
        const prose = await pending.locator(".md-prose").elementHandle();
        if (multi) {
          await expect(pending).toContainText(`answered] by user_${fixture.user.handle}:`);
          await expect(pending).toContainText(`${SECOND_QUESTION.slice(0, 50)}…: No`);
        }
        const beforeText = await pending.locator(".md-prose").innerText();
        const before = await pending.boundingBox();
        const probe = await page.evaluateHandle(() => {
          const state = { reappeared: false };
          const observer = new MutationObserver(() => {
            if (document.querySelector('[aria-label^="Your answer"]')) state.reappeared = true;
          });
          observer.observe(document.body, { childList: true, subtree: true });
          return { state, observer };
        });
        gate.release();
        const confirmed = page.getByTestId("directed-message").filter({ hasText: ANSWER });
        await expect(confirmed).toBeVisible();
        expect(await confirmed.locator(".md-prose").innerText()).toBe(beforeText);
        await expect(pending).toHaveCount(0);
        await expect(questionPanel(page)).toHaveCount(0);
        expect(await prose.evaluate((node) => node.isConnected)).toBe(true);
        const after = await confirmed.boundingBox();
        if (!before || !after) throw new Error("Answer geometry missing");
        expect(Math.abs(before.x - after.x)).toBeLessThan(1);
        expect(Math.abs(before.width - after.width)).toBeLessThan(1);
        expect(Math.abs(before.height - after.height)).toBeLessThan(1);
        evidence.release();
        await expect.poll(async () => (await commandRows(page)).length).toBe(0);
        expect(
          await probe.evaluate(({ state, observer }) => {
            observer.disconnect();
            return state.reappeared;
          }),
        ).toBe(false);
        await probe.dispose();
        await prose.dispose();
      } finally {
        await evidence.dispose();
        await gate.dispose();
      }
    });
  }

  test("a null-asker answer settles from its accepted outcome without a drawn turn", async ({
    page,
  }) => {
    const gate = await gateCommandProcedure(page, "task.answerUserQuestion");
    try {
      const task = await seedQuestion(true);
      await fixture.openTask(page, task.id);
      await prepare(page, false, true);
      await submit(page, false);
      await expect(localCommandRow(page, "answerUserQuestion")).toBeVisible();
      await expect(questionPanel(page)).toHaveCount(0);
      gate.release();
      await expect.poll(async () => (await commandRows(page)).length).toBe(0);
      await expect(localCommandRow(page, "answerUserQuestion")).toHaveCount(0);
      await expect(page.getByTestId("directed-message").filter({ hasText: ANSWER })).toHaveCount(0);
      await expectNoCommandNotices(page);
    } finally {
      await gate.dispose();
    }
  });

  test("an accepted legacy command without settleBy reconciles after reload", async ({ page }) => {
    const frames = await gateCommandFrames(page);
    const task = await seedQuestion();
    const gate = await gateCommandProcedure(page, "task.answerUserQuestion");
    const evidence = await gateCommandEvidence(page, task.id);
    try {
      await fixture.openTask(page, task.id);
      await prepare(page, false);
      frames.hold();
      evidence.hold();
      await submit(page, false);
      await expect(localCommandRow(page, "answerUserQuestion")).toBeVisible();
      gate.release();
      await expect.poll(async () => (await commandRows(page))[0]?.state).toBe("accepted");
      const row = (await commandRows(page))[0];
      if (!row?.outcome) throw new Error("Accepted command outcome missing");
      await seedLegacyAcceptedCommand(page, { ...row, state: "accepted", outcome: row.outcome });
      expect((await commandRows(page))[0]?.outcome).not.toHaveProperty("settleBy");
      const attempts = gate.calls.length;
      await page.reload({ waitUntil: "domcontentloaded" });
      frames.release();
      evidence.release();
      await expect.poll(async () => (await commandRows(page)).length).toBe(0);
      await expect(localCommandRow(page, "answerUserQuestion")).toHaveCount(0);
      await expect(page.getByTestId("directed-message").filter({ hasText: ANSWER })).toHaveCount(1);
      expect(gate.calls).toHaveLength(attempts);
      await expectNoCommandNotices(page);
    } finally {
      frames.release();
      await evidence.dispose();
      await gate.dispose();
    }
  });
});
