/**
 * Verification spec: the mobile layout rules that a phone screenshot
 * caught and nothing else guards.
 *
 * 1. A settings/setup row whose control is a box STACKS below `sm`, so a
 *    wide field never squeezes its label column to one word per line. A picker
 *    value (Workflow, Runtime, Base branch) is not a box: it stays on one line
 *    beside its label, exactly like a switch.
 * 2. A section header's actions WRAP instead of pushing themselves off the
 *    panel ("Add memory" was clipped by 32px at 390px).
 * 3. Markdown does not pan the page sideways: long unbreakable identifiers wrap
 *    instead of stretching the transcript's line box past the viewport.
 * 4. No focusable typeable computes under 16px, which is what makes iOS Safari
 *    zoom in on focus — and never zoom back out.
 * 5. The setup page's actions (Archive, Go) stay inside the 326px
 *    column, so the page does not pan sideways. The Validate row's 4-segment
 *    control stacks instead of squeezing its description to one word per line.
 * 6. The chat's right gutter holds the widest elapsed-time chip (`+18m`) and
 *    the copy button whole, and a long pending message keeps its Cancel /
 *    Interrupt actions inside the column now that the left gutter is 24px.
 *
 * The desktop test at the end is the counterweight: none of the above may leak
 * above the breakpoint.
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { loginViaApi } from "./helpers/login";
import { createTrpcClient } from "./helpers/trpc-client";
import { gotoResolved } from "./helpers/nav";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { stableCentre } from "./helpers/touch";
import { commandRows } from "./helpers/command-outbox";
import { rewriteQueries } from "./helpers/trpc-request-capture";
import type { MemorySettings } from "@/server/db/json-types";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

const MOBILE = { width: 390, height: 844 };

declare global {
  interface Window {
    /** Every layout viewport width seen since sampling started. */
    __layoutWidths: Set<number>;
  }
}

/** A 60-char run with nothing to break on — the shape (an identifier, a path, a
 *  branch name) that stretched a transcript line box to 754px in a 390px
 *  viewport before `overflow-wrap: anywhere`. */
const LONG_TOKEN = "MemoryChangelogSectionVisibilityFieldBoolsToVisibilityNameXY";
/** 64 characters: wider than a phone's agents pane at mono 13. */
const LONG_ROLE_NAME = "coordinator-with-a-deliberately-long-identifier-for-phone-widths";
/** A child workflow with more agents than the agents pane's height cap holds. */
const MANY_ROLES_WORKFLOW = "Many-Roles";
const MANY_ROLE_NAMES = [
  "worker-01",
  "worker-02",
  "worker-03",
  "worker-04",
  "worker-05",
  "worker-06",
];

/** Every visible typeable that a tap can actually focus. Base UI renders
 *  `aria-hidden`, `tabindex="-1"` proxy inputs behind switches and selects;
 *  those never take focus, so they never trigger the zoom. */
async function smallFontTypeables(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const sel = ["input", "textarea", "select", '[contenteditable="true"]']
      .map((t) => `${t}:not([aria-hidden="true"]):not([tabindex="-1"])`)
      .join(", ");
    return [...document.querySelectorAll(sel)]
      .filter((e) => {
        const b = e.getBoundingClientRect();
        return b.width > 0 && b.height > 0;
      })
      .filter((e) => parseFloat(getComputedStyle(e).fontSize) < 16)
      .map((e) => `${e.tagName}.${typeof e.className === "string" ? e.className : ""}`);
  });
}

/** Once every `.sect` label in `titles` shows: whether its text is clipped, and
 *  whether the pane holding it overflows — the condition that can squeeze it. */
async function sectionLabels(panel: Locator, titles: readonly string[]) {
  const labels = titles.map((title) => panel.locator(`.sect[title="${title}"]`));
  for (const label of labels) await expect(label).toBeVisible();
  return Promise.all(
    labels.map((label, i) =>
      label.evaluate((el, title) => {
        const pane = el.parentElement;
        if (!pane) throw new Error(`No pane holds ${title}`);
        return {
          title,
          clipped: el.scrollHeight > el.clientHeight,
          paneOverflows: pane.scrollHeight > pane.clientHeight,
        };
      }, titles[i]),
    ),
  );
}

async function expectWheelScrolls(page: Page, pane: Locator) {
  const box = await pane.boundingBox();
  if (!box) throw new Error("Pane has no box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 200);
  await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
}

interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Opens the plan-actions task with its auto-opened plan collapsed, then reads
 *  the status row's geometry once every control has rendered. */
async function planStatusRow(page: Page, taskId: string) {
  await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
  await expect(page.getByText("Plan pending approval")).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "Collapse" }).click();
  const line = page.getByTestId("agent-status-line");
  await expect(line.getByRole("button", { name: "Agent actions" })).toBeVisible({
    timeout: 20_000,
  });
  const actions = page.getByTestId("task-attention-actions");
  await expect(actions.getByRole("button", { name: "✓ Validated" })).toBeVisible();
  await expect(page.getByTestId("plan-review-open-primary")).toBeVisible();
  await expect(page.getByTestId("plan-review-open-chevron")).toBeVisible();
  return readPlanStatusRow(page);
}

function readPlanStatusRow(page: Page) {
  return page.evaluate(() => {
    const rect = (el: Element | null | undefined): Rect => {
      if (!el) throw new Error("Status row element missing");
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    };
    const line = document.querySelector('[data-testid="agent-status-line"]');
    const actions = document.querySelector('[data-testid="task-attention-actions"]');
    const chip = [...(actions?.querySelectorAll("button") ?? [])].find(
      (b) => b.textContent.trim() === "✓ Validated",
    );
    const primary = document.querySelector('[data-testid="plan-review-open-primary"]');
    const col = line?.closest("div.max-w-4xl");
    if (!col) throw new Error("Transcript column not found");
    const colRect = col.getBoundingClientRect();
    const style = getComputedStyle(col);
    return {
      block: rect(line),
      firstRow: rect(line?.firstElementChild),
      chip: rect(chip),
      // `ButtonGroup` joins the segments on a shared 1px border (`-ml-px`), so
      // overlap checks treat the split as one control.
      split: rect(primary?.closest('[role="group"]')),
      primary: rect(primary),
      chevron: rect(document.querySelector('[data-testid="plan-review-open-chevron"]')),
      contentLeft: colRect.left + parseFloat(style.paddingLeft),
      contentRight: colRect.right - parseFloat(style.paddingRight),
    };
  });
}

type PlanStatusRow = Awaited<ReturnType<typeof readPlanStatusRow>>;

