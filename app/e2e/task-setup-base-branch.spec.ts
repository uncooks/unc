import { sealForAccount } from "./helpers/sealed-secrets";
/**
 * Verification spec: the setup view's Base branch field writes ONCE
 * per settled value, and silently.
 *
 * The field has no commit affordance of its own — `InlineEdit` in controlled
 * mode renders no check button — so it auto-saves 400ms after typing stops.
 * That effect listed `saveBaseBranch` in its deps, and that callback closes over
 * a TanStack mutation object, which `useMutation` spreads fresh on every render.
 * So the effect body ran on EVERY render, and its only guard ("is the value
 * different from `task.baseBranch`?") stayed true for the whole in-flight
 * window: each write re-rendered, the effect fired again, and it looped until
 * the snapshot invalidation's refetch landed. One character produced dozens of
 * `task.update` calls and dozens of "Saved" toasts.
 *
 * Both halves are asserted here because either alone would pass on half the
 * bug: the CALL COUNT (a `submittedBranchRef` guard makes it once-per-value)
 * and the ABSENCE of a "Saved" toast (an idle-timer auto-save is silent, like
 * every other auto-persisting control on this page).
 */
import { test, expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { cssColorAlpha } from "@/lib/popup-cover";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { loginViaApi } from "./helpers/login";
import { createTrpcClient } from "./helpers/trpc-client";
import { gotoResolved } from "./helpers/nav";
import { holdCacheNetwork } from "./helpers/cache-first";
import { readTaskSliceRows, readCheckpointRows } from "./helpers/client-db";
import { gateCommandProcedure } from "./helpers/command-outbox";
import { connectFakeRuntime } from "./helpers/fake-runtime";
import { expectAttachedSave, expectCutSaveLifecycle, recordFeedback } from "./helpers/popup-save";
import { suppressToastPointerEvents } from "./helpers/toasts";

function coverPaint(popup: Locator) {
  return popup.locator("..").locator('[data-slot="popup-cover-paint"]');
}

async function readGround(popup: Locator) {
  const paint = coverPaint(popup);
  await expect(paint).toHaveAttribute("data-ready", "");
  return paint.evaluate(async (el) => {
    await document.fonts.ready;
    await Promise.allSettled(
      el
        .getAnimations({ subtree: true })
        .filter((a) => a.effect?.getTiming().iterations !== Infinity)
        .map((a) => a.finished),
    );
    const surface = el.querySelector('[data-slot="popup-cover-surface"]');
    if (!surface) throw new Error("Missing real popup surface");
    const style = getComputedStyle(el);
    const s = getComputedStyle(surface);
    const box = el.getBoundingClientRect();
    const variable = (key: string) => style.getPropertyValue(key).trim();
    const probe = document.createElement("span");
    probe.style.backgroundColor = "var(--content)";
    el.append(probe);
    const content = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return {
      color: s.backgroundColor,
      image: s.backgroundImage,
      rest: variable("--cover-rest"),
      base: variable("--cover-surface"),
      recipe: variable("--cover-painted-ground"),
      page: el.getAttribute("data-surface"),
      content,
      x: box.x,
      y: box.y,
      anchorX: parseFloat(variable("--cover-bx")),
      anchorY: parseFloat(variable("--cover-by")),
      viewportW: parseFloat(variable("--cover-vw")),
      viewportH: parseFloat(variable("--cover-vh")),
      width: document.documentElement.clientWidth,
      height: document.documentElement.clientHeight,
    };
  });
}

async function captureNestedGround(parent: Locator, nested: Locator, name: string, info: TestInfo) {
  const page = parent.page();
  const [a, b] = await Promise.all([
    coverPaint(parent).boundingBox(),
    coverPaint(nested).boundingBox(),
  ]);
  const viewport = page.viewportSize();
  if (!a || !b || !viewport) throw new Error("Missing nested surface geometry");
  const margin = 12;
  const x = Math.max(0, Math.floor(Math.min(a.x, b.x) - margin));
  const y = Math.max(0, Math.floor(Math.min(a.y, b.y) - margin));
  const right = Math.min(
    viewport.width,
    Math.ceil(Math.max(a.x + a.width, b.x + b.width) + margin),
  );
  const bottom = Math.min(
    viewport.height,
    Math.ceil(Math.max(a.y + a.height, b.y + b.height) + margin),
  );
  const path = info.outputPath(name + ".png");
  await page.screenshot({ path, clip: { x, y, width: right - x, height: bottom - y } });
  await info.attach(name, { path, contentType: "image/png" });
}

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

/** Comfortably past the field's 400ms debounce plus a round trip. */
const SETTLE_MS = 1_500;

/**
 * Counts `task.update` CALLS, not requests. `httpBatchLink` comma-joins
 * procedures into one POST, and the storm fired inside a single tick — so a
 * request counter would have read "1" on the unfixed code. Counting the
 * procedure's occurrences in the batched path is what actually distinguishes
 * one write from thirty.
 */
function countTaskUpdateCalls(page: Page): { count: () => number; dispose: () => void } {
  let calls = 0;
  const onRequest = (req: { url: () => string; method: () => string }) => {
    if (req.method() !== "POST") return; // mutations only
    const url = req.url();
    if (!url.includes("/api/trpc/")) return;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    const segment = parsed.pathname.split("/api/trpc/")[1] ?? "";
    calls += decodeURIComponent(segment)
      .split(",")
      .filter((p) => p === "task.update").length;
  };
  page.on("request", onRequest);
  return {
    count: () => calls,
    dispose: () => {
      page.off("request", onRequest);
    },
  };
}

test.describe("task setup: base branch auto-save", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let setupTaskId = "";
  let projectId = "";
  let workflowId = "";
  let alternateWorkflowId = "";

  test.beforeAll(async ({ request }, testInfo) => {
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-branch-${unique}@example.com`,
      password: "password12345",
      handle: `pwbranch${unique.slice(0, 8)}`,
      organizationHandle: `branch-org-${unique}`,
    });
  });

  test("setup: a project with a repo and a created task", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });

    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);

    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;

    // A repoUrl is what puts the Base branch row on the page at all
    // (`showGitControls` / `showCodeSetup`).
    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `branch-${unique}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!project) throw new Error("Failed to create project");
    projectId = project.id;

    const role = await client.role.create.mutate({
      projectId: project.id,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "Coordinate the task",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Failed to create role");

    const workflow = await client.workflow.create.mutate({
      projectId: project.id,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    workflowId = workflow.id;
    const alternate = await client.workflow.create.mutate({
      projectId,
      name: "Alternate",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!alternate) throw new Error("Missing alternate workflow");
    alternateWorkflowId = alternate.id;

    const task = await client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      slug: `branch-setup-${unique.slice(0, 12)}`,
      title: "Base branch write count",
      content: "Body",
      requirePlanApproval: false,
    });
    setupTaskId = task.id;
  });

  test("one character then a backspace writes twice, not dozens, and never toasts", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${setupTaskId}`);

    const field = page.getByTestId("task-setup-base-branch");
    await expect(field).toBeVisible({ timeout: 20_000 });

    const updates = countTaskUpdateCalls(page);
    try {
      // One character, settled.
      await field.click();
      await field.pressSequentially("x");
      await page.waitForTimeout(SETTLE_MS);
      expect(updates.count()).toBe(1);

      // Backspace back to empty — a real second value (it clears the override
      // server-side), so exactly one more write.
      await field.press("Backspace");
      await page.waitForTimeout(SETTLE_MS);
      expect(updates.count()).toBe(2);

      // Blur writes nothing of its own: the value already settled.
      await page.getByText("Execution", { exact: true }).click();
      await page.waitForTimeout(SETTLE_MS);
      expect(updates.count()).toBe(2);
    } finally {
      updates.dispose();
    }

    // An idle-timer auto-save is silent. `sonner` keeps toasts mounted for
    // seconds, so any that fired above would still be on screen.
    await expect(page.getByText("Saved", { exact: true })).toHaveCount(0);
  });
  test("warm Brief and Content stay read-only until metadata confirms, then edits save", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      origin,
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    for (const fieldName of ["Brief", "Content"] as const) {
      const original = `Warm ${fieldName} before confirmation`;
      let taskId = setupTaskId;
      if (fieldName === "Brief") {
        const task = await client.task.createQuick.mutate({
          projectId,
          workflowId,
          brief: original,
        });
        taskId = task.id;
      } else {
        await client.task.update.mutate({ projectId, taskId, content: original });
      }
      await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
      const editor = page.getByRole("textbox", { name: fieldName, exact: true });
      const branch = page.getByTestId("task-setup-base-branch");
      await expect(editor).toHaveAttribute("contenteditable", "true");
      await expect(editor).toContainText(original);
      await expect(branch).toBeEnabled();
      await expect
        .poll(async () =>
          (await readTaskSliceRows(page)).some(
            (row) =>
              row.taskId === taskId &&
              row.path === "task.taskMetaSlice" &&
              row.value.includes(original),
          ),
        )
        .toBe(true);
      await expect
        .poll(async () =>
          (await readCheckpointRows(page)).some((row) => row.value.includes(taskId)),
        )
        .toBe(true);
      const hold = await holdCacheNetwork(page);
      const updates = countTaskUpdateCalls(page);
      try {
        await page.reload({ waitUntil: "domcontentloaded" });
        await hold.started;
        await expect(editor).toContainText(original);
        await expect(editor).toHaveAttribute("contenteditable", "false");
        await expect(branch).toBeDisabled();
        expect(updates.count()).toBe(0);
        hold.release();
        await expect(editor).toHaveAttribute("contenteditable", "true");
        await expect(branch).toBeEnabled();
        const edited = `${original} saved`;
        await editor.fill(edited);
        await branch.click();
        await branch.fill(`warm-${fieldName.toLowerCase()}`);
        await page.getByText("Execution", { exact: true }).click();
        await expect
          .poll(async () => {
            const meta = await client.task.taskMetaSlice.query({ projectId, taskId });
            return {
              text: fieldName === "Brief" ? meta.task.brief.trim() : meta.task.content.trim(),
              branch: meta.task.baseBranch,
            };
          })
          .toEqual({ text: edited, branch: `warm-${fieldName.toLowerCase()}` });
        expect(updates.count()).toBeGreaterThanOrEqual(2);
      } finally {
        updates.dispose();
        await hold.dispose();
      }
    }
  });
  test("workflow cut panel mirrors real saves and restores the outer feedback", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const origin = projectBaseURL();
    await loginViaApi(page, seed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
    await gotoResolved(page, `${origin}/api/go/task/${setupTaskId}`);
    await suppressToastPointerEvents(page);
    const trigger = page.getByTestId("task-setup-workflow-trigger");
    const selector = '[data-slot="popover-content"][data-open]';
    const popup = page.locator(selector);
    await expect(trigger).toBeEnabled();
    await trigger.click();
    await expect(popup).toHaveAttribute("data-twin", "attached");
    const gate = await gateCommandProcedure(page, "task.setTaskKind");
    try {
      for (const [index, id, result] of [
        [1, alternateWorkflowId, "saved"],
        [2, workflowId, "error"],
      ] as const) {
        const trace = await recordFeedback(popup);
        try {
          await page.getByTestId(`task-setup-workflow-option-${id}`).click();
          await expect.poll(() => gate.calls.length).toBe(index);
          await expect(trigger).toHaveAttribute("data-async", "saving");
          await expectAttachedSave(popup, trigger, "saving");
          gate.release(result === "saved" ? "pass" : "refuse");
          await trace.expectFade(result);
          await expect(popup).toBeVisible();
          await expect(trigger).toContainText("Alternate");
          await expect
            .poll(
              async () =>
                (await client.task.taskMetaSlice.query({ projectId, taskId: setupTaskId })).task
                  .workflowId,
            )
            .toBe(alternateWorkflowId);
        } finally {
          await trace.dispose();
        }
        gate.hold();
      }
    } finally {
      await gate.dispose();
    }
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);
    await expect(trigger).toHaveAttribute("data-async", "idle");
    await expectCutSaveLifecycle(trigger, selector, "outer");
  });

  test("workflow panel nested model and effort match content in every theme and remain usable", async ({
    page,
  }, info) => {
    test.setTimeout(120_000);
    const origin = projectBaseURL();
    await loginViaApi(page, seed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
    const runtime = await connectFakeRuntime(client, origin, {
      name: "Workflow picker runtime",
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { id: "claude", label: "Claude", efforts: ["low", "medium", "high"] },
            {
              id: "claude-sonnet-picker",
              label: "Sonnet Picker",
              efforts: ["low", "medium", "high"],
            },
          ],
        },
      ],
    });
    const before = await client.user.getSelf.query();
    const trigger = page.getByTestId("task-setup-workflow-trigger");
    const parent = page
      .locator('[data-slot="popover-content"][data-open]')
      .filter({ has: page.getByTestId("task-setup-workflow-panel") });
    const panel = page.getByTestId("task-setup-workflow-panel");
    const model = panel.getByRole("combobox", { name: "Coordinator model", exact: true });
    const effort = panel.getByRole("combobox", { name: "Coordinator effort", exact: true });
    const adapter = panel.getByRole("combobox", { name: "Coordinator adapter", exact: true });
    const combo = page.locator('[data-slot="combobox-content"][data-open]');
    const select = page.locator('[data-slot="select-content"][data-open]');
    const closeChild = async (child: Locator, control: Locator) => {
      await expect(control).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Escape");
      await expect(child).toHaveCount(0);
      // Don't confuse an exiting child's DOM with its next instance.
      await expect(
        page.locator('[data-slot="combobox-content"]:visible,[data-slot="select-content"]:visible'),
      ).toHaveCount(0);
      await expect(parent).toBeVisible();
      await expect(panel).toBeInViewport({ ratio: 1 });
    };
    try {
      await client.runtimePref.set.mutate({ projectId, runtimeId: runtime.runtimeId });
      await page.setViewportSize({ width: 390, height: 844 });
      for (const theme of ["gradient", "bw"] as const) {
        for (const darkMode of ["light", "dark"] as const) {
          await client.user.updateUiPrefs.mutate({ theme, darkMode });
          await gotoResolved(page, `${origin}/api/go/task/${setupTaskId}`);
          await suppressToastPointerEvents(page);
          await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
          if (darkMode === "dark") await expect(page.locator("html")).toHaveClass(/\bdark\b/);
          else await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
          await trigger.click();
          await expect(parent).toBeVisible();
          const outer = await readGround(parent);
          expect(outer.color).toBe(outer.content);
          expect(outer.page).toBeNull();
          expect(outer.image).toBe("none");
          for (const [name, control, child] of [
            ["effort", effort, select],
            ["model", model, combo],
            ["adapter", adapter, select],
          ] as const) {
            await expect(control).toBeEnabled();
            await page.mouse.move(1, 1);
            await expect
              .poll(async () =>
                cssColorAlpha(await control.evaluate((el) => getComputedStyle(el).backgroundColor)),
              )
              .toBe(0);
            await control.click();
            await expect(control).toHaveAttribute("aria-expanded", "true");
            await expect(child).toBeVisible();
            await page.mouse.move(1, 1);
            const inside = await readGround(child);
            expect(inside.page, `${name} ${theme}-${darkMode}`).toBeNull();
            expect(cssColorAlpha(inside.rest)).toBe(0);
            expect(inside.base).toBe(outer.recipe);
            expect(inside.color).toBe(outer.color);
            // Only a transparent rest layer may sit above the parent's opaque
            // flat content; neither a darker tint nor the shell gradient.
            expect(inside.image).toMatch(
              /^(none|linear-gradient\(rgba\(0, 0, 0, 0\), rgba\(0, 0, 0, 0\)\)(, none)?)$/,
            );
            await expect(panel).toBeVisible();
            if (name !== "adapter")
              await captureNestedGround(parent, child, `nested-${name}-${theme}-${darkMode}`, info);
            await closeChild(child, control);
          }
          await page.keyboard.press("Escape");
          await expect(parent).toHaveCount(0);
        }
      }

      // Diagnostic-only page recipe probe. The real user/theme screenshots
      // above are never altered. Set the same actual parent/paint CSS recipe
      // a page-ground popup publishes, then use the actual nested picker.
      await client.user.updateUiPrefs.mutate({ theme: "gradient", darkMode: "dark" });
      await gotoResolved(page, `${origin}/api/go/task/${setupTaskId}`);
      await expect(page.locator("html")).toHaveAttribute("data-theme", "gradient");
      await expect(page.locator("html")).toHaveClass(/\bdark\b/);
      await trigger.click();
      await expect(parent).toBeVisible();
      const parentHandle = await parent.elementHandle();
      const painter = await coverPaint(parent).elementHandle();
      const restore = await parentHandle.evaluateHandle((el, paint) => {
        const nodes = [el, paint];
        const snapshots = nodes.map((n) => ({
          style: n.getAttribute("style"),
          ground: n.getAttribute("data-ground"),
          page: n.getAttribute("data-surface"),
        }));
        for (const node of nodes) {
          node.setAttribute("data-ground", "trigger");
          node.setAttribute("data-surface", "page");
          node.style.setProperty("--cover-rest", "rgba(255, 255, 255, 0.08)");
          node.style.setProperty("--cover-surface", "var(--grad)");
          const box = node.getBoundingClientRect();
          node.style.setProperty("--cover-bx", `${-box.x}px`);
          node.style.setProperty("--cover-by", `${-box.y}px`);
          node.style.setProperty("--cover-vw", `${document.documentElement.clientWidth}px`);
          node.style.setProperty("--cover-vh", `${document.documentElement.clientHeight}px`);
        }
        return {
          restore: () => {
            for (let i = 0; i < nodes.length; i++) {
              const node = nodes[i],
                snap = snapshots[i];
              if (!node || !snap) continue;
              for (const [name, value] of [
                ["style", snap.style],
                ["data-ground", snap.ground],
                ["data-surface", snap.page],
              ] as const) {
                if (value === null) node.removeAttribute(name);
                else node.setAttribute(name, value);
              }
            }
          },
        };
      }, painter);
      const modelStyle = await model.getAttribute("style");
      try {
        const outer = await readGround(parent);
        expect(outer.page).toBe("page");
        expect(outer.recipe).toContain("radial-gradient");
        for (const tint of ["transparent", "rgba(255, 255, 255, 0.12)"]) {
          await model.evaluate((el, tint) => {
            el.style.backgroundColor = tint;
          }, tint);
          await page.mouse.move(1, 1);
          await model.press("Enter");
          await expect(model).toHaveAttribute("aria-expanded", "true");
          const inside = await readGround(combo);
          expect(inside.page).toBe("page");
          expect(inside.base).toBe(outer.recipe);
          expect(cssColorAlpha(inside.rest)).toBeCloseTo(cssColorAlpha(tint), 2);
          expect(inside.image).toContain("radial-gradient");
          expect(Math.abs(inside.anchorX + inside.x)).toBeLessThanOrEqual(0.5);
          expect(Math.abs(inside.anchorY + inside.y)).toBeLessThanOrEqual(0.5);
          expect(inside.viewportW).toBe(inside.width);
          expect(inside.viewportH).toBe(inside.height);
          expect(Math.abs(inside.x - outer.x) + Math.abs(inside.y - outer.y)).toBeGreaterThan(1);
          await closeChild(combo, model);
        }
      } finally {
        await model.evaluate((el, value) => {
          if (value === null) el.removeAttribute("style");
          else el.setAttribute("style", value);
        }, modelStyle);
        await restore.evaluate((r) => {
          r.restore();
        });
        await restore.dispose();
        await parentHandle.dispose();
        await painter.dispose();
      }

      // Preserve the real nested keyboard/search/selection contract.
      await model.click();
      await expect(model).toHaveAttribute("aria-expanded", "true");
      const search = combo.getByPlaceholder("Search models...");
      await expect(search).toBeFocused();
      await search.pressSequentially("Sonnet Picker");
      const option = combo.getByRole("option", { name: "Sonnet Picker", exact: true });
      await expect(option).toBeVisible();
      await expect(option).toBeInViewport({ ratio: 1 });
      await expect(panel).toBeVisible();
      await option.click();
      await expect(combo).toHaveCount(0);
      await expect(model).toContainText("Sonnet Picker");
      await expect(panel).toBeVisible();
      await expect(panel).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(trigger).toBeFocused();
    } finally {
      await client.user.updateUiPrefs.mutate({
        theme: before?.uiPrefs.theme ?? "bw",
        darkMode: before?.uiPrefs.darkMode ?? "system",
      });
      await runtime.close();
    }
  });
});
