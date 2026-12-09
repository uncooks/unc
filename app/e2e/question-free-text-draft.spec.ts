import { openPlanRegionComment } from "./helpers/plan-region-comment";
/**
 * Prose drafts follow the live editor, and socket frames leave a live editor alone.
 *
 * The fast-clear cases pause the page clock, so Milkdown's 200 ms change flush
 * cannot run between the keystrokes: the sequence is inside the window by
 * construction rather than by machine speed. Submit captures the live answer
 * into the draft, the clear empties the editor, and only then does the flush run.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { commandSuffix, seedCommandFixture } from "./helpers/command-fixture";
import { blockCommandStorageWrites } from "./helpers/client-storage-block";
import { createE2eMcpClient } from "./helpers/mcp";
import { gateCommandProcedure } from "./helpers/command-outbox";

const QUESTION = "Which rollout should the draft keep?";
const SECOND_QUESTION = "When should the rollout begin?";
const CHOICE = "Keep the staged rollout";
const ANSWER = "Ship it behind a flag";
const UI_TIMEOUT = 20_000;
const ACTIVE = /bg-primary\/10/;

const answerEditor = (page: Page) => page.locator('[aria-label="Your answer"]');
const choiceButton = (page: Page) => page.getByRole("button", { name: CHOICE });
/** The free-text row is the only `div` in the panel that takes the active highlight. */
const highlightedFreeText = (page: Page) =>
  page.locator("div.bg-primary\\/10").filter({ has: answerEditor(page) });
const editorRenders = async (editor: Locator): Promise<number> => {
  const raw = await editor
    .locator("xpath=ancestor::*[@data-editor-renders][1]")
    .getAttribute("data-editor-renders");
  if (raw === null) throw new Error("editor render counter is missing");
  return Number(raw);
};

const pauseBeforeTyping = async (page: Page) => {
  // Leave room for the round trip between reading the running clock and pausing it.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 60_000);
};