const intersects = (a: Rect, b: Rect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** Nothing overlaps, every control sits in the column, and the group hugs its right edge. */
function expectPlanStatusRowFits(row: PlanStatusRow) {
  expect(intersects(row.firstRow, row.chip), "first row × chip").toBe(false);
  expect(intersects(row.firstRow, row.split), "first row × split").toBe(false);
  expect(intersects(row.chip, row.split), "chip × split").toBe(false);
  for (const [name, r] of Object.entries({
    chip: row.chip,
    primary: row.primary,
    chevron: row.chevron,
  })) {
    expect(r.left, name).toBeGreaterThanOrEqual(row.contentLeft - 0.5);
    expect(r.right, name).toBeLessThanOrEqual(row.contentRight + 0.5);
  }
  const rightmost = Math.max(row.chip.right, row.chevron.right);
  expect(Math.abs(rightmost - row.contentRight)).toBeLessThanOrEqual(1);
}

test.describe("mobile layout", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  /** `created` — opens on the task setup view, which owns the Base branch row. */
  let setupTaskId = "";
  /** A goal in setup: its Subtasks row opens the child-workflow panel. */
  let goalSetupTaskId = "";
  /** A child workflow whose coordinator is named {@link LONG_ROLE_NAME}. */
  let longRolesWorkflowId = "";
  /** `running` with a long identifier in its content — opens on the chat. */
  let chatTaskId = "";
  /** `running` with a seeded transcript and a pending tail — opens on the chat. */
  let gutterTaskId = "";
  /** A plan pending approval with a completed validation pass — the status row
   *  carries the agent menu, the Validated chip and the Review plan split. */
  let planActionsTaskId = "";
  let planSendTaskId = "";
  let planSafariSendTaskId = "";

  test.beforeAll(async ({ request, browser }, testInfo) => {
    test.setTimeout(120_000);
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-mobile-${unique}@example.com`,
      password: "password12345",
      handle: `pwmobile${unique.slice(0, 8)}`,
      organizationHandle: `mobile-org-${unique}`,
    });
    const origin = projectBaseURL();
    const context = await browser.newContext({ baseURL: origin });
    try {
      const page = await context.newPage();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      const cookies = await page.context().cookies();
      const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      const client = createTrpcClient(origin, cookieHeader);

      const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;

      const project = await client.e2e.seedRepositoryProject.mutate({
        accountId: seed.organizationId,
        slug: `mobile-${unique}`,
        repo: {
          repoUrl: "https://github.com/torvalds/linux",
          defaultBranch: "master",
          gitProvider: "github",
          forgeRepoId: "1",
          gitToken: "test-placeholder-token",
        },
      });
      projectId = project.id;

      const role = await client.role.create.mutate({
        projectId,
        name: "Coordinator",
        description: "Task coordinator",
        systemPrompt: "Coordinate the task",
        agent: { type: "claude", model: "claude" },
      });
      if (!role) throw new Error("Failed to create role");

      // A validator in the workflow renders the setup view's Validate row.
      const validator = await client.role.create.mutate({
        projectId,
        name: "Validator",
        description: "Reviews plans",
        systemPrompt: "Validate the plan.",
        agent: { type: "claude", model: "claude" },
        isValidator: true,
      });
      if (!validator) throw new Error("Failed to create validator role");

      const workflow = await client.workflow.create.mutate({
        projectId,
        name: "Default",
        coordinatorRoleId: role.id,
        roleIds: [validator.id],
      });
      if (!workflow) throw new Error("Failed to create workflow");

      // Enough workflows that the setup view's workflow list is taller than a
      // phone, so the popup has to scroll inside the viewport.
      for (let i = 1; i <= 24; i += 1) {
        await client.workflow.create.mutate({
          projectId,
          name: `Extra-${String(i).padStart(2, "0")}`,
          coordinatorRoleId: role.id,
          roleIds: [],
        });
      }

      const setupTask = await client.task.create.mutate({
        projectId,
        workflowId: workflow.id,
        slug: `mobile-setup-${unique.slice(0, 12)}`,
        title: "Mobile setup row",
        content: "Body",
        requirePlanApproval: false,
      });
      setupTaskId = setupTask.id;

      const longRole = await client.role.create.mutate({
        projectId,
        name: LONG_ROLE_NAME,
        description: "Coordinates with a long name",
        systemPrompt: "Coordinate the task",
        agent: { type: "claude", model: "claude" },
      });
      if (!longRole) throw new Error("Failed to create long-named role");
      const longRolesWorkflow = await client.workflow.create.mutate({
        projectId,
        name: "Long-Roles",
        coordinatorRoleId: longRole.id,
        roleIds: [validator.id],
      });
      if (!longRolesWorkflow) throw new Error("Failed to create Long-Roles workflow");
      longRolesWorkflowId = longRolesWorkflow.id;

      const manyRoleIds: string[] = [];
      for (const name of MANY_ROLE_NAMES) {
        const worker = await client.role.create.mutate({
          projectId,
          name,
          description: "One of many workers",
          systemPrompt: "Do the work",
          agent: { type: "claude", model: "claude" },
        });
        if (!worker) throw new Error(`Failed to create role ${name}`);
        manyRoleIds.push(worker.id);
      }
      const manyRolesWorkflow = await client.workflow.create.mutate({
        projectId,
        name: MANY_ROLES_WORKFLOW,
        coordinatorRoleId: role.id,
        roleIds: [...manyRoleIds, validator.id],
      });
      if (!manyRolesWorkflow) throw new Error("Failed to create Many-Roles workflow");

      // A goal in setup lists the project's regular workflows under Subtasks.
      const goalWorkflow = await client.e2e.injectGoalWorkflow.mutate({
        projectId,
        name: "Goalflow-Mobile",
      });
      const goalSetupTask = await client.task.create.mutate({
        projectId,
        workflowId: workflow.id,
        slug: `mobile-goal-${unique.slice(0, 12)}`,
        title: "Mobile goal setup",
        content: "Body",
        requirePlanApproval: false,
      });
      await client.task.setTaskKind.mutate({
        projectId,
        taskId: goalSetupTask.id,
        kind: "goal",
        workflowId: goalWorkflow.workflowId,
        expectedCardChangeSeq: goalSetupTask.cardChangeSeq ?? undefined,
      });
      goalSetupTaskId = goalSetupTask.id;

      const chatTask = await client.task.create.mutate({
        projectId,
        workflowId: workflow.id,
        slug: `mobile-chat-${unique.slice(0, 12)}`,
        title: "Mobile transcript",
        // Rendered through Milkdown in the chat's document header.
        content: `Renaming ${LONG_TOKEN} touches ${LONG_TOKEN} everywhere.`,
        requirePlanApproval: false,
      });
      await client.e2e.setTaskStatePreset.mutate({
        projectId,
        taskId: chatTask.id,
        preset: "executing",
      });
      chatTaskId = chatTask.id;

      const gutterTask = await client.task.create.mutate({
        projectId,
        workflowId: workflow.id,
        slug: `mobile-gutter-${unique.slice(0, 12)}`,
        title: "Mobile gutter",
        content: "Body",
        requirePlanApproval: false,
      });
      await client.e2e.setTaskStatePreset.mutate({
        projectId,
        taskId: gutterTask.id,
        preset: "executing",
      });
      // Team mode leaves the chat unfiltered; the default filters to the
      // coordinator, which hides the avatar column.
      await client.user.updateUiPrefs.mutate({ taskChatMode: "team" });
      // An attributed sender puts role avatars in the transcript's left column.
      const gutterAgent = await client.e2e.injectAgent.mutate({
        projectId,
        taskId: gutterTask.id,
        roleId: role.id,
        wireName: "coordinator",
      });
      // A completed pass from a named validator with a severity chip: actor,
      // phrase, pass hint and chip together outgrow a phone column.
      const validatorAgent = await client.e2e.injectAgent.mutate({
        projectId,
        taskId: gutterTask.id,
        roleId: validator.id,
        wireName: "validator_2",
      });
      await client.e2e.injectCompletedValidation.mutate({
        projectId,
        taskId: gutterTask.id,
        agentId: validatorAgent.agentId,
        kind: "result",
        result: "No correctness, security, or contract defects found.",
        findings: [
          { severity: "BLOCKER", title: "Missing migration" },
          { severity: "MINOR", title: "Comment wording" },
        ],
      });
      // 23s and 18m steps, cycled per event: row gaps come out as two-digit
      // seconds and two-digit minutes, and `+NNm` is the widest label there is.
      await client.e2e.seedLargeTranscript.mutate({
        projectId,
        taskId: gutterTask.id,
        agentId: gutterAgent.agentId,
        count: 8,
        stepSeconds: [23, 1080],
        pendingText: Array.from({ length: 12 }, () => "a long queued message").join(" "),
      });
      gutterTaskId = gutterTask.id;

      const planWorkflowId = workflow.id;
      async function seedPendingPlan(slug: string, title: string) {
        const task = await client.task.create.mutate({
          projectId,
          workflowId: planWorkflowId,
          slug: `${slug}-${unique.slice(0, 12)}`,
          title,
          content: "Body",
          requirePlanApproval: true,
          deliverable: "answer",
        });
        await client.e2e.setTaskStatePreset.mutate({
          projectId,
          taskId: task.id,
          preset: "plan_authoring",
        });
        // Installs an idle coordinator alongside the pending Plan.
        const pendingPlan = await client.e2e.injectPendingPlan.mutate({
          projectId,
          taskId: task.id,
          content: "# Plan\n\nShip it.",
        });
        await client.e2e.injectCompletedValidation.mutate({
          projectId,
          taskId: task.id,
          planId: pendingPlan.planId,
          kind: "plan",
          status: "completed",
          attempt: 1,
          result: "Plan holds up.",
        });
        return task.id;
      }
      planActionsTaskId = await seedPendingPlan("mobile-plan", "Mobile plan actions");
      planSendTaskId = await seedPendingPlan("mobile-send", "Mobile send focus");
      planSafariSendTaskId = await seedPendingPlan("mobile-safari-send", "Mobile Safari send");
    } finally {
      await context.close();
    }
  });

  test.describe("coarse touch at 390px", () => {
    test.use({ hasTouch: true, isMobile: true, viewport: MOBILE });

    async function afterFrames(page: Page) {
      await page.evaluate(async () => {
        for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
      });
    }

    async function expectUnmoved(
      trigger: Locator,
      initial: { x: number; y: number; width: number; height: number },
    ) {
      const now = await trigger.boundingBox();
      if (!now) throw new Error("Missing real trigger bounds");
      for (const key of ["x", "y", "width", "height"] as const) {
        expect(Math.abs(now[key] - initial[key]), key).toBeLessThanOrEqual(1);
      }
    }

    /** In Chromium mobile emulation a stray overflow widens the layout
     *  viewport, and window resize notifications can miss it; sampling
     *  `innerWidth` every frame records every width the page took. */
    async function recordLayoutWidths(page: Page) {
      await page.evaluate(() => {
        const widths = new Set<number>();
        const sample = () => {
          widths.add(window.innerWidth);
          requestAnimationFrame(sample);
        };
        sample();
        window.__layoutWidths = widths;
      });
      return () => page.evaluate(() => [...window.__layoutWidths].sort((a, b) => a - b));
    }

    /** The centre of a target that has settled for a few rendered frames. */
    async function frameCentre(page: Page, locator: Locator) {
      await afterFrames(page);
      const box = await locator.boundingBox();
      if (!box) throw new Error("Missing gesture target bounds");
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }

    /** Safari, by default, never focuses a pressed plain button; an
     *  uncancelled press clears focus instead. Runs after every page handler,
     *  as a default action. */
    async function emulateSafariButtonFocus(page: Page) {
      await page.evaluate(() => {
        window.addEventListener("mousedown", (event) => {
          if (event.defaultPrevented) return;
          if (!(event.target instanceof Element) || !event.target.closest("button")) return;
          event.preventDefault();
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        });
      });
    }

    const procedures = (url: string) =>
      decodeURIComponent(new URL(url).pathname.split("/api/trpc/")[1] ?? "").split(",");

    test("task chat: idle attachment opens and closes on single stationary touches", async ({
      page,
    }) => {
      test.setTimeout(90_000);
      await loginViaApi(page, seed);
      await gotoResolved(page, `${projectBaseURL()}/api/go/task/${planActionsTaskId}`);
      await expect(page.getByText("Plan pending approval")).toBeVisible();
      await suppressToastPointerEvents(page);
      // Collapse is an ordinary click-based tooltip button: its intentional
      // two-tap gesture also guards the unaffected non-popup policy.
      const collapse = page.getByRole("button", { name: "Collapse", exact: true });
      await collapse.tap();
      await expect(
        page.locator('[data-slot="tooltip-content"][data-open]').filter({ hasText: /^Collapse$/ }),
      ).toBeVisible();
      await expect(collapse).toBeVisible();
      await collapse.tap();
      await expect(collapse).toBeHidden();
      expect(
        await page.evaluate(() => matchMedia("(hover: none) and (pointer: coarse)").matches),
      ).toBe(true);
      const composer = page.getByTestId("chat-composer");
      const toolbar = composer.getByTestId("composer-auxiliary-controls");
      const editor = composer.locator(".ProseMirror[contenteditable=true]");
      const trigger = composer.getByRole("button", { name: "Add attachment", exact: true });
      const attention = page.getByTestId("task-attention-actions");
      const menu = page.locator('[data-slot="dropdown-menu-content"][data-open]');
      await expect(editor).toHaveAttribute("data-empty");
      await expect(composer).not.toHaveAttribute("data-editing");
      await expect(attention).toBeVisible();
      await expect(trigger).toBeEnabled();
      await expect
        .poll(() => composer.evaluate((el) => el.contains(document.activeElement)))
        .toBe(false);
      const point = await stableCentre(trigger, "idle attachment");
      const widths = await recordLayoutWidths(page);
      const initial = await trigger.boundingBox();
      const row = await composer.boundingBox();
      if (!initial || !row) throw new Error("Missing idle composer geometry");
      expect(initial.y).toBeGreaterThanOrEqual(row.y);
      expect(initial.y + initial.height).toBeLessThanOrEqual(row.y + row.height);

      const tap = () => page.touchscreen.tap(point.x, point.y);
      const open = async () => {
        await tap();
        await expect(trigger).toHaveAttribute("aria-expanded", "true");
        await expect(menu).toHaveAttribute("data-twin", "attached");
        await expect(menu.getByRole("menuitem", { name: "File", exact: true })).toBeVisible();
        await expect(
          menu.getByRole("menuitem", { name: "New wireframe", exact: true }),
        ).toBeVisible();
        await afterFrames(page);
        await expectUnmoved(trigger, initial);
        await expect(composer).not.toHaveAttribute("data-editing");
        await expect(attention).toBeVisible();
      };
      const closed = async () => {
        await expect(trigger).toHaveAttribute("aria-expanded", "false");
        await expect(menu).toHaveCount(0);
        await afterFrames(page);
        await expectUnmoved(trigger, initial);
        await expect(composer).not.toHaveAttribute("data-editing");
        await expect(attention).toBeVisible();
      };
      // These are exact physical taps, not retries at the trigger's new position.
      await open();
      await tap();
      await closed();
      await open();
      const chooser = page.waitForEvent("filechooser");
      await menu.getByRole("menuitem", { name: "File", exact: true }).tap();
      await (await chooser).setFiles([]);
      await closed();
      await open();
      // Outside touch, not an Escape or another invocation of the attachment.
      const outside = await stableCentre(
        page.getByTestId("task-chat-header").getByRole("textbox", { name: "Task title" }),
        "outside attachment menu",
      );
      await page.touchscreen.tap(outside.x, outside.y);
      await closed();

      // Only actual editor focus enters editing, and menu focus handoff keeps it.
      await editor.tap();
      await page.keyboard.insertText("touch draft");
      await expect(editor).toContainText("touch draft");
      await expect(composer).toHaveAttribute("data-editing", "true");
      await expect(attention).toBeHidden();
      const send = composer.getByTestId("task-chat-send");
      await expect(send).toBeVisible();
      const toolbarBox = await toolbar.boundingBox(),
        composerBox = await composer.boundingBox();
      const editorBox = await editor.boundingBox(),
        sendBox = await send.boundingBox();
      if (!toolbarBox || !composerBox || !editorBox || !sendBox)
        throw new Error("Missing editing geometry");
      expect(toolbarBox.y + toolbarBox.height).toBeLessThan(composerBox.y);
      const sendMid = sendBox.y + sendBox.height / 2;
      expect(sendMid).toBeGreaterThanOrEqual(editorBox.y);
      expect(sendMid).toBeLessThanOrEqual(editorBox.y + editorBox.height);
      const editingPoint = await stableCentre(trigger, "editing attachment");
      const editingRect = await trigger.boundingBox();
      if (!editingRect) throw new Error("Missing editing attachment geometry");
      const measureViewport = () =>
        trigger.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const vv = window.visualViewport;
          return {
            trigger: { x: r.x, y: r.y, width: r.width, height: r.height },
            layout: [window.innerWidth, window.innerHeight],
            scroll: [window.scrollX, window.scrollY],
            visual: vv ? [vv.offsetLeft, vv.offsetTop, vv.width, vv.height, vv.scale] : null,
            active: document.activeElement?.getAttribute("role") ?? document.activeElement?.tagName,
          };
        });
      const beforeEditingMenu = await measureViewport();
      await page.touchscreen.tap(editingPoint.x, editingPoint.y);
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await expect(menu).toHaveAttribute("data-twin", "attached");
      await expect(menu.getByRole("menuitem", { name: "File", exact: true })).toBeVisible();
      await afterFrames(page);
      await expect(composer).toHaveAttribute("data-editing", "true");
      const afterEditingMenu = await measureViewport();
      for (const key of ["x", "y", "width", "height"] as const) {
        expect(
          Math.abs(afterEditingMenu.trigger[key] - beforeEditingMenu.trigger[key]),
          JSON.stringify({ key, before: beforeEditingMenu, after: afterEditingMenu }),
        ).toBeLessThanOrEqual(1);
      }
      await expectUnmoved(trigger, editingRect);
      await page.touchscreen.tap(editingPoint.x, editingPoint.y);
      await expect(menu).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await expect(composer).toHaveAttribute("data-editing", "true");
      await afterFrames(page);
      await expectUnmoved(trigger, editingRect);

      // A backdrop press ends even a genuinely active editing session.
      // The draft is not discarded, and focus can subsequently return.
      await page.touchscreen.tap(editingPoint.x, editingPoint.y);
      await expect(menu).toBeVisible();
      await expect(composer).toHaveAttribute("data-editing", "true");
      await page.touchscreen.tap(outside.x, outside.y);
      await expect(menu).toHaveCount(0);
      await expect(composer).not.toHaveAttribute("data-editing");
      await expect(attention).toBeVisible();
      await expect(editor).toContainText("touch draft");
      await editor.tap();
      await expect(editor).toBeFocused();
      await expect(composer).toHaveAttribute("data-editing", "true");
      await composer.getByTestId("task-chat-clear").tap();
      await expect(editor).toHaveText("");
      await expect(editor).toBeFocused();
      await expect(composer).toHaveAttribute("data-editing", "true");
      const title = page
        .getByTestId("task-chat-header")
        .getByRole("textbox", { name: "Task title" });
      await title.tap();
      await expect(title).toBeFocused();
      await expect(composer).not.toHaveAttribute("data-editing");
      await expect(attention).toBeVisible();
      expect(await widths(), "a popup widened the page").toEqual([MOBILE.width]);
      await expectUnmoved(trigger, initial);
    });

    const sendCases = [
      {
        name: "task chat: a native Send returns an empty unfocused composer to its resting row",
        taskId: () => planSendTaskId,
        message: "Native mobile send focus regression",
        safari: false,
        press: "tap",
      },
      {
        name: "task chat: a Send tap that clears focus (Safari) sends once",
        taskId: () => planSafariSendTaskId,
        message: "Safari mobile send tap regression",
        safari: true,
        press: "tap",
      },
      {
        name: "task chat: a Send press held across frames (Safari) sends once",
        taskId: () => planSafariSendTaskId,
        message: "Safari held send press regression",
        safari: true,
        press: "held",
      },
    ] as const;

    for (const sendCase of sendCases) {
      test(sendCase.name, async ({ page }) => {
        test.setTimeout(90_000);
        await loginViaApi(page, seed);
        await gotoResolved(page, `${projectBaseURL()}/api/go/task/${sendCase.taskId()}`);
        await expect(page.getByText("Plan pending approval")).toBeVisible();
        await suppressToastPointerEvents(page);
        const collapse = page.getByRole("button", { name: "Collapse", exact: true });
        await collapse.tap();
        await expect(
          page
            .locator('[data-slot="tooltip-content"][data-open]')
            .filter({ hasText: /^Collapse$/ }),
        ).toBeVisible();
        await collapse.tap();
        await expect(collapse).toBeHidden();
        expect(
          await page.evaluate(() => matchMedia("(hover: none) and (pointer: coarse)").matches),
        ).toBe(true);

        const composer = page.getByTestId("chat-composer");
        const toolbar = composer.getByTestId("composer-auxiliary-controls");
        const editor = composer.locator(".ProseMirror[contenteditable=true]");
        const trigger = composer.getByRole("button", { name: "Add attachment", exact: true });
        const send = composer.getByTestId("task-chat-send");
        const attention = page.getByTestId("task-attention-actions");
        await expect(editor).toHaveAttribute("data-empty");
        await expect(composer).not.toHaveAttribute("data-editing");
        await expect(attention).toBeVisible();
        if (sendCase.safari) await frameCentre(page, trigger);
        else await stableCentre(trigger, "empty composer attachment");
        const resting = await trigger.boundingBox();
        if (!resting) throw new Error("Missing resting composer geometry");

        const message = sendCase.message;
        await editor.tap();
        await page.keyboard.insertText(message);
        await expect(editor).toBeFocused();
        await expect(editor).toHaveText(message);
        await expect(composer).toHaveAttribute("data-editing", "true");
        await expect(attention).toBeHidden();
        await expect(send).toBeEnabled();
        const editingToolbar = await toolbar.boundingBox();
        const editingRow = await composer.boundingBox();
        if (!editingToolbar || !editingRow) throw new Error("Missing editing toolbar geometry");
        expect(editingToolbar.y + editingToolbar.height).toBeLessThan(editingRow.y);
        if (sendCase.safari) await emulateSafariButtonFocus(page);

        // Send goes through the real browser command/outbox; prove server
        // admission and a settled transcript row, not just an optimistic clear.
        const receipt = page.waitForResponse(
          (r) =>
            r.request().method() === "POST" &&
            procedures(r.url()).includes("task.sendCoordinatorInput"),
        );
        if (sendCase.press === "held") {
          // A mouse press held across rendered frames: Send must stay under it.
          const point = await frameCentre(page, send);
          await page.mouse.move(point.x, point.y);
          await page.mouse.down();
          await afterFrames(page);
          const held = await send.boundingBox();
          if (!held) throw new Error("Send vanished while pressed");
          expect(
            Math.abs(held.x + held.width / 2 - point.x),
            "Send moved under the press",
          ).toBeLessThanOrEqual(1);
          expect(
            Math.abs(held.y + held.height / 2 - point.y),
            "Send moved under the press",
          ).toBeLessThanOrEqual(1);
          await page.mouse.up();
        } else {
          const point = sendCase.safari
            ? await frameCentre(page, send)
            : await stableCentre(send, "native Send");
          await page.touchscreen.tap(point.x, point.y);
        }
        const response = await receipt;
        expect(response.ok()).toBe(true);
        const index = procedures(response.url()).indexOf("task.sendCoordinatorInput");
        const results = (await response.json()) as {
          result?: {
            data?: { json?: { ok: boolean; commandOutcome?: { kind: string; eventId?: string } } };
          };
        }[];
        const result = results[index]?.result?.data?.json;
        expect(result).toMatchObject({
          ok: true,
          commandOutcome: { kind: "sendCoordinatorInput", state: "accepted" },
        });
        const eventId = result?.commandOutcome?.eventId;
        if (!eventId) throw new Error("Send receipt has no durable chat event");
        await expect.poll(() => commandRows(page)).toEqual([]);
        const sent = page.locator("[data-chat-event-id]").filter({ hasText: message });
        await expect(sent).toHaveCount(1);
        await expect(sent).toHaveAttribute("data-chat-event-id", eventId);
        await expect(sent).toBeVisible();
        await expect(sent.getByTestId("chat-delivery-failure-line")).toHaveCount(0);

        // Do not tap anywhere else or move focus after the Send tap: the Send
        // press alone must end the editing session.
        await expect(editor).toHaveAttribute("data-empty");
        await expect(editor).toHaveText("");
        await expect(send).toHaveCount(0);
        await expect
          .poll(() => composer.evaluate((el) => el.contains(document.activeElement)))
          .toBe(false);
        await expect(composer).not.toHaveAttribute("data-editing");
        await expect(attention).toBeVisible();
        await afterFrames(page);
        const row = await composer.boundingBox();
        const aux = await toolbar.boundingBox();
        if (!row || !aux) throw new Error("Missing resting toolbar geometry after Send");
        expect(aux.y).toBeGreaterThanOrEqual(row.y);
        expect(aux.y + aux.height).toBeLessThanOrEqual(row.y + row.height);
        await expectUnmoved(trigger, resting);
      });
    }

    test("task chat: a Send press released off Send (Safari) sends nothing and keeps editing", async ({
      page,
    }) => {
      test.setTimeout(90_000);
      await loginViaApi(page, seed);
      await gotoResolved(page, `${projectBaseURL()}/api/go/task/${planSafariSendTaskId}`);
      await expect(page.getByText("Plan pending approval")).toBeVisible();
      await suppressToastPointerEvents(page);
      const collapse = page.getByRole("button", { name: "Collapse", exact: true });
      await collapse.tap();
      await expect(
        page.locator('[data-slot="tooltip-content"][data-open]').filter({ hasText: /^Collapse$/ }),
      ).toBeVisible();
      await collapse.tap();
      await expect(collapse).toBeHidden();

      const composer = page.getByTestId("chat-composer");
      const editor = composer.locator(".ProseMirror[contenteditable=true]");
      const send = composer.getByTestId("task-chat-send");
      const draft = "Safari aborted send press keeps this draft";
      await editor.tap();
      await page.keyboard.insertText(draft);
      await expect(editor).toHaveText(draft);
      await expect(composer).toHaveAttribute("data-editing", "true");
      await expect(send).toBeEnabled();
      await emulateSafariButtonFocus(page);
      let sends = 0;
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          procedures(request.url()).includes("task.sendCoordinatorInput")
        )
          sends += 1;
      });
      const away = await frameCentre(
        page,
        page.locator(".chat-transcript-scroll").filter({ visible: true }).first(),
      );
      const point = await frameCentre(page, send);

      // Press Send, then release over the transcript: no click, so no send.
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      await afterFrames(page);
      await page.mouse.move(away.x, away.y);
      await page.mouse.up();
      await afterFrames(page);
      expect(sends).toBe(0);
      await expect(editor).toHaveText(draft);
      await expect(editor).toBeFocused();
      await expect(composer).toHaveAttribute("data-editing", "true");
    });

    test("task setup: label tooltip owns first touch and the second opens the real menu", async ({
      page,
    }) => {
      test.setTimeout(90_000);
      await loginViaApi(page, seed);
      const origin = projectBaseURL();
      const cookieHeader = (await page.context().cookies())
        .map((c) => `${c.name}=${c.value}`)
        .join("; ");
      const client = createTrpcClient(origin, cookieHeader);
      const label = await client.taskLabel.create.mutate({
        projectId,
        name: "Touch label",
        description: "Touch verification",
      });
      await gotoResolved(page, `${origin}/api/go/task/${setupTaskId}`);
      await suppressToastPointerEvents(page);
      const trigger = page.getByTestId("task-label-select");
      const menu = page.locator('[data-testid="task-label-select-menu"][data-open]');
      const tooltip = page.locator('[data-slot="tooltip-content"]').filter({ hasText: /^Label$/ });
      const liveTooltip = tooltip.and(page.locator("[data-open]"));
      await expect(trigger).toHaveAccessibleName("Add label");
      await expect(trigger).toBeEnabled();
      expect(
        await page.evaluate(() => matchMedia("(hover: none) and (pointer: coarse)").matches),
      ).toBe(true);
      const point = await stableCentre(trigger, "bare label");
      const initial = await trigger.boundingBox();
      if (!initial) throw new Error("Missing bare label");
      const tap = () => page.touchscreen.tap(point.x, point.y);
      let labelWrites = 0;
      const count = (r: { method: () => string; url: () => string }) => {
        if (r.method() !== "POST") return;
        const path = decodeURIComponent(new URL(r.url()).pathname);
        const procedures = path.split("/api/trpc/")[1]?.split(",") ?? [];
        labelWrites += procedures.filter((name) => name === "task.setLabel").length;
      };
      page.on("request", count);
      // Record any open commit, including one that closes again before the
      // regular locator checks have observed it. OldValue catches batched
      // true->false transitions.
      const monitor = await trigger.evaluateHandle((el) => {
        let opened = false;
        const observe = new MutationObserver((records) => {
          for (const record of records) {
            if (
              record.target === el &&
              record.attributeName === "aria-expanded" &&
              (record.oldValue === "true" || el.getAttribute("aria-expanded") === "true")
            )
              opened = true;
            if (record.type === "childList") {
              for (const n of record.addedNodes) {
                if (
                  n instanceof Element &&
                  (n.matches('[data-testid="task-label-select-menu"][data-open]') ||
                    n.querySelector('[data-testid="task-label-select-menu"][data-open]'))
                )
                  opened = true;
              }
            }
            if (
              record.target instanceof Element &&
              record.target.matches('[data-testid="task-label-select-menu"]') &&
              record.attributeName === "data-open" &&
              (record.oldValue !== null || record.target.hasAttribute("data-open"))
            )
              opened = true;
          }
        });
        observe.observe(document.body, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeOldValue: true,
          attributeFilter: ["aria-expanded", "data-open"],
        });
        return {
          opened: () => opened,
          stop: () => {
            observe.disconnect();
          },
        };
      });
      try {
        await tap();
        await expect(liveTooltip).toBeVisible();
        await afterFrames(page);
        await expect(trigger).toHaveAttribute("aria-expanded", "false");
        await expect(menu).toHaveCount(0);
        expect(await monitor.evaluate((m) => m.opened())).toBe(false);
        const tip = await liveTooltip.boundingBox();
        if (!tip) throw new Error("Missing Label tooltip box");
        expect(tip.y).toBeGreaterThanOrEqual(initial.y + initial.height - 1);
        expect(labelWrites).toBe(0);
        expect(
          (await client.task.entity.query({ projectId, id: setupTaskId }))?.labelId,
        ).toBeNull();
      } finally {
        await monitor.evaluate((m) => {
          m.stop();
        });
        await monitor.dispose();
      }

      const openMenu = async () => {
        await tap();
        await expect(trigger).toHaveAttribute("aria-expanded", "true");
        await expect(menu).toHaveAttribute("data-twin", "attached");
        await expect(menu.getByTestId(`task-label-option-${label.id}`)).toBeVisible();
        await expect(tooltip).toBeHidden();
        await expectUnmoved(trigger, initial);
      };
      await openMenu();
      await tap();
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
      await expect(menu).toHaveCount(0);
      await afterFrames(page);
      await expect(tooltip).toBeHidden();
      await tap();
      await expect(liveTooltip).toBeVisible();
      await expect(menu).toHaveCount(0);
      await page.getByTestId("task-setup-title").tap();
      await expect(tooltip).toBeHidden();
      await expect(menu).toHaveCount(0);
      await tap();
      await expect(liveTooltip).toBeVisible();
      await openMenu();
      const item = menu.getByTestId(`task-label-option-${label.id}`);
      await item.tap();
      await expect(item).toHaveAttribute("aria-checked", "true");
      await expect(trigger).toHaveAccessibleName("Label: Touch label");
      await expect
        .poll(async () => (await client.task.entity.query({ projectId, id: setupTaskId }))?.labelId)
        .toBe(label.id);
      expect(labelWrites).toBe(1);
      await expect(tooltip).toBeHidden();
      // Radio choices intentionally retain the open menu. Dismiss through the
      // actual outside backdrop, then the worded chip opens without a tooltip.
      const dismiss = async () => {
        const outside = await page.getByTestId("task-setup-title").boundingBox();
        if (!outside) throw new Error("Missing outside touch target");
        await page.touchscreen.tap(outside.x + outside.width / 2, outside.y + outside.height / 2);
        await expect(menu).toHaveCount(0);
        await expect(tooltip).toBeHidden();
      };
      await dismiss();
      await trigger.tap();
      await expect(menu).toBeVisible();
      await expect(tooltip).toBeHidden();
      const none = menu.getByTestId("task-label-option-none");
      await none.tap();
      await expect(none).toHaveAttribute("aria-checked", "true");
      await expect(trigger).toHaveAccessibleName("Add label");
      await expect
        .poll(async () => (await client.task.entity.query({ projectId, id: setupTaskId }))?.labelId)
        .toBeNull();
      expect(labelWrites).toBe(2);
      await dismiss();
      const restored = await stableCentre(trigger, "restored bare label");
      const tapRestored = () => page.touchscreen.tap(restored.x, restored.y);
      await tapRestored();
      await expect(liveTooltip).toBeVisible();
      await expect(menu).toHaveCount(0);
      await tapRestored();
      await expect(menu).toBeVisible();
      await expect(tooltip).toBeHidden();
      await tapRestored();
      await expect(menu).toHaveCount(0);
      await expect(tooltip).toBeHidden();

      // Ordinary coarse controls retain native single-tap semantics.
      const approval = page.getByRole("switch", { name: "Require plan approval", exact: true });
      await expect(approval).toBeEnabled();
      const checked = await approval.isChecked();
      await approval.tap();
      await expect(approval).toBeChecked({ checked: !checked });
      await expect
        .poll(
          async () =>
            (await client.task.taskMetaSlice.query({ projectId, taskId: setupTaskId })).task
              .requirePlanApproval,
        )
        .toBe(!checked);
      await approval.tap();
      await expect(approval).toBeChecked({ checked });
      await expect
        .poll(
          async () =>
            (await client.task.taskMetaSlice.query({ projectId, taskId: setupTaskId })).task
              .requirePlanApproval,
        )
        .toBe(checked);
      await gotoResolved(page, `${origin}/api/go/task/${goalSetupTaskId}`);
      await page.getByTestId("task-setup-child-workflows-trigger").tap();
      const check = page.getByRole("checkbox", { name: "Allow Long-Roles", exact: true });
      await expect(check).toBeEnabled();
      const allowed = await check.isChecked();
      await check.tap();
      await expect(check).toBeChecked({ checked: !allowed });
      await check.tap();
      await expect(check).toBeChecked({ checked: allowed });
    });
  });

  test("task setup: fine-pointer label hover and single activation stay native", async ({
    page,
  }) => {
    await loginViaApi(page, seed);
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${setupTaskId}`);
    const trigger = page.getByTestId("task-label-select");
    const tooltip = page.locator('[data-slot="tooltip-content"]').filter({ hasText: /^Label$/ });
    const menu = page.locator('[data-testid="task-label-select-menu"][data-open]');
    await expect(trigger).toHaveAccessibleName("Add label");
    await trigger.hover();
    await expect(tooltip).toBeVisible();
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.press("Enter");
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test.describe("at 390px", () => {
    test.use({ viewport: MOBILE });

    test("task panel stays closed after repeated Escape in one event turn", async ({ page }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${projectBaseURL()}/api/go/task/${chatTaskId}`);
      const toggle = page.getByRole("button", { name: "Open task panel", exact: true });
      await toggle.click();
      const openDrawer = page.locator('[data-slot="mobile-drawer"][data-state="open"]');
      await expect(openDrawer).toHaveCount(1);
      await page.evaluate(() => {
        for (let i = 0; i < 2; i += 1) {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        }
      });
      await expect(openDrawer).toHaveCount(0);
      await toggle.click();
      await expect(openDrawer).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(openDrawer).toHaveCount(0);
    });

    test("task setup: picker rows stay on one line and the base branch edits in place", async ({
      page,
    }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/task/${setupTaskId}`);

      const field = page.getByTestId("task-setup-base-branch");
      await expect(field).toBeVisible({ timeout: 20_000 });
      const label = page.getByText("Base branch", { exact: true });
      await expect(label).toBeVisible();

      // Field and label are read in one synchronous pass: rows above can still
      // settle while the page loads, and two separate reads could straddle it.
      const rowBoxes = () =>
        field.evaluate((el) => {
          const row = el.closest("[data-setup-row]");
          const labelEl = [...(row?.querySelectorAll("*") ?? [])].find(
            (e) => e.children.length === 0 && e.textContent === "Base branch",
          );
          if (!labelEl) throw new Error("Base branch label not found");
          const f = el.getBoundingClientRect();
          const l = labelEl.getBoundingClientRect();
          return { fieldTop: f.top, fieldRight: f.right, labelBottom: l.bottom };
        });

      // The branch is a value, like Runtime and Workflow: it sits beside its
      // label and ends on the column's right edge.
      const closed = await rowBoxes();
      expect(closed.fieldTop).toBeLessThan(closed.labelBottom);
      expect(closed.fieldRight).toBeLessThanOrEqual(MOBILE.width);

      // Opening it puts a field in the row that still fits beside the label.
      await field.click();
      await expect(field).toBeFocused();
      const open = await rowBoxes();
      expect(open.fieldTop).toBeLessThan(open.labelBottom);
      expect(open.fieldRight).toBeLessThanOrEqual(MOBILE.width);
      expect(await smallFontTypeables(page)).toEqual([]);
      await page.keyboard.press("Escape");

      // A switch row is deliberately NOT stacked. Asserted on the row's own
      // axis rather than on boxes: the control is centred against a two-line
      // description, so "side by side" is not a vertical overlap here.
      const approvalRowAxis = await page
        .getByText("Require plan approval", { exact: true })
        .evaluate((el) => {
          const row = el.closest("[data-setup-row]");
          if (!row) throw new Error("Approval row not found");
          if (!row.querySelector('[data-slot="switch"]')) {
            throw new Error("Approval row holds no switch");
          }
          return getComputedStyle(row).flexDirection;
        });
      expect(approvalRowAxis).toBe("row");

      // …and neither is Workflow, whose control IS a popover trigger — the slot
      // the stack rule keys on — but a picker value that fits beside the label
      // like a switch does. Runtime takes the same look; it needs a connected
      // runtime to render, which this spec has no fake for.
      const workflowRowAxis = await page.getByText("Workflow", { exact: true }).evaluate((el) => {
        const row = el.closest("[data-setup-row]");
        if (!row) throw new Error("Workflow row not found");
        if (!row.querySelector('[data-slot="popover-trigger"]')) {
          throw new Error("Workflow row holds no popover trigger");
        }
        return getComputedStyle(row).flexDirection;
      });
      expect(workflowRowAxis).toBe("row");

      // And the trigger does not push the label out of the column: it truncates
      // inside whatever the row has left.
      const workflowTrigger = page.getByTestId("task-setup-workflow-trigger");
      const triggerBox = await workflowTrigger.boundingBox();
      expect(triggerBox).not.toBeNull();
      if (triggerBox) expect(triggerBox.x + triggerBox.width).toBeLessThanOrEqual(MOBILE.width);

      expect(await smallFontTypeables(page)).toEqual([]);
    });

    test("task setup: a long workflow list scrolls inside the viewport", async ({ page }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/task/${setupTaskId}`);

      await page.getByTestId("task-setup-workflow-trigger").click();
      const panel = page.getByTestId("task-setup-workflow-panel");
      await expect(panel).toBeVisible();
      const box = await panel.boundingBox();
      expect(box).not.toBeNull();
      if (!box) return;
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(MOBILE.height + 1);

      // The list overflows the cap and scrolls in the panel itself.
      const overflow = await panel.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        return { scrollable: el.scrollHeight > el.clientHeight, scrolled: el.scrollTop > 0 };
      });
      expect(overflow).toEqual({ scrollable: true, scrolled: true });

      // Both ends are reachable without leaving the popup.
      const first = panel.getByRole("button", { name: "Default", exact: true });
      await first.scrollIntoViewIfNeeded();
      await expect(first).toBeInViewport();
      const last = panel.getByRole("button", { name: "Extra-24", exact: true });
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport();
      await expect(panel).toBeVisible();
    });

    test("task setup: the Subtasks popup fits the phone and its effort dial is usable", async ({
      page,
    }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      const cookieHeader = (await page.context().cookies())
        .map((c) => `${c.name}=${c.value}`)
        .join("; ");
      const client = createTrpcClient(origin, cookieHeader);
      // A connected runtime puts the focused workflow's agents in the panel.
      const runtime = await connectFakeRuntime(client, origin, {
        name: `mobile-subtasks-${crypto.randomUUID().slice(0, 6)}`,
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ id: "claude", efforts: ["high"] }] },
        ],
      });
      try {
        await gotoResolved(page, `${origin}/api/go/task/${goalSetupTaskId}`);
        await page.getByTestId("task-setup-child-workflows-trigger").click();
        const panel = page.getByTestId("child-workflows-panel");
        await expect(panel).toBeVisible({ timeout: 20_000 });
        await panel.getByTestId("child-workflow-focus-Long-Roles").click();
        const roleName = panel.getByTitle(LONG_ROLE_NAME, { exact: true });
        await expect(roleName).toBeVisible({ timeout: 20_000 });

        // The popup stays inside the phone and never scrolls sideways.
        const box = await panel.boundingBox();
        expect(box).not.toBeNull();
        if (!box) return;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(MOBILE.width);
        expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

        // The long role name truncates inside the panel instead of widening it.
        const nameBox = await roleName.boundingBox();
        expect(nameBox).not.toBeNull();
        if (nameBox) expect(nameBox.x + nameBox.width).toBeLessThanOrEqual(box.x + box.width);
        expect(await roleName.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

        const full = panel.getByTestId("child-workflow-effort-Long-Roles-full");
        await full.scrollIntoViewIfNeeded();
        await expect(full).toBeInViewport();
        await full.click();
        await expect
          .poll(
            async () =>
              (await client.task.taskMetaSlice.query({ projectId, taskId: goalSetupTaskId })).task
                .goalChildValidationEffort?.[longRolesWorkflowId] ?? null,
            { timeout: 10_000 },
          )
          .toBe("full");
      } finally {
        await runtime.close();
        // The account's runtimes are shared by this describe's later tests
        // (the Manager composer counts its Runtime options).
        await client.runtime.delete.mutate({ id: runtime.runtimeId });
      }
    });

    test("task chat: a long identifier wraps instead of panning the page", async ({ page }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/task/${chatTaskId}`);
      // The document header starts collapsed, and its body is the only Milkdown
      // block a fresh task has.
      const expand = page.getByRole("button", { name: "Expand description" });
      await expect(expand).toBeVisible({ timeout: 20_000 });
      await expand.click();
      await expect(page.getByText(LONG_TOKEN).first()).toBeVisible({ timeout: 20_000 });

      // The app shell is `overflow-hidden`, so the DOCUMENT can never grow a
      // horizontal scroll area — asserting on it would pass on the unfixed
      // code. The transcript's `ScrollArea` viewport is the element that
      // actually panned (754px of content in a 390px box).
      const viewportPanX = await page.evaluate(() => {
        const vp = document.querySelector('[data-slot="scroll-area-viewport"]');
        if (!vp) throw new Error("Transcript scroll viewport not found");
        return vp.scrollWidth - vp.clientWidth;
      });
      expect(viewportPanX).toBeLessThanOrEqual(1);

      // Nor did any markdown node become a scroller of its own — code blocks
      // and tables carry theirs, and there are none in this brief.
      const scrollers = await page.evaluate(
        () =>
          [...document.querySelectorAll(".milkdown-wrap, .milkdown-wrap *")].filter(
            (e) => e.scrollWidth > e.clientWidth + 2,
          ).length,
      );
      expect(scrollers).toBe(0);

      expect(await smallFontTypeables(page)).toEqual([]);
    });

    test("task chat: an open drawer paints the iOS status-bar strip the drawer colour", async ({
      page,
    }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/task/${chatTaskId}`);
      // Chromium is never an iOS standalone PWA, so the `@supports` block that
      // holds the rule does not apply here. The test checks the rule's
      // declaration in the loaded sheet and that its selector tracks the drawer.
      const strip = 'body:has(> [data-slot="mobile-drawer"][data-state="open"]) .ios-top-edge';
      const declared = await page.evaluate((selector) => {
        const walk = (rules: CSSRuleList): string | null => {
          for (const rule of rules) {
            if (rule instanceof CSSStyleRule && rule.selectorText === selector)
              return rule.style.getPropertyValue("background-color");
            if ("cssRules" in rule) {
              const found = walk((rule as CSSGroupingRule).cssRules);
              if (found !== null) return found;
            }
          }
          return null;
        };
        for (const sheet of document.styleSheets) {
          const found = walk(sheet.cssRules);
          if (found !== null) return found;
        }
        return null;
      }, strip);
      expect(declared).toBe("var(--content)");

      // The strip only works as the topmost fixed box at the point iOS probes.
      // `.connection-edge` is a full-viewport fixed overlay mounted after it,
      // so an equal z-index puts the overlay on top and the blur comes back.
      const zIndexOf = (selector: string) =>
        page.evaluate((sel) => {
          const walk = (rules: CSSRuleList): string | null => {
            for (const rule of rules) {
              if (rule instanceof CSSStyleRule && rule.selectorText === sel) {
                const z = rule.style.getPropertyValue("z-index");
                if (z) return z;
              }
              if ("cssRules" in rule) {
                const found = walk((rule as CSSGroupingRule).cssRules);
                if (found !== null) return found;
              }
            }
            return null;
          };
          for (const sheet of document.styleSheets) {
            const found = walk(sheet.cssRules);
            if (found !== null) return found;
          }
          return null;
        }, selector);
      // The strip's rule lives in the standalone block Chromium never applies,
      // so it is read from the sheet; the edge's is live, so it is computed.
      const stripZ = Number.parseInt((await zIndexOf(".ios-top-edge")) ?? "", 10);
      await expect(page.locator(".ios-top-edge")).toHaveCount(1);
      await expect(page.locator(".connection-edge")).toHaveCount(1);
      const edgeZ = Number.parseInt(
        await page.locator(".connection-edge").evaluate((el) => getComputedStyle(el).zIndex),
        10,
      );
      expect(Number.isInteger(stripZ), "strip z-index").toBe(true);
      expect(Number.isInteger(edgeZ), "connection edge z-index").toBe(true);
      expect(edgeZ).toBeGreaterThan(0);
      expect(stripZ).toBeGreaterThan(edgeZ);

      const matches = () => page.evaluate((selector) => !!document.querySelector(selector), strip);
      expect(await matches()).toBe(false);
      await page.getByRole("button", { name: "Open navigation", exact: true }).click();
      await expect(page.locator('[data-slot="mobile-drawer"][data-state="open"]')).toHaveCount(1);
      expect(await matches()).toBe(true);
      await page.keyboard.press("Escape");
      await expect(page.locator('[data-slot="mobile-drawer"][data-state="open"]')).toHaveCount(0);
      expect(await matches()).toBe(false);
    });

    test("settings: the Memory header's actions stay inside the panel", async ({ page }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      // The one URL-driven entry into the settings modal (`SettingsBootParam`).
      // Below `sm` the tab rail is a Select with no testids, so this is also the
      // only way in without driving a native picker.
      // `/home`, not `/`: the dashboard moved off the origin root in `074bd696`
      // and `SettingsBootParam` moved with it. `/` now falls through to
      // `not-found.tsx`, which `redirect("/home")`s — and a redirect drops the
      // query string, so the boot params never reached the reader.
      await page.goto(`/home?projectId=${projectId}&settings=memories`);

      const addMemory = page.getByTestId("settings-add-memory");
      await expect(addMemory).toBeVisible({ timeout: 20_000 });

      const overflow = await addMemory.evaluate((el) => {
        const pane = el.closest('[role="dialog"]');
        if (!pane) throw new Error("Settings dialog not found");
        return el.getBoundingClientRect().right - pane.getBoundingClientRect().right;
      });
      expect(overflow).toBeLessThanOrEqual(0);

      expect(await smallFontTypeables(page)).toEqual([]);
    });

    test("settings: described switches sit under their text while the pane is narrow", async ({
      page,
    }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });

      for (const form of [
        {
          tab: "workflows",
          open: "settings-add-workflow",
          items: ["settings-workflow-kind-regular", "settings-workflow-delegation-focused"],
        },
        { tab: "loops", open: "loops-create", items: ["loop-action-create"] },
      ]) {
        await page.setViewportSize(MOBILE);
        await page.goto(`/home?projectId=${projectId}&settings=${form.tab}`);
        await page.getByTestId(form.open).click({ timeout: 20_000 });

        // At 640px the modal's tab rail leaves a pane narrower than the phone's.
        for (const width of [MOBILE.width, 640]) {
          await page.setViewportSize({ width, height: MOBILE.height });
          for (const item of form.items) {
            const control = page.getByTestId(item);
            await expect(control).toBeVisible();
            const layout = () =>
              control.evaluate((el) => {
                const toggle = el.closest('[data-slot="toggle-group"]');
                const row = toggle?.parentElement;
                const text = row?.firstElementChild;
                if (!toggle || !row || !text) throw new Error("Settings row not found");
                const rowBox = row.getBoundingClientRect();
                const textBox = text.getBoundingClientRect();
                const toggleBox = toggle.getBoundingClientRect();
                return {
                  textFillsRow: rowBox.width - textBox.width <= 1,
                  switchUnderText: toggleBox.top >= textBox.bottom,
                  switchInsideRow: toggleBox.right <= rowBox.right,
                };
              });
            await expect
              .poll(layout, { message: `${item} at ${String(width)}px` })
              .toEqual({ textFillsRow: true, switchUnderText: true, switchInsideRow: true });
          }
        }
      }
    });

    test("settings: Reindex shows its warning or progress without resizing the footer", async ({
      page,
    }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      let phase: "current" | "drift" | "coverage" = "current";
      const scope = { name: "projectId", value: projectId };
      await page.route("**/api/trpc/**", (route) =>
        rewriteQueries(
          route,
          {
            "memory.getSettings": (entry) => {
              const result = entry.result as { data: { json: MemorySettings } };
              const settings = result.data.json;
              const indexedWith = {
                model: settings.embed.model,
                minWords: settings.chunk.minWords + Number(phase !== "current"),
                blacklist: settings.chunk.blacklist,
              };
              return {
                ...entry,
                result: { ...result, data: { ...result.data, json: { ...settings, indexedWith } } },
              };
            },
            "memory.embeddingStatus": () => ({
              result: {
                data: {
                  json: {
                    lastEmbeddedAt: null,
                    chunkCount: 0,
                    indexedMemoryCount: 0,
                    indexableMemoryCount: phase === "coverage" ? 7 : 0,
                    unindexedMemoryCount: phase === "coverage" ? 4 : 0,
                  },
                },
              },
            }),
          },
          scope,
        ),
      );

      const open = async () => {
        await page.goto(`/home?projectId=${projectId}&settings=memories`);
        await page.getByTestId("settings-memory-calibration").click();
      };
      const dialog = page.getByTestId("settings-calibration-dialog");
      const footer = dialog.getByTestId("memory-reindex");
      const fresh = dialog.getByText("Index is up to date.", { exact: true });
      const drift = "Settings differ from last reindex — run Reindex to apply.";
      const coverage = "4 of 7 memories are not embedded — search cannot return them. Run Reindex.";
      await open();
      await expect(fresh).toBeVisible();
      await expect(footer.getByText("Never re-embedded", { exact: true })).toBeVisible();
      await expect(footer.getByText("Index is up to date.", { exact: true })).toHaveCount(0);

      phase = "drift";
      await open();
      await expect(
        footer.getByTestId("memory-index-attention").filter({ hasText: drift }),
      ).toBeVisible();
      await expect(dialog.getByText(drift, { exact: true })).toHaveCount(1);
      await expect(fresh).toHaveCount(0);

      phase = "coverage";
      await open();
      const warning = footer.getByTestId("memory-index-attention").filter({ hasText: coverage });
      await expect(warning).toBeVisible();
      await expect(dialog.getByText(coverage, { exact: true })).toHaveCount(1);
      await expect(dialog.getByText(drift, { exact: true })).toHaveCount(0);
      const reindex = footer.locator("button");
      const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
      const save = dialog.getByRole("button", { name: "Save settings", exact: true });
      const bounds = async () =>
        Promise.all([footer, reindex, cancel, save].map((locator) => locator.boundingBox()));

      await reindex.click({ trial: true });
      const before = await bounds();
      const release = Promise.withResolvers<undefined>();
      await page.route("**/api/trpc/memory.reindex**", async (route) => {
        await release.promise;
        phase = "current";
        const result = {
          result: {
            data: {
              json: {
                done: true,
                nextSeq: null,
                processed: 7,
                total: 7,
                memoriesIndexed: 4,
                chunksWritten: 4,
              },
            },
          },
        };
        await route.fulfill({
          json: new URL(route.request().url()).searchParams.has("batch") ? [result] : result,
        });
      });
      try {
        await reindex.click();
        await expect(reindex).toBeDisabled();
        await expect(reindex).toHaveText("Reindex");
        await expect(footer.getByRole("status", { name: "Loading" })).toHaveCount(1);
        await expect(footer.getByText("Reindexing 0/0…")).toBeVisible();
        await expect(warning).not.toBeVisible();
        expect(await bounds()).toEqual(before);
      } finally {
        release.resolve(undefined);
      }
      await expect(warning).toHaveCount(0);
      await expect(reindex).toBeEnabled();
      await expect(fresh).toBeVisible();
    });

    test("project page: the Manager composer's pickers wrap and Send stays in the column", async ({
      page,
    }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      const cookieHeader = (await page.context().cookies())
        .map((c) => `${c.name}=${c.value}`)
        .join("; ");
      const client = createTrpcClient(origin, cookieHeader);
      // Two runtimes make Runtime a picker; long names and a long model id give
      // the row a max-content floor well past a phone column.
      const runtimes: FakeRuntime[] = [];
      try {
        for (const suffix of ["primary", "secondary"]) {
          runtimes.push(
            await connectFakeRuntime(client, origin, {
              name: `mobile-layout-workstation-${suffix}-${crypto.randomUUID().slice(0, 6)}`,
              availableAdapters: [
                {
                  id: "claude",
                  name: "Claude",
                  models: [
                    {
                      id: "claude-opus-long-model-identifier-20260101",
                      efforts: ["low", "medium", "high"],
                    },
                  ],
                },
              ],
            }),
          );
        }
        await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
        const actions = page.getByTestId("project-manager-actions");
        const send = actions.getByTestId("project-manager-send");
        await expect(send).toBeVisible({ timeout: 20_000 });
        await expect(actions.getByRole("combobox", { name: "Runtime" })).toBeVisible();

        const column = await actions.evaluate((el) => {
          const col = el.closest("div.max-w-4xl");
          if (!col) throw new Error("Project page column not found");
          const style = getComputedStyle(col);
          const box = col.getBoundingClientRect();
          return {
            left: box.left + parseFloat(style.paddingLeft),
            right: box.right - parseFloat(style.paddingRight),
            paddingLeft: style.paddingLeft,
          };
        });
        expect(column.paddingLeft).toBe("16px");

        const controls = await actions.evaluate((row) =>
          [...row.querySelectorAll("button, [data-testid='runtime-select-value']")]
            .map((el) => {
              const b = el.getBoundingClientRect();
              return {
                name: el.getAttribute("data-testid") ?? el.getAttribute("aria-label") ?? "",
                left: b.left,
                right: b.right,
                top: b.top,
                bottom: b.bottom,
              };
            })
            .filter((b) => b.right > b.left),
        );
        expect(controls.map((c) => c.name)).toEqual(
          expect.arrayContaining(["Runtime", "Adapter", "Model", "project-manager-send"]),
        );
        for (const c of controls) {
          expect(c.left, c.name).toBeGreaterThanOrEqual(column.left - 1);
          expect(c.right, c.name).toBeLessThanOrEqual(column.right + 1);
        }
        for (const [i, a] of controls.entries()) {
          for (const b of controls.slice(i + 1)) {
            const overlaps =
              a.left < b.right - 1 &&
              b.left < a.right - 1 &&
              a.top < b.bottom - 1 &&
              b.top < a.bottom - 1;
            expect(overlaps, `${a.name} overlaps ${b.name}`).toBe(false);
          }
        }
        // Send holds the row's end wherever it lands.
        const sendBox = controls.find((c) => c.name === "project-manager-send");
        expect(sendBox?.right).toBeGreaterThanOrEqual(column.right - 1);

        const panX = await actions.evaluate((el) => {
          const scroller = el.closest("div.overflow-y-auto");
          if (!scroller) throw new Error("Project page scroller not found");
          return scroller.scrollWidth - scroller.clientWidth;
        });
        expect(panX).toBeLessThanOrEqual(1);

        // A keyboard pick hands focus back to the trigger. Its focus ring and
        // the save edge sit on different elements, so neither masks the other
        // even with reduced motion, where the edge has no animation to win by.
        await page.emulateMedia({ reducedMotion: "reduce" });
        const trigger = actions.getByRole("combobox", { name: "Runtime" });
        await trigger.focus();
        await page.keyboard.press("Enter");
        await expect(page.getByRole("listbox")).toBeVisible();
        // The popup highlights the selected option after it opens; an arrow
        // pressed before that lands relative to nothing. Wait for it, then
        // step to the other runtime from whichever end the selection is at.
        const options = page.getByRole("option");
        await expect(options).toHaveCount(2);
        const selected = page.getByRole("option", { selected: true });
        await expect(selected).toHaveAttribute("data-highlighted", "");
        const selectedFirst = (await options.first().getAttribute("aria-selected")) === "true";
        const target = options.nth(selectedFirst ? 1 : 0);
        const targetName = (await target.innerText()).trim();
        await page.keyboard.press(selectedFirst ? "ArrowDown" : "ArrowUp");
        await expect(target).toHaveAttribute("data-highlighted", "");
        await page.keyboard.press("Enter");
        await expect(page.getByRole("listbox")).toHaveCount(0);
        await expect(trigger).toBeFocused();
        await expect(trigger).toContainText(targetName);
        const wrapper = actions.getByTestId("project-manager-runtime");
        await expect(wrapper).toHaveAttribute("data-async", /.+/);
        // Each state checked in one synchronous read, so no feedback timer can
        // run in between. The edge is the wrapper's box-shadow; the ring is the
        // trigger's `--focus-ring` outline, stepped out to 2px under every state.
        const edges = await wrapper.evaluate((el) => {
          const focused = el.querySelector<HTMLElement>(":focus-visible");
          // Read settled values: the trigger animates its outline color.
          const transition = focused?.style.transition ?? "";
          if (focused) focused.style.transition = "none";
          const seen: Record<
            string,
            {
              edge: string;
              ring: { style: string; width: string; offset: string; color: string };
            }
          > = {};
          const before = el.getAttribute("data-async");
          // The token's color, resolved where the trigger resolves it.
          const probe = document.createElement("span");
          probe.style.outline = "var(--focus-ring)";
          (focused?.parentElement ?? el).append(probe);
          const tokenColor = getComputedStyle(probe).outlineColor;
          probe.remove();
          for (const state of ["saving", "saved", "error"]) {
            el.setAttribute("data-async", state);
            const ring = focused ? getComputedStyle(focused) : null;
            seen[state] = {
              edge: getComputedStyle(el).boxShadow,
              ring: {
                style: ring?.outlineStyle ?? "",
                width: ring?.outlineWidth ?? "",
                offset: ring?.outlineOffset ?? "",
                color: ring?.outlineColor ?? "",
              },
            };
          }
          if (before === null) el.removeAttribute("data-async");
          else el.setAttribute("data-async", before);
          if (focused) focused.style.transition = transition;
          const token = focused ? getComputedStyle(focused).getPropertyValue("--focus-ring") : "";
          const [width = "", style = ""] = token.trim().split(/\s+/);
          return {
            focusVisible: focused !== null,
            focusRing: { width, style, color: tokenColor },
            seen,
          };
        });
        expect(edges.focusVisible).toBe(true);
        expect(edges.focusRing).toMatchObject({ width: "2px", style: "solid" });
        expect(edges.focusRing.color).not.toMatch(/^(transparent|rgba\(.*,\s*0\))$/);
        for (const [state, { edge, ring }] of Object.entries(edges.seen)) {
          expect(edge, state).not.toBe("none");
          expect(ring, state).toEqual({ ...edges.focusRing, offset: "2px" });
        }
        expect(new Set(Object.values(edges.seen).map((s) => s.edge)).size).toBe(3);
      } finally {
        for (const runtime of runtimes) await runtime.close();
      }
    });

    test("task setup: the actions stay inside the column and Validate stacks", async ({ page }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/task/${setupTaskId}`);

      const go = page.getByTestId("task-setup-primary");
      await expect(go).toBeVisible({ timeout: 20_000 });
      await expect(page.getByTestId("task-setup-queue-trigger")).toHaveCount(0);

      const column = await go.evaluate((el) => {
        const col = el.closest("div.max-w-4xl");
        if (!col) throw new Error("Setup column not found");
        const style = getComputedStyle(col);
        const box = col.getBoundingClientRect();
        return {
          left: box.left + parseFloat(style.paddingLeft),
          right: box.right - parseFloat(style.paddingRight),
          paddingLeft: style.paddingLeft,
          paddingRight: style.paddingRight,
        };
      });
      expect(column.paddingLeft).toBe("16px");
      expect(column.paddingRight).toBe("16px");

      for (const name of ["Archive", "Go"]) {
        const box = await page.getByRole("button", { name, exact: true }).boundingBox();
        expect(box, name).not.toBeNull();
        if (!box) continue;
        expect(box.x, name).toBeGreaterThanOrEqual(column.left - 1);
        expect(box.x + box.width, name).toBeLessThanOrEqual(column.right + 1);
      }

      // The page's own scroller, which is what panned.
      const panX = await go.evaluate((el) => {
        const scroller = el.closest("div.overflow-auto");
        if (!scroller) throw new Error("Setup scroller not found");
        return scroller.scrollWidth - scroller.clientWidth;
      });
      expect(panX).toBeLessThanOrEqual(1);

      const validateAxis = await page.getByText("Validate", { exact: true }).evaluate((el) => {
        const row = el.closest("[data-setup-row]");
        if (!row) throw new Error("Validate row not found");
        return getComputedStyle(row).flexDirection;
      });
      expect(validateAxis).toBe("column");
    });

    test("task chat: the right gutter holds the time chip and copy, pending actions stay in the column", async ({
      page,
    }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/task/${gutterTaskId}`);

      const pending = page.locator('[data-pending="true"]');
      await expect(pending).toBeVisible({ timeout: 20_000 });

      // Both label shapes render, so the widest real label is under test.
      const labels = await page.locator(".chat-row-time").allInnerTexts();
      expect(
        labels.some((l) => /^\+\d\ds$/.test(l.trim())),
        labels.join(","),
      ).toBe(true);
      expect(
        labels.some((l) => /^\+\d\dm$/.test(l.trim())),
        labels.join(","),
      ).toBe(true);

      const rights = await page.evaluate(() =>
        [...document.querySelectorAll('.chat-row-time, [data-testid="chat-message-copy"]')].map(
          (e) => ({
            text: e.textContent || e.getAttribute("aria-label"),
            right: e.getBoundingClientRect().right,
          }),
        ),
      );
      expect(rights.some((r) => r.text === "Copy message")).toBe(true);
      for (const r of rights) expect(r.right, String(r.text)).toBeLessThanOrEqual(390);

      // A pending message long enough to fill the column keeps its actions
      // inside the column's content box rather than in the 24px left gutter.
      const contentLeft = await pending.evaluate((el) => {
        const col = el.closest("div.max-w-4xl");
        if (!col) throw new Error("Transcript column not found");
        return col.getBoundingClientRect().left + parseFloat(getComputedStyle(col).paddingLeft);
      });
      for (const id of ["chat-message-cancel", "chat-message-interrupt-send"]) {
        const box = await pending.getByTestId(id).boundingBox();
        expect(box, id).not.toBeNull();
        if (box) expect(box.x, id).toBeGreaterThanOrEqual(contentLeft - 1);
      }
    });

    test("task chat: the header hairline sits one transcript gap above the first row", async ({
      page,
    }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${projectBaseURL()}/api/go/task/${gutterTaskId}`);
      const header = page.getByTestId("task-chat-header");
      const firstRow = page.locator(".chat-row").first();
      await expect(firstRow).toBeVisible({ timeout: 20_000 });
      await expect(header).toHaveCount(1);
      // Both rects come from the same scroller, so the gap holds wherever it is scrolled.
      const gap = await page.evaluate(() => {
        const head = document.querySelector('[data-testid="task-chat-header"]');
        const row = document.querySelector(".chat-row");
        if (!head || !row) throw new Error("Header or first row missing");
        return row.getBoundingClientRect().top - head.getBoundingClientRect().bottom;
      });
      expect(gap).toBe(12);
    });

    test("task chat: avatars line up with the sidebar toggle, Send shares the editor's row, the severity chip stays in the column", async ({
      page,
    }, testInfo) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/task/${gutterTaskId}`);

      // The toggle draws its glyph 16px from the edge: `pl-2`, a 28px button,
      // a 16px icon whose path starts 2px into its box.
      const avatar = page.locator(".chat-row-sender > *").first();
      await expect(avatar).toBeVisible({ timeout: 20_000 });
      const avatarBox = await avatar.boundingBox();
      expect(avatarBox).not.toBeNull();
      if (avatarBox) expect(Math.abs(avatarBox.x - 16)).toBeLessThanOrEqual(1);

      // For a one-line draft, Send's vertical centre lies inside the editor box.
      const editor = page.locator('[contenteditable="true"]').last();
      await editor.click();
      await editor.pressSequentially("short draft", { delay: 0 });
      const send = page.getByTestId("task-chat-send");
      await expect(send).toBeVisible({ timeout: 20_000 });
      const sendBox = await send.boundingBox();
      const editorBox = await editor.boundingBox();
      expect(sendBox).not.toBeNull();
      expect(editorBox).not.toBeNull();
      if (sendBox && editorBox) {
        const sendMid = sendBox.y + sendBox.height / 2;
        expect(sendMid).toBeGreaterThanOrEqual(editorBox.y);
        expect(sendMid).toBeLessThanOrEqual(editorBox.y + editorBox.height);
        expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(MOBILE.width);
      }
      const toolbar = page.getByTestId("composer-auxiliary-controls");
      const composer = page.getByTestId("chat-composer");
      const toolbarBox = await toolbar.boundingBox();
      const composerBox = await composer.boundingBox();
      if (!toolbarBox || !composerBox || !sendBox) throw new Error("Composer geometry missing");
      expect(toolbarBox.y + toolbarBox.height).toBeLessThan(composerBox.y);
      expect(sendBox.x + sendBox.width).toBeGreaterThan(MOBILE.width - 12);
      const addAttachment = page.getByRole("button", { name: "Add attachment", exact: true });
      await addAttachment.click();
      await expect(page.getByRole("menu")).toBeVisible();
      await expect(composer).toHaveAttribute("data-editing", "true");
      await page.keyboard.press("Escape");
      // Closing the menu returns focus to its trigger; settle that before the
      // clear moves focus, or the restore lands after the blur below.
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(addAttachment).toBeFocused();
      await page.getByTestId("task-chat-clear").click();
      await expect(editor).toHaveText("");
      await expect(editor).toBeFocused();
      await expect(composer).toHaveAttribute("data-editing", "true");
      await editor.blur();
      await expect
        .poll(() => composer.evaluate((el) => el.contains(document.activeElement)))
        .toBe(false);
      await expect(composer).not.toHaveAttribute("data-editing");
      await editor.click();
      await editor.pressSequentially("restored draft", { delay: 0 });
      await expect(editor).not.toHaveAttribute("data-empty");
      await page.screenshot({ path: testInfo.outputPath("task-chat-390.png") });

      // The severity chip ends inside the column, short of the timestamp
      // gutter, at this width and at a 320px phone's.
      const row = page.getByTestId("validation-row").first();
      await expect(row).toContainText("validator");
      const chipOverflow = () =>
        row.evaluate((el) => {
          const col = el.closest("div.max-w-4xl");
          if (!col) throw new Error("Transcript column not found");
          const contentRight =
            col.getBoundingClientRect().right - parseFloat(getComputedStyle(col).paddingRight);
          const chip = [...el.querySelectorAll("span")].find((s) => s.textContent === "BLOCKER");
          if (!chip) throw new Error("Severity chip not found");
          return chip.getBoundingClientRect().right - contentRight;
        });
      expect(await chipOverflow()).toBeLessThanOrEqual(0.5);
      await page.setViewportSize({ width: 320, height: MOBILE.height });
      await expect.poll(chipOverflow).toBeLessThanOrEqual(0.5);
    });

    test("task chat: plan actions wrap below the status line instead of overlapping it", async ({
      page,
    }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      const narrow = await planStatusRow(page, planActionsTaskId);
      expectPlanStatusRowFits(narrow);

      // 300px: the column cannot hold the label and the actions on one line.
      await page.setViewportSize({ width: 300, height: MOBILE.height });
      await expect
        .poll(async () => (await readPlanStatusRow(page)).contentRight)
        .toBeLessThan(narrow.contentRight);
      const wrapped = await readPlanStatusRow(page);
      expectPlanStatusRowFits(wrapped);
      for (const r of [wrapped.chip, wrapped.primary, wrapped.chevron]) {
        expect(r.top).toBeGreaterThanOrEqual(wrapped.block.bottom);
      }
    });
  });

  /* 720 tall, not the 844 the block above uses. The failure this guards put the
     send button at y=738 with a 25-line draft — inside an 844px viewport, so
     the same test at MOBILE's height passes on the broken code. */
  test.describe("at 390x720", () => {
    test.use({ viewport: { width: 390, height: 720 } });

    test("task chat: a long draft scrolls inside the composer instead of pushing Send off screen", async ({
      page,
    }) => {
      // Types ~2,800 characters one key at a time: ~10s locally, past the 30s
      // default on a loaded runner.
      test.setTimeout(90_000);
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/task/${chatTaskId}`);

      const editor = page.locator('[contenteditable="true"]').last();
      await expect(editor).toBeVisible({ timeout: 20_000 });
      await editor.click();
      // Long enough that the uncapped composer ran past the bottom of the page
      // container, which is `overflow-hidden` — the button row below the editor
      // (the `<md` column layout) was simply cut off, and a message that could
      // be typed could not be sent.
      const draft = Array.from(
        { length: 40 },
        (_, i) => `line ${String(i)} of a long draft that wraps on a narrow phone screen`,
      ).join("\n");
      await editor.pressSequentially(draft, { delay: 0 });

      const send = page.getByTestId("task-chat-send");
      await expect(send).toBeVisible({ timeout: 20_000 });
      const box = await send.boundingBox();
      expect(box).not.toBeNull();
      if (box) {
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(720);
      }

      // The cap has to land on the ProseMirror element itself: it is the
      // scrollport, and the slash menu / mention popover / selection toolbar are
      // its siblings, which a wrapper-level `overflow` would clip.
      const scroll = await editor.evaluate((el) => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }));
      expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
    });
  });

  test.describe("at desktop width", () => {
    test.use({ viewport: { width: 1280, height: 900 } });

    test("task chat: plan actions share the status line's first row when there is room", async ({
      page,
    }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      const row = await planStatusRow(page, planActionsTaskId);
      expectPlanStatusRowFits(row);
      // Same row: every control is centred on the status label's row.
      const rowMid = (row.firstRow.top + row.firstRow.bottom) / 2;
      for (const r of [row.chip, row.primary, row.chevron]) {
        expect(Math.abs((r.top + r.bottom) / 2 - rowMid)).toBeLessThanOrEqual(1);
      }
    });

    test("task chat: the transcript column keeps its 24px left gutter", async ({ page }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/task/${gutterTaskId}`);
      const avatar = page.locator(".chat-row-sender > *").first();
      await expect(avatar).toBeVisible({ timeout: 20_000 });
      const padding = await avatar.evaluate((el) => {
        const col = el.closest("div.max-w-4xl");
        if (!col) throw new Error("Transcript column not found");
        return getComputedStyle(col).paddingLeft;
      });
      expect(padding).toBe("24px");
    });

    test("task setup: the Workflow list title keeps its height when the list scrolls", async ({
      page,
    }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${projectBaseURL()}/api/go/task/${setupTaskId}`);
      await page.getByTestId("task-setup-workflow-trigger").click();
      const panel = page.getByTestId("task-setup-workflow-panel");
      await expect(panel.getByRole("button", { name: "Extra-24", exact: true })).toBeVisible({
        timeout: 20_000,
      });

      // Taller than the pane's cap, the list scrolls; its title keeps its line.
      expect(await sectionLabels(panel, ["Workflow"])).toEqual([
        { title: "Workflow", clipped: false, paneOverflows: true },
      ]);
      await expectWheelScrolls(page, panel.locator('.sect[title="Workflow"]').locator(".."));
    });

    test("task setup: Subtasks agent labels keep their height when the agents pane scrolls", async ({
      page,
    }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      const cookieHeader = (await page.context().cookies())
        .map((c) => `${c.name}=${c.value}`)
        .join("; ");
      const client = createTrpcClient(origin, cookieHeader);
      // A connected runtime puts the focused workflow's agents in the panel.
      const runtime = await connectFakeRuntime(client, origin, {
        name: `desktop-subtasks-${crypto.randomUUID().slice(0, 6)}`,
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ id: "claude", efforts: ["high"] }] },
        ],
      });
      try {
        await gotoResolved(page, `${origin}/api/go/task/${goalSetupTaskId}`);
        await page.getByTestId("task-setup-child-workflows-trigger").click();
        const panel = page.getByTestId("child-workflows-panel");
        await expect(panel).toBeVisible({ timeout: 20_000 });
        await panel.getByTestId(`child-workflow-focus-${MANY_ROLES_WORKFLOW}`).click();
        // Every agent row and the effort dial are in before the pane is measured.
        const lastWorker = MANY_ROLE_NAMES[MANY_ROLE_NAMES.length - 1] ?? "";
        await expect(panel.getByTitle(lastWorker, { exact: true })).toBeVisible({
          timeout: 20_000,
        });
        await expect(
          panel.getByTestId(`child-workflow-effort-${MANY_ROLES_WORKFLOW}`),
        ).toBeVisible();

        // Taller than the pane's cap, the agents scroll; no label is squeezed
        // under the rows and the dial.
        const titles = ["Coordinator", "Worker models", "Validation"];
        expect(await sectionLabels(panel, titles)).toEqual(
          titles.map((title) => ({ title, clipped: false, paneOverflows: true })),
        );
        await expectWheelScrolls(page, panel.locator('.sect[title="Coordinator"]').locator(".."));
      } finally {
        await runtime.close();
        // The account's runtimes are shared by this describe's other tests.
        await client.runtime.delete.mutate({ id: runtime.runtimeId });
      }
    });

    test("task setup: the Base branch row is still label-left / field-right", async ({ page }) => {
      const origin = projectBaseURL();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await gotoResolved(page, `${origin}/api/go/task/${setupTaskId}`);

      const field = page.getByTestId("task-setup-base-branch");
      await expect(field).toBeVisible({ timeout: 20_000 });
      const label = page.getByText("Base branch", { exact: true });

      const fieldBox = await field.boundingBox();
      const labelBox = await label.boundingBox();
      expect(fieldBox).not.toBeNull();
      expect(labelBox).not.toBeNull();
      if (!fieldBox || !labelBox) return;

      // One line: the field's box overlaps the label's vertically…
      expect(fieldBox.y).toBeLessThan(labelBox.y + labelBox.height);
      // …and the value is well under half the row.
      const rowWidth = await field.evaluate((el) => {
        const row = el.closest("[data-setup-row]");
        if (!row) throw new Error("Base branch row not found");
        return row.getBoundingClientRect().width;
      });
      expect(fieldBox.width).toBeLessThan(rowWidth * 0.5);

      // The two actions share one line, and Validate stays beside its label.
      const ys = await Promise.all(
        ["Archive", "Go"].map(async (name) => {
          const box = await page.getByRole("button", { name, exact: true }).boundingBox();
          return box ? Math.round(box.y) : null;
        }),
      );
      expect(new Set(ys).size).toBe(1);
      expect(ys[0]).not.toBeNull();
      const validateAxis = await page.getByText("Validate", { exact: true }).evaluate((el) => {
        const row = el.closest("[data-setup-row]");
        if (!row) throw new Error("Validate row not found");
        return getComputedStyle(row).flexDirection;
      });
      expect(validateAxis).toBe("row");

      // Setup and chat share the column's gutters, so one task does not reflow
      // sideways between the two. Compared as padding: the two seeded tasks are
      // in different states, and their panes are not the same width.
      const gutters = (el: Element) => {
        const col = el.closest("div.max-w-4xl");
        if (!col) throw new Error("Column not found");
        const style = getComputedStyle(col);
        return [style.paddingLeft, style.paddingRight, style.maxWidth];
      };
      const setupGutters = await field.evaluate(gutters);
      await gotoResolved(page, `${origin}/api/go/task/${gutterTaskId}`);
      const pending = page.locator('[data-pending="true"]');
      await expect(pending).toBeVisible({ timeout: 20_000 });
      const chatGutters = await pending.evaluate(gutters);
      expect(setupGutters).toEqual(["24px", "48px", chatGutters[2]]);
      expect(chatGutters).toEqual(setupGutters);
    });
  });
});