test.describe("Prose drafts against the live editor", () => {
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

  const seedQuestion = async (multi = false) => {
    const { task } = await fixture.createTask();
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
        { content: QUESTION, choices: [CHOICE, "Roll out everywhere"] },
        ...(multi ? [{ content: SECOND_QUESTION, choices: ["Now", "Tomorrow"] }] : []),
      ],
    });
    return task;
  };

  /**
   * Types with the page clock paused, then runs the clock past the 200 ms change
   * flush and waits for the one render that flush's value change causes. The
   * baseline it returns is sampled with no flush pending, so a later count
   * change can only come from something else.
   */
  const typeAndSettle = async (page: Page, editor: Locator, text: string): Promise<number> => {
    const initial = await editorRenders(editor);
    await pauseBeforeTyping(page);
    await page.keyboard.insertText(text);
    await expect(editor).toHaveText(text);
    for (let i = 0; i < 5; i++) await editor.press("ArrowLeft");
    await page.clock.runFor(500);
    await expect.poll(() => editorRenders(editor)).toBe(initial + 1);
    await page.clock.resume();
    return initial + 1;
  };

  /** A title change is an entity frame: the chat view and sidebar re-render. */
  const sendTitleFrame = async (page: Page, taskId: string) => {
    const title = `Draft frame ${commandSuffix()}`;
    await fixture.client.task.update.mutate({ projectId: fixture.projectId, taskId, title });
    await expect(page.getByText(title).first()).toBeVisible({ timeout: UI_TIMEOUT });
  };

  for (const settledPrefix of [false, true]) {
    test(`switching tabs before the flush preserves ${settledPrefix ? "the final words" : "the entire answer"}`, async ({
      page,
    }) => {
      const task = await seedQuestion(true);
      const gate = await gateCommandProcedure(page, "task.answerUserQuestion");
      try {
        await page.clock.install({ time: new Date() });
        await fixture.openTask(page, task.id);
        const firstTab = page.getByRole("button", { name: QUESTION, exact: true });
        const secondTab = page.getByRole("button", { name: SECOND_QUESTION, exact: true });
        const firstEditor = page.getByRole("textbox", {
          name: `Your answer: ${QUESTION}`,
          exact: true,
        });
        const secondEditor = page.getByRole("textbox", {
          name: `Your answer: ${SECOND_QUESTION}`,
          exact: true,
        });
        await firstEditor.click();
        await pauseBeforeTyping(page);
        if (settledPrefix) {
          await page.keyboard.insertText("Ship it");
          await page.clock.runFor(500);
          await expect(firstTab.locator("svg")).toBeVisible();
          await page.keyboard.insertText(" behind a flag");
        } else {
          await page.keyboard.insertText(ANSWER);
        }
        await expect(firstEditor).toHaveText(ANSWER);
        // The clock remains paused through the switch and the editor teardown.
        await secondTab.click();
        await expect(secondEditor).toBeEditable();
        await expect(firstTab.locator("svg")).toBeVisible();
        await firstTab.click();
        await expect(firstEditor).toHaveText(ANSWER);
        await secondTab.click();
        await expect(secondEditor).toBeEditable();
        await page.getByRole("button", { name: /^2 Tomorrow$/ }).click();
        const submit = page.getByRole("button", { name: "Submit answers", exact: true });
        await expect(submit).toBeEnabled();
        await page.clock.resume();
        await submit.click();
        await expect.poll(() => gate.calls.length).toBe(1);
        expect(gate.calls[0]?.input.answers).toEqual([ANSWER, "Tomorrow"]);
        gate.release();
        const confirmed = page.getByTestId("directed-message").filter({ hasText: ANSWER });
        await expect(confirmed).toBeVisible({ timeout: UI_TIMEOUT });
        await expect(confirmed).toContainText("Tomorrow");
        await expect(submit).toHaveCount(0);
      } finally {
        await page.clock.resume();
        await gate.dispose();
      }
    });
  }

  test("a choice that keeps the editor mounted discards live text before a tab switch", async ({
    page,
  }) => {
    const task = await seedQuestion(true);
    const gate = await gateCommandProcedure(page, "task.answerUserQuestion");
    try {
      await page.clock.install({ time: new Date() });
      await fixture.openTask(page, task.id);
      await choiceButton(page).click();
      const secondEditor = page.getByRole("textbox", {
        name: `Your answer: ${SECOND_QUESTION}`,
        exact: true,
      });
      await expect(secondEditor).toBeEditable();
      await page.getByRole("button", { name: /^1 Now$/ }).click();
      const submit = page.getByRole("button", { name: "Submit answers", exact: true });
      await expect(submit).toBeEnabled();
      await secondEditor.click();
      await pauseBeforeTyping(page);
      await page.keyboard.insertText("Abandoned free text");
      await expect(secondEditor).toHaveText("Abandoned free text");
      await page.getByRole("button", { name: /^2 Tomorrow$/ }).click();
      // All questions have answers, so selecting the choice keeps this editor mounted.
      await expect(secondEditor).toHaveText("");
      await page.getByRole("button", { name: QUESTION, exact: true }).click();
      await page.getByRole("button", { name: SECOND_QUESTION, exact: true }).click();
      await expect(secondEditor).toHaveText("");
      await expect(page.getByRole("button", { name: "Tomorrow", exact: true })).toHaveClass(ACTIVE);
      await page.clock.runFor(500);
      await expect(secondEditor).toHaveText("");
      await page.clock.resume();
      await submit.click();
      await expect.poll(() => gate.calls.length).toBe(1);
      expect(gate.calls[0]?.input.answers).toEqual([CHOICE, "Tomorrow"]);
      gate.release();
      const confirmed = page.getByTestId("directed-message").filter({ hasText: CHOICE });
      await expect(confirmed).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(confirmed).toContainText("Tomorrow");
      await expect(confirmed).not.toContainText("Abandoned free text");
      await expect(submit).toHaveCount(0);
    } finally {
      await page.clock.resume();
      await gate.dispose();
    }
  });

  for (const fromFreeText of [false, true]) {
    test(`a fast submit and clear returns the highlight to the choice${fromFreeText ? " after free text gave way to it" : ""}`, async ({
      page,
    }) => {
      const task = await seedQuestion();
      await page.clock.install({ time: new Date() });
      await fixture.openTask(page, task.id);
      await expect(page.getByRole("button", { name: "Answer", exact: true })).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      if (fromFreeText) {
        await answerEditor(page).click();
        await page.keyboard.insertText("an earlier answer");
        await expect(highlightedFreeText(page)).toHaveCount(1);
      }
      await choiceButton(page).click();
      await expect(choiceButton(page)).toHaveClass(ACTIVE);
      await expect(highlightedFreeText(page)).toHaveCount(0);
      await expect(answerEditor(page)).toHaveText("");
      await expect(page.getByRole("button", { name: "Answer", exact: true })).toBeEnabled();

      const restore = await blockCommandStorageWrites(page);
      try {
        await answerEditor(page).click();
        await pauseBeforeTyping(page);
        await page.keyboard.insertText(ANSWER);
        await expect(answerEditor(page)).toHaveText(ANSWER);
        await page.keyboard.press("ControlOrMeta+Enter");
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.press("Backspace");
        await expect(answerEditor(page)).toHaveText("");
        await page.clock.runFor(500);
        await page.clock.resume();

        await expect(page.locator("[data-sonner-toast]")).toBeVisible({ timeout: UI_TIMEOUT });
        await expect(answerEditor(page)).toHaveText("");
        await expect(highlightedFreeText(page)).toHaveCount(0);
        await expect(choiceButton(page)).toHaveClass(ACTIVE);
      } finally {
        await restore();
      }
    });
  }

  test("a socket frame neither re-renders the question answer editor nor moves its caret", async ({
    page,
  }) => {
    const task = await seedQuestion();
    await page.clock.install({ time: new Date() });
    await fixture.openTask(page, task.id);
    const editor = answerEditor(page);
    await editor.click();
    const before = await typeAndSettle(page, editor, "hello world");
    await expect(highlightedFreeText(page)).toHaveCount(1);
    await sendTitleFrame(page, task.id);
    expect(await editorRenders(editor)).toBe(before);

    await page.keyboard.type("X");
    await expect(editor).toHaveText("hello Xworld");
  });

  test("a socket frame neither re-renders the anchored plan comment editor nor moves its caret", async ({
    page,
  }) => {
    const { task } = await fixture.createTask({ plan: true });
    await page.clock.install({ time: new Date() });
    await fixture.openTask(page, task.id);
    const editor = await openPlanRegionComment(page, "Keep the exact owner.");
    await expect(editor).toBeFocused({ timeout: UI_TIMEOUT });
    const before = await typeAndSettle(page, editor, "hello world");
    // A changed directory record exercises ambient link context independently
    // of the editor's value and routing props.
    const description = `Editor context ${commandSuffix()}`;
    const directoryRefreshed = page.waitForResponse(async (response) => {
      const procedures = decodeURIComponent(new URL(response.url()).pathname).split(",");
      return (
        procedures.some((procedure) => procedure.endsWith("project.list")) &&
        JSON.stringify(await response.json()).includes(description)
      );
    });
    await fixture.client.project.update.mutate({ id: fixture.projectId, description });
    await directoryRefreshed;
    await sendTitleFrame(page, task.id);
    expect(await editorRenders(editor)).toBe(before);

    await page.keyboard.type("X");
    await expect(editor).toHaveText("hello Xworld");
  });
});
