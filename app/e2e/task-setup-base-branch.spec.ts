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
import {
  test,
  expect,
  type Locator,
  type Page,
  type Request,
  type Route,
  type TestInfo,
} from "@playwright/test";
import superjson from "superjson";
import { signedCommitsBaseMessage } from "@/lib/connection-label";
import { cssColorAlpha } from "@/lib/popup-cover";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { loginViaApi } from "./helpers/login";
import { createTrpcClient } from "./helpers/trpc-client";
import { gotoResolved } from "./helpers/nav";
import { holdCacheNetwork, holdCacheNetworkStaged } from "./helpers/cache-first";
import { readTaskSliceRows, readCheckpointRows } from "./helpers/client-db";
import { gateCommandFrames, gateCommandProcedure } from "./helpers/command-outbox";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { branchPolicyProvider } from "./helpers/branch-policy-runtime";
import { readGithubMints, registerGithubInstallation } from "./helpers/fake-forge-oauth";
import type { JsonValue } from "@/lib/json-value";
import {
  GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY,
  PINNED_START_BRANCH_CHECK_CAPABILITY,
  PINNED_PUBLICATION_CAPABILITY,
  REPOSITORY_BOUND_BRANCHES_CAPABILITY,
  REPOSITORY_EDITOR_READS_CAPABILITY,
} from "@/server/runtime/protocol";
import { expectAttachedSave, expectCutSaveLifecycle, recordFeedback } from "./helpers/popup-save";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { installUserSocketController } from "./helpers/ws-reconnect";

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
    const project = await client.e2e.seedRepositoryProject.mutate({
      accountId: seed.organizationId,
      slug: `branch-${unique}`,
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

/** One entry of a tRPC batch response, superjson-encoded. */
type BatchEntry =
  | { result: { data: ReturnType<typeof superjson.serialize> } }
  | { error: ReturnType<typeof superjson.serialize> };

interface PairScope {
  taskId: string;
  expectedCardChangeSeq: number;
  remoteId: string | null;
  draft?: { deliverable: string; remoteId?: string; baseBranch?: string };
}
interface StubInput {
  scope?: PairScope;
  branch?: string;
  ref?: string;
  expectedCardChangeSeq?: number;
}
/** A provider behind one remote: its branches, its tree, and the branches that require signed commits. */
interface StubRemote {
  name: string;
  branches: Set<string>;
  files: string[];
  signed?: Set<string>;
}

/**
 * A scoped provider read: the pair it selects (the draft's, else the asserted
 * one) and, separately, what its outer remote and branch/ref assert.
 */
interface ScopedRead {
  procedure: "project.checkBranchExists" | "project.listRepoFiles";
  remoteId: string;
  baseBranch: string;
  outer: { remoteId: string | null; branch: string | undefined };
  scope: PairScope;
}

/** JSON-RPC code and HTTP status tRPC sends for each error code the fixture answers. */
const TRPC_CODES: Record<string, { rpc: number; http: number }> = {
  BAD_REQUEST: { rpc: -32600, http: 400 },
  PRECONDITION_FAILED: { rpc: -32012, http: 412 },
  CONFLICT: { rpc: -32009, http: 409 },
  FORBIDDEN: { rpc: -32003, http: 403 },
  TIMEOUT: { rpc: -32008, http: 408 },
  INTERNAL_SERVER_ERROR: { rpc: -32603, http: 500 },
};

function rpcFailure(procedure: string, code: string, message: string): BatchEntry {
  const known = TRPC_CODES[code] ?? { rpc: -32603, http: 500 };
  return {
    error: superjson.serialize({
      message,
      code: known.rpc,
      data: { code, httpStatus: known.http, path: procedure },
    }),
  };
}

function rpcResult(data: object): BatchEntry {
  return { result: { data: superjson.serialize(data) } };
}

/**
 * Deterministic stand-ins for the provider behind each remote. Scoped branch
 * checks and file trees never reach the server (no provider is called); every
 * other procedure in the same batch does, at its own index. The remotes'
 * integration readiness is patched to ready unless `ready` says otherwise. A
 * `task.update` can be answered with a refusal instead of reaching the server.
 */
async function stubRemoteProviders(
  page: Page,
  options: {
    remotes: Map<string, StubRemote>;
    ready: () => boolean;
  },
) {
  /** Remotes whose provider currently refuses this integration's reads. */
  const denied = new Set<string>();
  const reads: ScopedRead[] = [];
  const order: string[] = [];
  /** Stubbed reads answered or cancelled by the page, in that order. */
  const settled: string[] = [];
  /** Pairs whose next answer is held: the release, and the answer once computed. */
  const held = new Map<
    string,
    { release: Promise<undefined>; answer: PromiseWithResolvers<BatchEntry> }
  >();
  /** Scripted one-off failures for a pair's next read. */
  const failures = new Map<string, { code: string; message: string }>();
  const refusals: { code: string; message: string }[] = [];
  /** Setup reads: how many reached the stub, a barrier they wait on, and whether they fail. */
  const setup = { reads: 0, gate: Promise.resolve(), refused: false };
  const scoped = (
    procedure: string,
    input: { scope?: PairScope; branch?: string; ref?: string },
  ) => {
    if (procedure !== "project.checkBranchExists" && procedure !== "project.listRepoFiles")
      return null;
    if (!input.scope) return null;
    const outer = { remoteId: input.scope.remoteId, branch: input.branch ?? input.ref };
    // Like the server: only the draft selects a pair; the outer remote and
    // branch/ref only assert it.
    const draft = input.scope.draft;
    const remoteId = draft?.remoteId ?? outer.remoteId ?? "";
    const baseBranch = ((draft ? draft.baseBranch : outer.branch) ?? "").trim();
    const read: ScopedRead = { procedure, remoteId, baseBranch, outer, scope: input.scope };
    reads.push(read);
    order.push(`${procedure}:${remoteId}:${baseBranch}`);
    return read;
  };
  /**
   * The provider's answer as it stands when the read arrives; a held read
   * delivers that same answer on release, whatever changed meanwhile.
   */
  const answer = async (read: ScopedRead): Promise<BatchEntry> => {
    const key = `${read.procedure}:${read.remoteId}:${read.baseBranch}`;
    const entry = answerNow(read);
    const hold = held.get(key);
    if (!hold) return entry;
    held.delete(key);
    hold.answer.resolve(entry);
    await hold.release;
    return entry;
  };
  const answerNow = (read: ScopedRead): BatchEntry => {
    const failure = failures.get(`${read.procedure}:${read.remoteId}:${read.baseBranch}`);
    if (failure) {
      failures.delete(`${read.procedure}:${read.remoteId}:${read.baseBranch}`);
      return rpcFailure(read.procedure, failure.code, failure.message);
    }
    // The server refuses a read whose assertions do not name the pair it selects.
    if (read.outer.remoteId !== read.remoteId || read.outer.branch?.trim() !== read.baseBranch)
      return rpcFailure(
        read.procedure,
        "CONFLICT",
        "Repository selection changed; reload and retry",
      );
    if (denied.has(read.remoteId))
      return rpcFailure(
        read.procedure,
        "BAD_REQUEST",
        "The provider refused access to the repository",
      );
    const remote = options.remotes.get(read.remoteId);
    if (!remote) return rpcFailure(read.procedure, "PRECONDITION_FAILED", "Remote unavailable");
    const identity = { remoteId: read.remoteId, baseBranch: read.baseBranch };
    // Like the server: a signing rule refuses the check, never the tree.
    if (read.procedure === "project.checkBranchExists" && remote.signed?.has(read.baseBranch))
      return rpcFailure(read.procedure, "BAD_REQUEST", signedCommitsBaseMessage(read.baseBranch));
    if (read.procedure === "project.checkBranchExists")
      return rpcResult({
        exists: remote.branches.has(read.baseBranch),
        requiresSignedCommits: false,
        ...identity,
      });
    return rpcResult({
      files: remote.files.map((path) => ({ path, type: "blob" })),
      truncated: false,
      ...identity,
    });
  };
  /** A branch check travels on its own request: answer it alone, as the server would. */
  const interceptAlone = async (route: Route, url: URL) => {
    const path = decodeURIComponent(url.pathname.split("/api/trpc/")[1] ?? "");
    const raw = url.searchParams.get("input");
    if (route.request().method() !== "GET" || path !== "project.checkBranchExists" || raw === null)
      return route.fallback();
    const read = scoped(
      path,
      superjson.deserialize<StubInput>(
        JSON.parse(raw) as Parameters<typeof superjson.deserialize>[0],
      ),
    );
    if (!read) return route.fallback();
    try {
      const entry = await answer(read);
      const status =
        "error" in entry
          ? superjson.deserialize<{ data: { httpStatus: number } }>(entry.error).data.httpStatus
          : 200;
      await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(entry) });
    } finally {
      settled.push(`${read.procedure}:${read.remoteId}:${read.baseBranch}`);
    }
  };
  const intercept = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!url.searchParams.has("batch")) return interceptAlone(route, url);
    const procedures = decodeURIComponent(url.pathname.split("/api/trpc/")[1] ?? "").split(",");
    const post = request.method() === "POST";
    const setupIndex = post ? -1 : procedures.indexOf("task.repositorySetup");
    if (setupIndex >= 0) {
      setup.reads += 1;
      await setup.gate;
    }
    const raw = post ? request.postData() : url.searchParams.get("input");
    const inputs = JSON.parse(raw ?? "{}") as Partial<
      Record<string, Parameters<typeof superjson.deserialize>[0]>
    >;
    const stubbed = new Map<number, Promise<BatchEntry>>();
    const answered: ScopedRead[] = [];
    if (setupIndex >= 0 && setup.refused)
      stubbed.set(
        setupIndex,
        Promise.resolve(rpcFailure("task.repositorySetup", "INTERNAL_SERVER_ERROR", "Read failed")),
      );
    procedures.forEach((procedure, index) => {
      const encoded = inputs[String(index)];
      const input: StubInput = encoded ? superjson.deserialize<StubInput>(encoded) : {};
      const read = post ? null : scoped(procedure, input);
      if (read) {
        stubbed.set(index, answer(read));
        answered.push(read);
      }
      if (post && procedure === "task.update" && input.expectedCardChangeSeq !== undefined) {
        order.push(`task.update:${JSON.stringify(input)}`);
        const refusal = refusals.shift();
        if (refusal)
          stubbed.set(index, Promise.resolve(rpcFailure(procedure, refusal.code, refusal.message)));
      }
    });
    const patchSetup = !options.ready() ? false : procedures.includes("task.repositorySetup");
    if (stubbed.size === 0 && !patchSetup) return route.fallback();
    const passed = procedures.flatMap((procedure, index) =>
      stubbed.has(index) ? [] : [{ procedure, index }],
    );
    const entries: BatchEntry[] = [];
    if (passed.length > 0) {
      const forward = new URL(url);
      forward.pathname = `/api/trpc/${passed.map(({ procedure }) => procedure).join(",")}`;
      const subset = JSON.stringify(
        Object.fromEntries(passed.map(({ index }, i) => [String(i), inputs[String(index)]])),
      );
      if (!post) forward.searchParams.set("input", subset);
      const response = await route.fetch({
        url: forward.href,
        ...(post ? { postData: subset } : {}),
      });
      const body = (await response.json()) as BatchEntry[];
      passed.forEach(({ procedure, index }, i) => {
        const entry = body[i];
        if (!entry) throw new Error(`Missing batch entry for ${procedure}`);
        if (procedure === "task.repositorySetup" && "result" in entry) {
          const setup = superjson.deserialize<{ remotes: { ready: boolean }[] }>(entry.result.data);
          entries[index] = rpcResult({
            ...setup,
            remotes: setup.remotes.map((remote) => ({ ...remote, ready: true })),
          });
        } else entries[index] = entry;
      });
    }
    try {
      for (const [index, entry] of stubbed) entries[index] = await entry;
      await route.fulfill({
        status: entries.some((entry) => "error" in entry) ? 207 : 200,
        contentType: "application/json",
        body: JSON.stringify(entries),
      });
    } finally {
      for (const read of answered)
        settled.push(`${read.procedure}:${read.remoteId}:${read.baseBranch}`);
    }
  };
  await page.route(/\/api\/trpc\//, async (route) => {
    try {
      await intercept(route);
    } catch (error) {
      // The page cancels a superseded read; its request is gone, not failed.
      if (
        error instanceof Error &&
        /disposed|closed|aborted|cancel|already handled/i.test(error.message)
      )
        return;
      throw error;
    }
  });
  return {
    reads,
    order,
    settled,
    checks: () => reads.filter((read) => read.procedure === "project.checkBranchExists"),
    files: () => reads.filter((read) => read.procedure === "project.listRepoFiles"),
    /**
     * Hold the next read of one pair: its answer is computed as it arrives,
     * resolves `answer`, and is delivered when `release` is called.
     */
    hold(procedure: ScopedRead["procedure"], remoteId: string, baseBranch: string) {
      const gate = Promise.withResolvers<undefined>();
      const answer = Promise.withResolvers<BatchEntry>();
      held.set(`${procedure}:${remoteId}:${baseBranch}`, { release: gate.promise, answer });
      return {
        release: () => {
          gate.resolve(undefined);
        },
        answer: answer.promise,
      };
    },
    /** Fail the next read of one pair with `code`, once. */
    failNext(
      procedure: ScopedRead["procedure"],
      remoteId: string,
      baseBranch: string,
      code: "TIMEOUT" | "INTERNAL_SERVER_ERROR" | "BAD_REQUEST",
      message: string,
    ) {
      failures.set(`${procedure}:${remoteId}:${baseBranch}`, { code, message });
    },
    refuseNextSave(code: string, message: string) {
      refusals.push({ code, message });
    },
    setupReads: () => setup.reads,
    /** Hold every setup read until the returned release is called. */
    holdSetup() {
      const gate = Promise.withResolvers<undefined>();
      setup.gate = gate.promise.then(() => undefined);
      return () => {
        setup.gate = Promise.resolve();
        gate.resolve(undefined);
      };
    },
    /** Fail every setup read, or let them through again. */
    refuseSetup(refused = true) {
      setup.refused = refused;
    },
    /** Make the provider behind a remote refuse every read, or allow them again. */
    deny(remoteId: string, refused = true) {
      if (refused) denied.add(remoteId);
      else denied.delete(remoteId);
    },
    /** Reads still in flight when the test ends are dropped, not failed. */
    dispose: () => page.unrouteAll({ behavior: "ignoreErrors" }),
  };
}

test.describe("task setup: base branch with several remotes", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let singleProjectId = "";
  let noGitProjectId = "";
  const workflowFor = new Map<string, string>();
  let workflowId = "";
  let goalWorkflowId = "";
  let originId = "";
  let anotherId = "";
  let singleOriginId = "";
  /** A project with remotes and no scalar repository URL. */
  let bareProjectId = "";
  let bareOriginId = "";
  let westId = "";
  // Long names that share a prefix: only their ends tell them apart.
  const EAST = "release-engineering-platform-mirror-eastern-region";
  const WEST = "release-engineering-platform-mirror-western-region";
  let ready = true;
  const remotes = new Map<string, StubRemote>();

  async function apiClient(page: Page) {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    return createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
  }

  async function createCodeTask(
    client: ReturnType<typeof createTrpcClient>,
    input: { projectId: string; workflowId: string; title: string; content?: string },
  ) {
    const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
    const task = await client.task.create.mutate({
      projectId: input.projectId,
      workflowId: input.workflowId,
      slug: `pair-${unique}`,
      title: input.title,
      content: input.content ?? "See [README](file://README.md) for the layout.",
      requirePlanApproval: false,
      deliverable: "code",
    });
    return task.id;
  }

  async function openSetup(page: Page, taskId: string) {
    await page.addInitScript(() => {
      const opened: string[] = [];
      Reflect.set(window, "__openedUrls", opened);
      window.open = (url?: string | URL) => {
        opened.push(String(url));
        return null;
      };
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
  }

  /** The element's text is laid out whole: inside the viewport, nothing clipped. */
  async function expectReadable(element: Locator) {
    await expect(element).toBeInViewport({ ratio: 1 });
    expect(
      await element.evaluate((node) =>
        [node, ...node.querySelectorAll("*")].every(
          (part) => part.scrollWidth <= part.clientWidth + 1,
        ),
      ),
    ).toBe(true);
  }

  /** Type ` #only` at the end of the task's content, opening the # picker. */
  async function searchOnly(page: Page) {
    const content = page.getByRole("textbox", { name: "Content", exact: true });
    await content.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" #only");
  }
  async function clearOnly(page: Page) {
    await page.keyboard.press("Escape");
    for (let left = " #only".length; left > 0; left -= 1) await page.keyboard.press("Backspace");
    await expect(page.getByRole("textbox", { name: "Content", exact: true })).toHaveText(
      "See README for the layout.",
    );
  }
  /** Two frames: effects of the last answer have run, and any read they ask for is sent. */
  const nextFrames = (page: Page) =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve();
            });
          });
        }),
    );

  async function startableRuntime(client: ReturnType<typeof createTrpcClient>, target: string) {
    const runtime = await connectFakeRuntime(client, projectBaseURL(), {
      name: "Pair runtime",
      // The role's adapter and model: Go starts only on a runtime that serves them.
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [{ id: "claude", label: "Claude", efforts: ["low", "medium", "high"] }],
        },
      ],
    });
    await client.runtimePref.set.mutate({ projectId: target, runtimeId: runtime.runtimeId });
    return runtime;
  }

  /** The page area around a Base branch value and the lines and controls under it. */
  async function rowClip(...parts: Locator[]) {
    const boxes = await Promise.all(parts.map((part) => part.boundingBox()));
    if (boxes.some((box) => !box)) throw new Error("Expected every part of the Base branch row");
    const shown = boxes.filter((box) => box !== null);
    const x = Math.max(0, Math.min(...shown.map((box) => box.x)) - 24);
    const y = Math.max(0, Math.min(...shown.map((box) => box.y)) - 16);
    return {
      x,
      y,
      width: Math.max(...shown.map((box) => box.x + box.width)) + 24 - x,
      height: Math.max(...shown.map((box) => box.y + box.height)) + 16 - y,
    };
  }

  const openedUrls = (page: Page) =>
    page.evaluate(() => Reflect.get(window, "__openedUrls") as string[]);

  test.beforeAll(async ({ request }, testInfo) => {
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-pair-${unique}@example.com`,
      password: "password12345",
      handle: `pwpair${unique.slice(0, 8)}`,
      organizationHandle: `pair-org-${unique}`,
    });
  });

  test.beforeEach(() => {
    ready = true;
  });

  test("setup: projects with two remotes and with one", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });
    const client = await apiClient(page);
    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const createProject = async (slug: string) => {
      const project = await client.projectRemotes.createForAccount.mutate({
        accountId: seed.organizationId,
        slug,
      });
      return project.id;
    };
    projectId = await createProject(`pair-${unique}`);
    singleProjectId = await createProject(`single-${unique}`);
    noGitProjectId = await createProject(`no-git-${unique}`);
    const bare = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `bare-${unique}`,
    });
    bareProjectId = bare.id;
    const attach = (target: string, name: string, repo: string, forgeRepoId: string) =>
      client.e2e.attachProjectRemote.mutate({
        projectId: target,
        name,
        repoUrl: `https://github.com/org/${repo}`,
        defaultBranch: "main",
        forgeRepoId,
      });
    originId = (await attach(projectId, "origin", "repo", "9001")).id;
    anotherId = (await attach(projectId, "another", "another", "9002")).id;
    singleOriginId = (await attach(singleProjectId, "origin", "repo", "9003")).id;
    // A project's first remote is always origin.
    bareOriginId = (await attach(bareProjectId, "origin", "bare", "9004")).id;
    const eastId = (await attach(bareProjectId, EAST, "east", "9005")).id;
    westId = (await attach(bareProjectId, WEST, "west", "9006")).id;
    for (const [id, name] of [
      [bareOriginId, "origin"],
      [eastId, EAST],
      [westId, WEST],
    ] as const)
      remotes.set(id, { name, branches: new Set(["main"]), files: [] });
    // Same branch names on both remotes, different trees.
    remotes.set(originId, {
      name: "origin",
      branches: new Set(["main", "develop", "signed"]),
      files: ["README.md", "src/origin-only.ts"],
      signed: new Set(["signed"]),
    });
    remotes.set(anotherId, {
      name: "another",
      branches: new Set(["main", "release/next"]),
      files: ["README.md", "src/another-only.ts"],
    });
    remotes.set(singleOriginId, {
      name: "origin",
      branches: new Set(["main", "develop"]),
      files: ["README.md"],
    });

    for (const target of [projectId, singleProjectId, noGitProjectId, bareProjectId]) {
      const role = await client.role.create.mutate({
        projectId: target,
        name: "Coordinator",
        description: "Task coordinator",
        systemPrompt: "Coordinate the task",
        agent: { type: "claude", model: "claude" },
      });
      if (!role) throw new Error("Failed to create role");
      const workflow = await client.workflow.create.mutate({
        projectId: target,
        name: "Default",
        coordinatorRoleId: role.id,
        roleIds: [],
      });
      if (!workflow) throw new Error("Failed to create workflow");
      workflowFor.set(target, workflow.id);
      if (target === projectId) {
        workflowId = workflow.id;
        const goal = await client.workflow.create.mutate({
          projectId: target,
          name: "Goal",
          coordinatorRoleId: role.id,
          roleIds: [],
          isGoalWorkflow: true,
        });
        if (!goal) throw new Error("Failed to create goal workflow");
        goalWorkflowId = goal.id;
      }
    }
    const setup = await client.task.repositorySetup.query({
      projectId,
      taskId: await createCodeTask(client, { projectId, workflowId, title: "Probe" }),
    });
    expect(setup).toMatchObject({ remoteId: originId, baseBranch: "main" });
    expect(setup.remotes.map(({ name, webUrl, isDefault }) => [name, webUrl, isDefault])).toEqual([
      ["another", "https://github.com/org/another", false],
      ["origin", "https://github.com/org/repo", true],
    ]);
  });

  test("switches remotes with the same branch names, and reads each remote's tree", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, { projectId, workflowId, title: "Two remotes" });
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    try {
      await openSetup(page, taskId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      await expect
        .poll(() => stub.checks().at(-1))
        .toMatchObject({
          remoteId: originId,
          baseBranch: "main",
          scope: { taskId, remoteId: originId },
        });

      // The file tree follows the saved pair.
      await searchOnly(page);
      await expect(page.getByTestId("mention-file-src/origin-only.ts")).toBeVisible();
      await expect(page.getByTestId("mention-file-src/another-only.ts")).toHaveCount(0);
      expect(stub.files().at(-1)).toMatchObject({ remoteId: originId, baseBranch: "main" });
      await clearOnly(page);

      await rest.click();
      const pair = page.getByTestId("task-setup-base-pair");
      const remote = page.getByTestId("task-setup-base-remote");
      const branch = pair.getByTestId("task-setup-base-branch");
      await expect(branch).toBeFocused();
      await expect(page.getByTestId("task-setup-base-pair-caption")).toHaveText(
        "Push and open PR against origin/main.",
      );
      await remote.click();
      await page.getByRole("option", { name: "another", exact: true }).click();
      await expect(remote).toContainText("another");
      await expect(branch).toHaveValue("main");
      // The unsaved pair is read as a draft; its outer remote and branch assert
      // that same pair, not the saved one.
      await expect
        .poll(() =>
          stub
            .checks()
            .some(
              (read) =>
                read.scope.draft?.remoteId === anotherId &&
                read.scope.draft.baseBranch === "main" &&
                read.outer.remoteId === anotherId &&
                read.outer.branch === "main",
            ),
        )
        .toBe(true);
      await branch.press("Enter");
      await expect(rest).toHaveText("another/main");
      await expect
        .poll(async () => {
          const setup = await client.task.repositorySetup.query({ projectId, taskId });
          return [setup.remoteId, setup.baseBranch];
        })
        .toEqual([anotherId, "main"]);
      // Once the setup read observes the write, the saved pair itself is checked.
      await expect
        .poll(() =>
          stub
            .checks()
            .some(
              (read) =>
                read.remoteId === anotherId &&
                read.baseBranch === "main" &&
                read.scope.remoteId === anotherId &&
                read.scope.draft === undefined,
            ),
        )
        .toBe(true);

      await searchOnly(page);
      await expect(page.getByTestId("mention-file-src/another-only.ts")).toBeVisible();
      await expect(page.getByTestId("mention-file-src/origin-only.ts")).toHaveCount(0);
      expect(stub.files().at(-1)).toMatchObject({
        remoteId: anotherId,
        baseBranch: "main",
        outer: { remoteId: anotherId, branch: "main" },
      });
      expect(stub.files().at(-1)?.scope.draft).toBeUndefined();
      await clearOnly(page);

      // Blank and whitespace are the remote's default: nothing to save.
      const saves = () => stub.order.filter((entry) => entry.startsWith("task.update:")).length;
      const before = saves();
      for (const blank of ["", "   "]) {
        await rest.click();
        await branch.fill(blank);
        await branch.press("Enter");
        await expect(rest).toHaveText("another/main");
      }
      expect(saves()).toBe(before);

      // A stale answer for a pair typed over is dropped; slashes are kept.
      const { release } = stub.hold("project.checkBranchExists", anotherId, "missing");
      await rest.click();
      await branch.fill("missing");
      await expect.poll(() => stub.checks().at(-1)?.baseBranch).toBe("missing");
      await branch.fill("release/next");
      await expect.poll(() => stub.checks().at(-1)?.baseBranch).toBe("release/next");
      expect(stub.checks().at(-1)?.scope.draft).toMatchObject({
        deliverable: "code",
        remoteId: anotherId,
        baseBranch: "release/next",
      });
      release();
      await expect
        .poll(() => stub.settled)
        .toContain(`project.checkBranchExists:${anotherId}:missing`);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => {
              resolve();
            });
          }),
      );
      await expect(page.getByTestId("task-setup-base-branch-error")).toHaveCount(0);
      await branch.press("Enter");
      await expect(rest).toHaveText("another/release/next");
      await expect
        .poll(
          async () => (await client.task.repositorySetup.query({ projectId, taskId })).baseBranch,
        )
        .toBe("release/next");

      // A refused save keeps the draft; a stale revision rereads the setup and
      // the next commit writes against the new one.
      stub.refuseNextSave("BAD_REQUEST", "Branch refused by fixture");
      await rest.click();
      await remote.click();
      await page.getByRole("option", { name: "origin", exact: true }).click();
      await branch.fill("develop");
      await branch.press("Enter");
      await expect(page.getByText("Branch refused by fixture")).toBeVisible();
      await expect(rest).toHaveText("origin/develop");
      stub.refuseNextSave("CONFLICT", "Repository selection changed; reload and retry");
      await rest.click();
      await branch.press("Enter");
      await expect
        .poll(() => stub.order.filter((entry) => entry.startsWith("task.update:")).length)
        .toBe(before + 3);
      await rest.click();
      await branch.press("Enter");
      await expect
        .poll(async () => {
          const setup = await client.task.repositorySetup.query({ projectId, taskId });
          return [setup.remoteId, setup.baseBranch];
        })
        .toEqual([originId, "develop"]);
      const writes = stub.order
        .filter((entry) => entry.startsWith("task.update:"))
        .map((entry) => JSON.parse(entry.slice("task.update:".length)) as object);
      expect(writes.at(-1)).toMatchObject({ remoteId: originId, baseBranch: "develop" });
    } finally {
      await stub.dispose();
    }
  });

  test("Go saves the open pair, checks it, then starts", async ({ page }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, { projectId, workflowId, title: "Go flush" });
    const runtime = await startableRuntime(client, projectId);
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    const gate = await gateCommandProcedure(page, "task.startTask");
    try {
      await openSetup(page, taskId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      await rest.click();
      await page.getByTestId("task-setup-base-remote").click();
      await page.getByRole("option", { name: "another", exact: true }).click();
      await page
        .getByTestId("task-setup-base-pair")
        .getByTestId("task-setup-base-branch")
        .fill("release/next");
      await page.getByTestId("task-setup-primary").click();
      await expect.poll(() => gate.calls.length).toBe(1);
      // Everything the page sent before the start: the pair's save, then its check.
      const beforeStart = [...stub.order];
      const setup = await client.task.repositorySetup.query({ projectId, taskId });
      expect([setup.remoteId, setup.baseBranch]).toEqual([anotherId, "release/next"]);
      const write = beforeStart.findIndex((entry) => entry.startsWith("task.update:"));
      const check = beforeStart.lastIndexOf(`project.checkBranchExists:${anotherId}:release/next`);
      expect(write).toBeGreaterThanOrEqual(0);
      expect(check).toBeGreaterThan(write);
      expect(stub.checks().at(-1)?.scope).toMatchObject({
        remoteId: anotherId,
        expectedCardChangeSeq: setup.cardChangeSeq,
      });
      gate.release("pass");
    } finally {
      await gate.dispose();
      await stub.dispose();
      await runtime.close();
    }
  });

  test("a goal's missing branch and a remote that is not ready hold Go back", async ({ page }) => {
    test.setTimeout(90_000);
    const client = await apiClient(page);
    // A goal is created from its seed brief.
    const goal = await client.task.createQuick.mutate({
      projectId,
      workflowId: goalWorkflowId,
      brief: "Goal base",
      kind: "goal",
      deliverable: "code",
      requirePlanApproval: false,
    });
    const goalId = goal.id;
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    try {
      await openSetup(page, goalId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      await rest.click();
      await page
        .getByTestId("task-setup-base-pair")
        .getByTestId("task-setup-base-branch")
        .fill("goal/new");
      await expect(page.getByTestId("task-setup-base-branch-error")).toHaveText(
        'Branch "goal/new" does not exist on origin.',
      );
      await expect(page.getByTestId("task-setup-primary")).toBeDisabled();
      // The typed intent is kept, and no action offers to create the branch yet.
      const baseRow = page.locator('[data-goal-base-intent="typed"]');
      await expect(baseRow).toHaveCount(1);
      await expect(baseRow.getByRole("button", { name: /create/i })).toHaveCount(0);

      // Without the readiness patch the server's own answer stands: not ready.
      ready = false;
      const taskId = await createCodeTask(client, { projectId, workflowId, title: "Not ready" });
      await openSetup(page, taskId);
      await expect(page.getByTestId("task-setup-base-branch-error")).toHaveText(
        "This repository is not ready. Check its integrations.",
        { timeout: 20_000 },
      );
      await expect(page.getByTestId("task-setup-base-branch")).toHaveText("origin/main");
      await expect(page.getByTestId("task-setup-primary")).toBeDisabled();
      const content = page.getByRole("textbox", { name: "Content", exact: true });
      await expect(content.locator("span.md-ref[data-ref-inert]")).toHaveCount(1);
      await expect(content.locator('a[href^="file:"]')).toHaveCount(0);
      expect(stub.reads.filter((read) => read.scope.taskId === taskId)).toEqual([]);
    } finally {
      await stub.dispose();
    }
  });

  test("a file reference opens on the saved remote; a locked target keeps its pair", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, { projectId, workflowId, title: "Links" });
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    try {
      await openSetup(page, taskId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      await rest.click();
      await page.getByTestId("task-setup-base-remote").click();
      await page.getByRole("option", { name: "another", exact: true }).click();
      await page
        .getByTestId("task-setup-base-pair")
        .getByTestId("task-setup-base-branch")
        .press("Enter");
      await expect(rest).toHaveText("another/main");
      const pill = page
        .getByRole("textbox", { name: "Content", exact: true })
        .locator('a.md-ref[href="file://README.md"]');
      await expect(pill).toBeVisible();
      await pill.click();
      await expect
        .poll(() => openedUrls(page))
        .toEqual(["https://github.com/org/another/blob/main/README.md"]);

      await client.e2e.setSidebarTaskSource.mutate({ projectId, taskId, source: "schedule" });
      await openSetup(page, taskId);
      await expect(page.getByTestId("task-setup-base-branch")).toHaveText("another/main", {
        timeout: 20_000,
      });
      await expect(page.getByTestId("task-setup-base-branch")).toBeDisabled();
    } finally {
      await stub.dispose();
    }
  });

  test("one remote keeps the branch-only row; no remote keeps today's row", async ({ page }) => {
    test.setTimeout(90_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, {
      projectId: singleProjectId,
      workflowId: workflowFor.get(singleProjectId) ?? "",
      title: "Single remote",
    });
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    try {
      await openSetup(page, taskId);
      const field = page.getByTestId("task-setup-base-branch");
      await expect(field).toHaveText("main", { timeout: 20_000 });
      await expect(page.getByTestId("task-setup-base-pair")).toHaveCount(0);
      await expect(page.getByTestId("task-setup-base-remote")).toHaveCount(0);
      await field.click();
      await expect(field).toHaveAttribute("placeholder", "main");
      await field.fill("develop");
      await expect
        .poll(
          async () =>
            (await client.task.repositorySetup.query({ projectId: singleProjectId, taskId }))
              .baseBranch,
        )
        .toBe("develop");
      await expect
        .poll(() =>
          stub
            .checks()
            .some((read) => read.remoteId === singleOriginId && read.baseBranch === "develop"),
        )
        .toBe(true);
      // One remote needs no picker but is still explicit on the wire.
      const write = stub.order.find((entry) => entry.startsWith("task.update:"));
      expect(write).toBeDefined();
      expect(JSON.parse(write?.slice("task.update:".length) ?? "{}")).toHaveProperty(
        "remoteId",
        singleOriginId,
      );

      // A repository-less task has no branch controls or provider reads.
      const noGitTask = await createCodeTask(client, {
        projectId: noGitProjectId,
        workflowId: workflowFor.get(noGitProjectId) ?? "",
        title: "No remote",
      });
      expect(
        await client.task.repositorySetup.query({ projectId: noGitProjectId, taskId: noGitTask }),
      ).toMatchObject({ remotes: [] });
      await openSetup(page, noGitTask);
      await expect(page.getByTestId("task-setup-base-branch")).toHaveCount(0);
      await expect(page.getByTestId("task-setup-base-pair")).toHaveCount(0);
      await expect(page.getByTestId("task-setup-base-remote")).toHaveCount(0);
      // The other task's page can still have a read on its way: only this
      // task's reads count.
      expect(stub.reads.filter((read) => read.scope.taskId === noGitTask)).toEqual([]);
    } finally {
      await stub.dispose();
    }
  });

  test("no project URL: the task's setup drives the row and Go; long names stay readable on a phone", async ({
    page,
  }, info) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, {
      projectId: bareProjectId,
      workflowId: workflowFor.get(bareProjectId) ?? "",
      title: "No project URL",
    });
    // The project was created without a repository; its view reports the
    // default remote's address, never one of its own.
    const project = await client.project.get.query({ id: bareProjectId });
    expect(project.repoUrl).toBe("https://github.com/org/bare");
    const runtime = await startableRuntime(client, bareProjectId);
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    const gate = await gateCommandProcedure(page, "task.startTask");
    try {
      await openSetup(page, taskId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      await expect
        .poll(() => stub.checks().some((read) => read.remoteId === bareOriginId))
        .toBe(true);

      await rest.click();
      const pair = page.getByTestId("task-setup-base-pair");
      await page.getByTestId("task-setup-base-remote").click();
      const options = [EAST, WEST].map((name) => page.getByRole("option", { name, exact: true }));
      for (const option of options) {
        await expect(option).toBeVisible();
        await expectReadable(option);
      }
      const shot = info.outputPath("base-pair-long-remotes-mobile.png");
      await page.screenshot({ path: shot });
      await info.attach("base-pair-long-remotes-mobile", { path: shot, contentType: "image/png" });
      await options[1]?.click();
      await pair.getByTestId("task-setup-base-branch").press("Enter");
      await expect(rest).toHaveText(`${WEST}/main`);
      await expectReadable(rest);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);

      // Go checks the selected pair through the task, then starts.
      const primary = page.getByTestId("task-setup-primary");
      await expect(primary).toBeEnabled();
      await primary.click();
      await expect.poll(() => gate.calls.length).toBe(1);
      expect(stub.checks().at(-1)).toMatchObject({
        remoteId: westId,
        baseBranch: "main",
        outer: { remoteId: westId, branch: "main" },
        scope: { taskId },
      });
      expect(stub.checks().at(-1)?.scope.draft).toBeUndefined();
      gate.release("refuse");

      // A locked pair keeps its whole value readable.
      await client.e2e.setSidebarTaskSource.mutate({
        projectId: bareProjectId,
        taskId,
        source: "schedule",
      });
      await openSetup(page, taskId);
      await expect(rest).toHaveText(`${WEST}/main`, { timeout: 20_000 });
      await expect(rest).toBeDisabled();
      await expectReadable(rest);
      const locked = info.outputPath("base-pair-long-locked-mobile.png");
      await page.screenshot({ path: locked });
      await info.attach("base-pair-long-locked-mobile", { path: locked, contentType: "image/png" });
    } finally {
      await gate.dispose();
      await stub.dispose();
      await runtime.close();
    }
  });

  test("no project URL: a first setup read that fails shows Base branch disabled with a retry", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, {
      projectId: bareProjectId,
      workflowId: workflowFor.get(bareProjectId) ?? "",
      title: "No project URL, no setup",
    });
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    stub.refuseSetup();
    try {
      await openSetup(page, taskId);
      // Nothing proves the project has no Git: the row stays, disabled, with a retry.
      const unverified = page.getByTestId("task-setup-base-branch-unverified");
      await expect(unverified).toBeVisible({ timeout: 30_000 });
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toBeDisabled();
      await expectReadable(unverified);
      await expect(page.getByTestId("task-setup-primary")).toBeDisabled();

      stub.refuseSetup(false);
      await unverified.getByRole("button", { name: "Retry" }).click();
      await expect(unverified).toHaveCount(0);
      await expect(rest).toHaveText("origin/main");
      await expect(rest).toBeEnabled();
    } finally {
      await stub.dispose();
    }
  });

  test("a tree read for the old remote never shows after a same-branch switch", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, { projectId, workflowId, title: "Held tree" });
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    try {
      await openSetup(page, taskId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      // origin's tree is asked for and held while the pair moves to another/main.
      const { release: releaseOrigin } = stub.hold("project.listRepoFiles", originId, "main");
      await searchOnly(page);
      await expect.poll(() => stub.files().some((read) => read.remoteId === originId)).toBe(true);
      await clearOnly(page);

      await rest.click();
      await page.getByTestId("task-setup-base-remote").click();
      await page.getByRole("option", { name: "another", exact: true }).click();
      await page
        .getByTestId("task-setup-base-pair")
        .getByTestId("task-setup-base-branch")
        .press("Enter");
      await expect(rest).toHaveText("another/main");
      await searchOnly(page);
      await expect(page.getByTestId("mention-file-src/another-only.ts")).toBeVisible();

      // The old answer lands while the new pair's paths are listed.
      releaseOrigin();
      await expect
        .poll(() => stub.settled.includes(`project.listRepoFiles:${originId}:main`))
        .toBe(true);
      await expect(page.getByTestId("mention-file-src/another-only.ts")).toBeVisible();
      await expect(page.getByTestId("mention-file-src/origin-only.ts")).toHaveCount(0);
      const [held] = stub.files().filter((read) => read.remoteId === originId);
      expect(held?.outer).toEqual({ remoteId: originId, branch: "main" });
      expect(stub.files().at(-1)).toMatchObject({
        remoteId: anotherId,
        outer: { remoteId: anotherId, branch: "main" },
      });
    } finally {
      await stub.dispose();
    }
  });

  test("a refused provider withdraws links and paths while open; access back restores them", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, { projectId, workflowId, title: "Refused" });
    const runtime = await startableRuntime(client, projectId);
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    const gate = await gateCommandProcedure(page, "task.startTask");
    try {
      await openSetup(page, taskId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      const content = page.getByRole("textbox", { name: "Content", exact: true });
      const live = content.locator('a.md-ref[href="file://README.md"]');
      const inert = content.locator("span.md-ref[data-ref-inert]");
      await expect(live).toBeVisible();
      await searchOnly(page);
      await expect(page.getByTestId("mention-file-src/origin-only.ts")).toBeVisible();
      await clearOnly(page);

      // The provider starts refusing; Go's fresh check finds out.
      stub.deny(originId);
      const primary = page.getByTestId("task-setup-primary");
      await primary.click();
      await expect(page.getByTestId("task-setup-base-branch-error")).toBeVisible();
      await expect(primary).toBeDisabled();
      await expect(inert).toHaveCount(1);
      await expect(live).toHaveCount(0);
      // The paths listed before the refusal are gone; the picker asks again.
      const treesBefore = stub.files().length;
      await searchOnly(page);
      await expect.poll(() => stub.files().length).toBeGreaterThan(treesBefore);
      await expect(page.getByTestId("mention-file-src/origin-only.ts")).toHaveCount(0);
      await clearOnly(page);
      expect(gate.calls).toEqual([]);

      // Access is back: the next tree read restores links, paths and Go.
      stub.deny(originId, false);
      await searchOnly(page);
      await expect(page.getByTestId("mention-file-src/origin-only.ts")).toBeVisible();
      await clearOnly(page);
      await expect(live).toBeVisible();
      await expect(page.getByTestId("task-setup-base-branch-error")).toHaveCount(0);
      await expect(primary).toBeEnabled();
      expect(
        stub.reads.every(
          (read) =>
            read.outer.remoteId === read.remoteId && read.outer.branch?.trim() === read.baseBranch,
        ),
      ).toBe(true);
    } finally {
      await gate.dispose();
      await stub.dispose();
      await runtime.close();
    }
  });

  test("a signed-commit rule holds Go back; links and the open picker stay, read once", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, { projectId, workflowId, title: "Signed" });
    const runtime = await startableRuntime(client, projectId);
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    try {
      await openSetup(page, taskId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      const primary = page.getByTestId("task-setup-primary");
      await expect(primary).toBeEnabled();
      await rest.click();
      const branch = page.getByTestId("task-setup-base-pair").getByTestId("task-setup-base-branch");
      await branch.fill("signed");
      await branch.press("Enter");
      await expect(rest).toHaveText("origin/signed");
      await expect(page.getByTestId("task-setup-base-branch-error")).toHaveText(
        signedCommitsBaseMessage("signed"),
      );
      await expect(primary).toBeDisabled();
      const content = page.getByRole("textbox", { name: "Content", exact: true });
      const live = content.locator('a.md-ref[href="file://README.md"]');
      await expect(live).toBeVisible();

      // The picker stays open on the listed tree; nothing asks again.
      await searchOnly(page);
      const listed = page.getByTestId("mention-file-src/origin-only.ts");
      await expect(listed).toBeVisible();
      const signedReads = () => ({
        trees: stub.files().filter((read) => read.baseBranch === "signed").length,
        checks: stub
          .checks()
          .filter((read) => read.baseBranch === "signed" && read.scope.draft === undefined).length,
      });
      await nextFrames(page);
      const settled = signedReads();
      // A policy is an answer, not a failure: the saved pair is checked once
      // and its tree listed once.
      expect(settled).toEqual({ trees: 1, checks: 1 });
      await nextFrames(page);
      await expect(listed).toBeVisible();
      expect(signedReads()).toEqual(settled);
      await clearOnly(page);
      await expect(live).toBeVisible();
      await expect(primary).toBeDisabled();
    } finally {
      await stub.dispose();
      await runtime.close();
    }
  });

  test("a refusal and an older listing delivered together still deny the pair", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, { projectId, workflowId, title: "Together" });
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    // The page's first branch check is held; it finds the branch.
    const heldCheck = stub.hold("project.checkBranchExists", originId, "main");
    try {
      await openSetup(page, taskId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      expect(await heldCheck.answer).toHaveProperty("result");
      // The provider refuses the tree, asked after the check; it is held too.
      stub.deny(originId);
      const heldTree = stub.hold("project.listRepoFiles", originId, "main");
      await searchOnly(page);
      expect(await heldTree.answer).toHaveProperty("error");
      await clearOnly(page);
      // Both answers are released at once.
      heldTree.release();
      heldCheck.release();
      await expect
        .poll(() =>
          ["project.checkBranchExists", "project.listRepoFiles"].every((procedure) =>
            stub.settled.includes(`${procedure}:${originId}:main`),
          ),
        )
        .toBe(true);
      await nextFrames(page);
      const content = page.getByRole("textbox", { name: "Content", exact: true });
      await expect(content.locator("span.md-ref[data-ref-inert]")).toHaveCount(1);
      await expect(content.locator('a.md-ref[href="file://README.md"]')).toHaveCount(0);
      await expect(page.getByTestId("task-setup-primary")).toBeDisabled();
      await expect(page.getByTestId("task-setup-base-branch-error")).toHaveText(
        "The provider refused access to the repository",
      );
    } finally {
      stub.deny(originId, false);
      await stub.dispose();
    }
  });

  test("# reads a tree a refusal outdated once per opening, inside its stale time, after it and on a timeout", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, { projectId, workflowId, title: "Reopened" });
    const runtime = await startableRuntime(client, projectId);
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    const gate = await gateCommandProcedure(page, "task.startTask");
    await page.clock.install({ time: new Date() });
    try {
      await openSetup(page, taskId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      const listed = page.getByTestId("mention-file-src/origin-only.ts");
      await searchOnly(page);
      await expect(listed).toBeVisible();
      const listedAt = await page.evaluate(() => Date.now());
      await clearOnly(page);

      // Go's check is refused: the cached tree was listed before the refusal.
      stub.deny(originId);
      const primary = page.getByTestId("task-setup-primary");
      await primary.click();
      await expect(primary).toBeDisabled();
      /** Open #, wait for its one tree read to settle, and check nothing more is asked. */
      const reopen = async () => {
        const trees = stub.files().length;
        await searchOnly(page);
        await expect.poll(() => stub.files().length).toBe(trees + 1);
        await expect
          .poll(() => stub.settled.filter((entry) => entry.startsWith("project.listRepoFiles")))
          .toHaveLength(trees + 1);
        await nextFrames(page);
        expect(stub.files()).toHaveLength(trees + 1);
      };
      // Inside the tree's stale time: the query would not read it by itself.
      await reopen();
      expect((await page.evaluate(() => Date.now())) - listedAt).toBeLessThan(10_000);
      await expect(listed).toHaveCount(0);
      await clearOnly(page);
      // Refused again on the next opening: one read, nothing listed.
      await reopen();
      await expect(listed).toHaveCount(0);
      await clearOnly(page);
      // Past its stale time the query reads it on opening; that is the one read.
      await page.clock.fastForward(11_000);
      await reopen();
      await expect(listed).toHaveCount(0);
      await clearOnly(page);
      // A transient failure is the opening's one read too: the failure shows
      // at once, with no retry pending, and nothing is asked until # opens anew.
      stub.deny(originId, false);
      stub.failNext("project.listRepoFiles", originId, "main", "TIMEOUT", "Provider timed out");
      const timedOut = stub.files().length + 1;
      await reopen();
      await expect(page.getByText("Could not load repository files")).toBeVisible();
      await page.clock.fastForward(2_000);
      await nextFrames(page);
      expect(stub.files()).toHaveLength(timedOut);
      await expect(listed).toHaveCount(0);
      await clearOnly(page);
      // Closed with Escape while that read is out: it is still the opening's
      // one request when it times out, and nothing more is asked until # opens.
      stub.failNext("project.listRepoFiles", originId, "main", "TIMEOUT", "Provider timed out");
      const heldTree = stub.hold("project.listRepoFiles", originId, "main");
      const asked = stub.files().length + 1;
      await searchOnly(page);
      await expect.poll(() => stub.files().length).toBe(asked);
      await clearOnly(page);
      heldTree.release();
      expect(await heldTree.answer).toHaveProperty("error");
      await expect
        .poll(() => stub.settled.filter((entry) => entry.startsWith("project.listRepoFiles")))
        .toHaveLength(asked);
      await page.clock.fastForward(2_000);
      await nextFrames(page);
      expect(stub.files()).toHaveLength(asked);
      await reopen();
      await expect(listed).toBeVisible();
      await clearOnly(page);
      expect(gate.calls).toEqual([]);
    } finally {
      stub.deny(originId, false);
      await gate.dispose();
      await stub.dispose();
      await runtime.close();
    }
  });

  test("one remote: a draft held through a failed setup read is written only on Enter", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, {
      projectId: singleProjectId,
      workflowId: workflowFor.get(singleProjectId) ?? "",
      title: "Held draft",
    });
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    const saves = countTaskUpdateCalls(page);
    await page.clock.install({ time: new Date() });
    try {
      await openSetup(page, taskId);
      const field = page.getByTestId("task-setup-base-branch");
      await expect(field).toHaveText("main", { timeout: 20_000 });
      const unverified = page.getByTestId("task-setup-base-branch-unverified");
      const retry = unverified.getByRole("button", { name: "Retry" });
      /**
       * Type `value` with the page's timers stopped, then change the project:
       * its signal holds the setup before the autosave debounce can run, and
       * the setup read it asks for fails.
       */
      const holdDraft = async (value: string) => {
        await field.click();
        await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
        await field.fill(value);
        stub.refuseSetup();
        await client.project.update.mutate({ id: singleProjectId, description: `Held ${value}` });
        await expect(field).toHaveAttribute("aria-disabled", "true");
        await page.clock.resume();
        await expect(unverified).toBeVisible({ timeout: 30_000 });
        await expect(field).toHaveValue(value);
        await expect(field).toBeFocused();
        stub.refuseSetup(false);
      };

      await holdDraft("develop");
      // Tab reaches Retry with the input still open; Enter reads again.
      await page.keyboard.press("Tab");
      await expect(retry).toBeFocused();
      await expect(field).toHaveValue("develop");
      const release = stub.holdSetup();
      await page.keyboard.press("Enter");
      await expect(retry).toHaveAttribute("aria-disabled", "true");
      await expect(retry).toBeFocused();
      await expect(field).toHaveAttribute("aria-disabled", "true");
      release();
      await expect(unverified).toHaveCount(0);
      await expect(field).toBeFocused();
      await expect(field).not.toHaveAttribute("aria-disabled");
      await nextFrames(page);
      expect(saves.count()).toBe(0);
      // Escape drops the draft held back during recovery, unwritten.
      await page.keyboard.press("Escape");
      await expect(field).toHaveText("main");
      await nextFrames(page);
      expect(saves.count()).toBe(0);

      // A second held draft, recovered by a pointer Retry, saves on Enter.
      await holdDraft("develop");
      await retry.click();
      await expect(unverified).toHaveCount(0);
      await expect(field).toBeFocused();
      await nextFrames(page);
      expect(saves.count()).toBe(0);
      await page.keyboard.press("Enter");
      await expect
        .poll(
          async () =>
            (await client.task.repositorySetup.query({ projectId: singleProjectId, taskId }))
              .baseBranch,
        )
        .toBe("develop");
      expect(saves.count()).toBe(1);
    } finally {
      saves.dispose();
      await stub.dispose();
    }
  });

  test("a missing-branch answer asked before a refusal blocks nothing once access is back", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, { projectId, workflowId, title: "Created" });
    const runtime = await startableRuntime(client, projectId);
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    const origin = remotes.get(originId);
    if (!origin) throw new Error("Missing origin remote");
    origin.branches.delete("main");
    // The page's first check is held; it finds no branch.
    const heldCheck = stub.hold("project.checkBranchExists", originId, "main");
    try {
      await openSetup(page, taskId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      const answer = await heldCheck.answer;
      expect("result" in answer && superjson.deserialize(answer.result.data)).toMatchObject({
        exists: false,
      });
      stub.deny(originId);
      await searchOnly(page);
      await expect
        .poll(() => stub.settled.includes(`project.listRepoFiles:${originId}:main`))
        .toBe(true);
      await clearOnly(page);
      const error = page.getByTestId("task-setup-base-branch-error");
      await expect(error).toHaveText("The provider refused access to the repository");
      heldCheck.release();
      await expect
        .poll(() => stub.settled.includes(`project.checkBranchExists:${originId}:main`))
        .toBe(true);
      await nextFrames(page);
      await expect(error).toHaveText("The provider refused access to the repository");
      // The branch is created and access restored; # lists the tree again.
      origin.branches.add("main");
      stub.deny(originId, false);
      const checks = stub.checks().length;
      await searchOnly(page);
      await expect(page.getByTestId("mention-file-src/origin-only.ts")).toBeVisible();
      await clearOnly(page);
      await expect(error).toHaveCount(0);
      await expect(page.getByTestId("task-setup-primary")).toBeEnabled();
      await nextFrames(page);
      expect(stub.checks()).toHaveLength(checks + 1);
      await expect(rest).not.toHaveAttribute("aria-invalid", "true");
    } finally {
      origin.branches.add("main");
      stub.deny(originId, false);
      await stub.dispose();
      await runtime.close();
    }
  });

  test("Go reads its missing-branch answer again after a refusal and a recovery came first, then starts", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, { projectId, workflowId, title: "Late answer" });
    const runtime = await startableRuntime(client, projectId);
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    const gate = await gateCommandProcedure(page, "task.startTask");
    const origin = remotes.get(originId);
    if (!origin) throw new Error("Missing origin remote");
    const settledTrees = () =>
      stub.settled.filter((entry) => entry === `project.listRepoFiles:${originId}:main`).length;
    try {
      await openSetup(page, taskId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      await expect
        .poll(() => stub.settled.includes(`project.checkBranchExists:${originId}:main`))
        .toBe(true);
      const primary = page.getByTestId("task-setup-primary");
      await expect(primary).toBeEnabled();

      // Go's check finds no branch; its answer is held.
      origin.branches.delete("main");
      const goCheck = stub.hold("project.checkBranchExists", originId, "main");
      await primary.click();
      const answer = await goCheck.answer;
      expect("result" in answer && superjson.deserialize(answer.result.data)).toMatchObject({
        exists: false,
      });
      // Meanwhile # is refused...
      stub.deny(originId);
      const refusedAt = settledTrees();
      await searchOnly(page);
      await expect.poll(settledTrees).toBe(refusedAt + 1);
      await clearOnly(page);
      const error = page.getByTestId("task-setup-base-branch-error");
      await expect(error).toHaveText("The provider refused access to the repository");
      // ...then the branch is created and access is back: # lists the tree.
      origin.branches.add("main");
      stub.deny(originId, false);
      await searchOnly(page);
      await expect(page.getByTestId("mention-file-src/origin-only.ts")).toBeVisible();
      await clearOnly(page);
      await expect(error).toHaveCount(0);

      // Go's old answer arrives: it says nothing now, so Go checks again and
      // starts once, with no missing-branch stop.
      const checks = stub.checks().length;
      goCheck.release();
      await expect.poll(() => gate.calls.length).toBe(1);
      expect(stub.checks().length).toBeGreaterThan(checks);
      expect(stub.checks().at(-1)).toMatchObject({ remoteId: originId, baseBranch: "main" });
      await expect(page.getByText('Branch "main" does not exist on origin.')).toHaveCount(0);
      await expect(error).toHaveCount(0);
      gate.release("refuse");
      await nextFrames(page);
      expect(gate.calls).toHaveLength(1);
    } finally {
      origin.branches.add("main");
      stub.deny(originId, false);
      await gate.dispose();
      await stub.dispose();
      await runtime.close();
    }
  });

  test("a one-off failure of Go's check is advice: Retry clears it and Go starts", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const taskId = await createCodeTask(client, { projectId, workflowId, title: "Transient" });
    const runtime = await startableRuntime(client, projectId);
    const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
    const gate = await gateCommandProcedure(page, "task.startTask");
    try {
      await openSetup(page, taskId);
      const rest = page.getByTestId("task-setup-base-branch");
      await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
      const live = page
        .getByRole("textbox", { name: "Content", exact: true })
        .locator('a.md-ref[href="file://README.md"]');
      await expect(live).toBeVisible();
      await expect
        .poll(() => stub.settled.includes(`project.checkBranchExists:${originId}:main`))
        .toBe(true);
      stub.failNext(
        "project.checkBranchExists",
        originId,
        "main",
        "INTERNAL_SERVER_ERROR",
        "The provider failed",
      );
      const primary = page.getByTestId("task-setup-primary");
      await primary.click();
      const error = page.getByTestId("task-setup-base-branch-error");
      await expect(error).toHaveText("The provider failed");
      await expect(primary).toBeEnabled();
      await expect(live).toBeVisible();
      expect(gate.calls).toEqual([]);
      await page.getByTestId("task-setup-base-branch-retry").click();
      await expect(error).toHaveCount(0);
      await primary.click();
      await expect.poll(() => gate.calls.length).toBe(1);
      gate.release("refuse");
    } finally {
      await gate.dispose();
      await stub.dispose();
      await runtime.close();
    }
  });

  for (const viewport of [
    { name: "desktop", width: 1280, height: 800 },
    { name: "mobile", width: 390, height: 844 },
  ] as const) {
    test(`a refusal drops a tree asked for before it (${viewport.name})`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const client = await apiClient(page);
      const taskId = await createCodeTask(client, {
        projectId,
        workflowId,
        title: `Old tree ${viewport.name}`,
      });
      const runtime = await startableRuntime(client, projectId);
      const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
      const gate = await gateCommandProcedure(page, "task.startTask");
      try {
        await openSetup(page, taskId);
        const rest = page.getByTestId("task-setup-base-branch");
        await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
        const content = page.getByRole("textbox", { name: "Content", exact: true });
        const live = content.locator('a.md-ref[href="file://README.md"]');
        const inert = content.locator("span.md-ref[data-ref-inert]");
        const listed = page.getByTestId("mention-file-src/origin-only.ts");
        const primary = page.getByTestId("task-setup-primary");
        await expect(live).toBeVisible();
        await expect(primary).toBeEnabled();

        // The first # asks for origin's tree; its answer, a listing, is held.
        const heldTree = stub.hold("project.listRepoFiles", originId, "main");
        const trees = stub.files().length;
        await searchOnly(page);
        await expect.poll(() => stub.files().length).toBe(trees + 1);
        expect(await heldTree.answer).toHaveProperty("result");
        await clearOnly(page);
        // The provider starts refusing, and Go's fresh check finds out.
        stub.deny(originId);
        await primary.click();
        await expect(page.getByTestId("task-setup-base-branch-error")).toBeVisible();
        await expect(primary).toBeDisabled();
        await expect(inert).toHaveCount(1);
        // The tree asked for before the refusal lands late and grants nothing.
        heldTree.release();
        await expect
          .poll(() => stub.settled.includes(`project.listRepoFiles:${originId}:main`))
          .toBe(true);
        await nextFrames(page);
        await expect(inert).toHaveCount(1);
        await expect(live).toHaveCount(0);
        await expect(primary).toBeDisabled();
        // The picker asks again, and is refused.
        await searchOnly(page);
        await expect.poll(() => stub.files().length).toBe(trees + 2);
        await expect(listed).toHaveCount(0);
        await clearOnly(page);
        expect(gate.calls).toEqual([]);

        // Access is back: a fresh tree restores the paths, the links and Go.
        stub.deny(originId, false);
        await searchOnly(page);
        await expect(listed).toBeVisible();
        await clearOnly(page);
        await expect(live).toBeVisible();
        await expect(primary).toBeEnabled();
      } finally {
        await gate.dispose();
        await stub.dispose();
        await runtime.close();
      }
    });

    test(`a refusal drops a branch check asked for before it (${viewport.name})`, async ({
      page,
    }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const client = await apiClient(page);
      const taskId = await createCodeTask(client, {
        projectId,
        workflowId,
        title: `Old check ${viewport.name}`,
      });
      const runtime = await startableRuntime(client, projectId);
      const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
      // The page's first branch check is held.
      const heldCheck = stub.hold("project.checkBranchExists", originId, "main");
      try {
        await openSetup(page, taskId);
        const rest = page.getByTestId("task-setup-base-branch");
        await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
        await expect.poll(() => stub.checks().length).toBeGreaterThan(0);
        // The held answer says the branch exists.
        expect(await heldCheck.answer).toHaveProperty("result");
        const content = page.getByRole("textbox", { name: "Content", exact: true });
        const live = content.locator('a.md-ref[href="file://README.md"]');
        const inert = content.locator("span.md-ref[data-ref-inert]");
        const listed = page.getByTestId("mention-file-src/origin-only.ts");
        const primary = page.getByTestId("task-setup-primary");

        // The provider refuses the tree while the check is still held.
        stub.deny(originId);
        const trees = stub.files().length;
        await searchOnly(page);
        await expect.poll(() => stub.files().length).toBe(trees + 1);
        await expect(listed).toHaveCount(0);
        await clearOnly(page);
        await expect(page.getByTestId("task-setup-base-branch-error")).toBeVisible();
        await expect(primary).toBeDisabled();
        await expect(inert).toHaveCount(1);
        // The check asked for before the refusal lands late and grants nothing.
        heldCheck.release();
        await expect
          .poll(() => stub.settled.includes(`project.checkBranchExists:${originId}:main`))
          .toBe(true);
        await nextFrames(page);
        await expect(inert).toHaveCount(1);
        await expect(live).toHaveCount(0);
        await expect(primary).toBeDisabled();

        // Access is back: a fresh tree restores everything, and the branch is
        // checked once more.
        const checks = stub.checks().length;
        stub.deny(originId, false);
        await searchOnly(page);
        await expect(listed).toBeVisible();
        await clearOnly(page);
        await expect(live).toBeVisible();
        await expect(primary).toBeEnabled();
        await nextFrames(page);
        expect(stub.checks()).toHaveLength(checks + 1);
      } finally {
        await stub.dispose();
        await runtime.close();
      }
    });

    test(`a reconnect and a failed setup read keep the open pair, its draft and focus; Escape discards it (${viewport.name})`, async ({
      page,
    }, info) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const client = await apiClient(page);
      const taskId = await createCodeTask(client, {
        projectId,
        workflowId,
        title: `Reconnect ${viewport.name}`,
      });
      const runtime = await startableRuntime(client, projectId);
      const socket = await installUserSocketController(page);
      const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
      const gate = await gateCommandProcedure(page, "task.startTask");
      const saves = countTaskUpdateCalls(page);
      try {
        await openSetup(page, taskId);
        const rest = page.getByTestId("task-setup-base-branch");
        await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
        await rest.click();
        const pair = page.getByTestId("task-setup-base-pair");
        const remote = page.getByTestId("task-setup-base-remote");
        const branch = pair.getByTestId("task-setup-base-branch");
        await remote.click();
        await page.getByRole("option", { name: "another", exact: true }).click();
        await branch.fill("release/next");
        await expect(branch).toBeFocused();
        const unchanged = async () => {
          await expect(pair).toBeVisible();
          await expect(remote).toContainText("another");
          await expect(branch).toHaveValue("release/next");
          await expect(branch).toBeFocused();
        };

        // A reconnect resets the setup; the read that replaces it is held.
        const release = stub.holdSetup();
        const before = stub.setupReads();
        await socket.disconnect();
        await expect.poll(() => stub.setupReads()).toBeGreaterThan(before);
        await unchanged();
        release();
        await socket.waitForAutoReconnect();
        await unchanged();

        // The next replacement read fails: the editor is held, not closed.
        stub.refuseSetup();
        await socket.disconnect();
        const unverified = page.getByTestId("task-setup-base-branch-unverified");
        const retry = unverified.getByRole("button", { name: "Retry" });
        await expect(unverified).toBeVisible({ timeout: 30_000 });
        await unchanged();
        await expect(branch).toHaveAttribute("aria-disabled", "true");
        await page.keyboard.type("x");
        await expect(branch).toHaveValue("release/next");
        // Tab reaches Retry with the pair still open; Enter reads again, held.
        await page.keyboard.press("Tab");
        await expect(retry).toBeFocused();
        await expect(pair).toBeVisible();
        stub.refuseSetup(false);
        const releaseRetry = stub.holdSetup();
        await page.keyboard.press("Enter");
        await expect(retry).toHaveAttribute("aria-disabled", "true");
        await expect(retry).toBeFocused();
        await expect(unverified).toBeVisible();
        await expect(branch).toHaveAttribute("aria-disabled", "true");
        await expect(branch).toHaveValue("release/next");
        const heldShot = info.outputPath(`base-pair-held-retry-${viewport.name}.png`);
        await page.screenshot({ path: heldShot, clip: await rowClip(pair, unverified, retry) });
        await info.attach(`base-pair-held-retry-${viewport.name}`, {
          path: heldShot,
          contentType: "image/png",
        });
        expect(saves.count()).toBe(0);
        releaseRetry();
        // The read succeeded: focus goes back to the branch, editable, unwritten.
        await expect(unverified).toHaveCount(0);
        await unchanged();
        await expect(branch).not.toHaveAttribute("aria-disabled");
        await nextFrames(page);
        expect(saves.count()).toBe(0);
        // Tab away without an edit: the group closes on the draft, unwritten.
        await page.keyboard.press("Tab");
        await expect(rest).toHaveText("another/release/next");
        await nextFrames(page);
        expect(saves.count()).toBe(0);
        // Reopened, Escape discards it: the saved pair is back, and Go
        // checks and starts on it without writing the draft.
        await rest.click();
        await expect(branch).toHaveValue("release/next");
        await branch.press("Escape");
        await expect(rest).toHaveText("origin/main");
        await expect(rest).toBeFocused();
        const primary = page.getByTestId("task-setup-primary");
        await expect(primary).toBeEnabled();
        await primary.click();
        await expect.poll(() => gate.calls.length).toBe(1);
        expect(stub.checks().at(-1)).toMatchObject({
          remoteId: originId,
          baseBranch: "main",
          outer: { remoteId: originId, branch: "main" },
        });
        expect(stub.checks().at(-1)?.scope.draft).toBeUndefined();
        gate.release("refuse");
        expect(saves.count()).toBe(0);
        const saved = await client.task.repositorySetup.query({ projectId, taskId });
        expect([saved.remoteId, saved.baseBranch]).toEqual([originId, "main"]);

        // A second failure, recovered by a pointer Retry: focus stays in the
        // editor, and only Enter writes.
        await expect(primary).toBeEnabled();
        await rest.click();
        await remote.click();
        await page.getByRole("option", { name: "another", exact: true }).click();
        await branch.fill("release/next");
        stub.refuseSetup();
        await socket.disconnect();
        await expect(unverified).toBeVisible({ timeout: 30_000 });
        stub.refuseSetup(false);
        const releasePointer = stub.holdSetup();
        await retry.click();
        await expect(retry).toHaveAttribute("aria-disabled", "true");
        await expect(unverified).toBeVisible();
        await expect(branch).toBeFocused();
        releasePointer();
        await expect(unverified).toHaveCount(0);
        await expect(branch).toBeFocused();
        await expect(branch).toHaveValue("release/next");
        await nextFrames(page);
        expect(saves.count()).toBe(0);
        await branch.press("Enter");
        await expect(rest).toHaveText("another/release/next");
        await expect
          .poll(async () => {
            const setup = await client.task.repositorySetup.query({ projectId, taskId });
            return [setup.remoteId, setup.baseBranch];
          })
          .toEqual([anotherId, "release/next"]);
        expect(saves.count()).toBe(1);
      } finally {
        saves.dispose();
        await gate.dispose();
        await stub.dispose();
        await runtime.close();
      }
    });

    test(`a refusal during Go's check holds the start back through a timeout (${viewport.name})`, async ({
      page,
    }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const client = await apiClient(page);
      const taskId = await createCodeTask(client, {
        projectId,
        workflowId,
        title: `Go refusal ${viewport.name}`,
      });
      const runtime = await startableRuntime(client, projectId);
      const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
      const gate = await gateCommandProcedure(page, "task.startTask");
      try {
        await openSetup(page, taskId);
        const rest = page.getByTestId("task-setup-base-branch");
        await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
        const primary = page.getByTestId("task-setup-primary");
        await expect(primary).toBeEnabled();
        await expect
          .poll(() => stub.settled.includes(`project.checkBranchExists:${originId}:main`))
          .toBe(true);
        // Go's check is held, and will time out.
        stub.failNext(
          "project.checkBranchExists",
          originId,
          "main",
          "TIMEOUT",
          "The provider did not answer in time",
        );
        const goCheck = stub.hold("project.checkBranchExists", originId, "main");
        await primary.click();
        expect(await goCheck.answer).toHaveProperty("error");
        // Meanwhile the tree is refused.
        stub.deny(originId);
        await searchOnly(page);
        await expect
          .poll(() => stub.settled.includes(`project.listRepoFiles:${originId}:main`))
          .toBe(true);
        await clearOnly(page);
        const error = page.getByTestId("task-setup-base-branch-error");
        await expect(error).toHaveText("The provider refused access to the repository");
        goCheck.release();
        await expect
          .poll(() => stub.settled.filter((entry) => entry.startsWith("project.checkBranchExists")))
          .toContain(`project.checkBranchExists:${originId}:main`);
        await expect(primary).toBeDisabled();
        await expect(error).toHaveText("The provider refused access to the repository");
        await nextFrames(page);
        expect(gate.calls).toEqual([]);
      } finally {
        stub.deny(originId, false);
        await gate.dispose();
        await stub.dispose();
        await runtime.close();
      }
    });

    test(`a refused check is read again once, then by its Retry (${viewport.name})`, async ({
      page,
    }, info) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const client = await apiClient(page);
      const taskId = await createCodeTask(client, {
        projectId,
        workflowId,
        title: `Check retry ${viewport.name}`,
      });
      const runtime = await startableRuntime(client, projectId);
      const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
      const gate = await gateCommandProcedure(page, "task.startTask");
      stub.deny(originId);
      try {
        await openSetup(page, taskId);
        const rest = page.getByTestId("task-setup-base-branch");
        await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
        const error = page.getByTestId("task-setup-base-branch-error");
        const checkRetry = page.getByTestId("task-setup-base-branch-retry");
        const primary = page.getByTestId("task-setup-primary");
        const content = page.getByRole("textbox", { name: "Content", exact: true });
        const live = content.locator('a.md-ref[href="file://README.md"]');
        const listed = page.getByTestId("mention-file-src/origin-only.ts");
        const refusal = "The provider refused access to the repository";
        await expect(error).toHaveText(refusal);
        await expect(checkRetry).toBeVisible();
        await expect(primary).toBeDisabled();
        const shot = info.outputPath(`base-branch-check-retry-${viewport.name}.png`);
        await page.screenshot({ path: shot, clip: await rowClip(rest, error, checkRetry) });
        await info.attach(`base-branch-check-retry-${viewport.name}`, {
          path: shot,
          contentType: "image/png",
        });
        const checks = stub.checks().length;

        // The tree grants: the check is read again once, and refused again.
        stub.deny(originId, false);
        stub.failNext("project.checkBranchExists", originId, "main", "BAD_REQUEST", refusal);
        await searchOnly(page);
        await expect.poll(() => stub.checks().length).toBe(checks + 1);
        await clearOnly(page);
        await expect(primary).toBeDisabled();
        // The tree grants again: no further check.
        await searchOnly(page);
        await expect(listed).toBeVisible();
        await clearOnly(page);
        await nextFrames(page);
        expect(stub.checks()).toHaveLength(checks + 1);
        await expect(error).toHaveText(refusal);
        await expect(primary).toBeDisabled();

        // Keyboard Retry, its read held: the line stays until it settles.
        const held = stub.hold("project.checkBranchExists", originId, "main");
        await checkRetry.focus();
        await page.keyboard.press("Enter");
        await expect(checkRetry).toHaveAttribute("aria-disabled", "true");
        await expect(checkRetry).toBeFocused();
        await expect(error).toHaveText(refusal);
        held.release();
        await expect(checkRetry).toHaveCount(0);
        await expect(primary).toBeEnabled();
        await expect(live).toBeVisible();
        await expect(rest).toBeFocused();

        // Go's check is refused; this time focus moves on while Retry reads.
        stub.deny(originId);
        await primary.click();
        await expect(error).toHaveText(refusal);
        await expect(primary).toBeDisabled();
        stub.deny(originId, false);
        const again = stub.hold("project.checkBranchExists", originId, "main");
        await checkRetry.focus();
        await page.keyboard.press("Enter");
        await expect(checkRetry).toHaveAttribute("aria-disabled", "true");
        await page.keyboard.press("Tab");
        await expect(checkRetry).not.toBeFocused();
        const moved = await page.evaluate(() => document.activeElement?.outerHTML ?? null);
        again.release();
        await expect(checkRetry).toHaveCount(0);
        await expect(primary).toBeEnabled();
        expect(await page.evaluate(() => document.activeElement?.outerHTML ?? null)).toBe(moved);
        await expect(rest).not.toBeFocused();
        expect(gate.calls).toEqual([]);
      } finally {
        stub.deny(originId, false);
        await gate.dispose();
        await stub.dispose();
        await runtime.close();
      }
    });
  }

  for (const viewport of [
    { name: "desktop", width: 1280, height: 800 },
    { name: "mobile", width: 390, height: 844 },
  ] as const) {
    test(`keyboard: open, pick, cancel and commit the pair (${viewport.name})`, async ({
      page,
    }, info) => {
      test.setTimeout(90_000);
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const client = await apiClient(page);
      const taskId = await createCodeTask(client, {
        projectId,
        workflowId,
        title: `Keyboard ${viewport.name}`,
      });
      const stub = await stubRemoteProviders(page, { remotes, ready: () => ready });
      try {
        await openSetup(page, taskId);
        const rest = page.getByTestId("task-setup-base-branch");
        await expect(rest).toHaveText("origin/main", { timeout: 20_000 });
        await rest.focus();
        await page.keyboard.press("Enter");
        const pair = page.getByTestId("task-setup-base-pair");
        const branch = pair.getByTestId("task-setup-base-branch");
        const remote = page.getByTestId("task-setup-base-remote");
        await expect(branch).toBeFocused();
        await page.keyboard.press("Shift+Tab");
        await expect(remote).toBeFocused();
        await page.keyboard.press("ArrowDown");
        const option = page.getByRole("option", { name: "another", exact: true });
        await expect(option).toBeVisible();
        // Options are listed by name; the open list starts on the selected origin.
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("Enter");
        await expect(remote).toContainText("another");
        // The picker hands focus back to its trigger as it closes.
        await expect(option).toHaveCount(0);
        await expect(remote).toBeFocused();
        await expect(pair).toBeVisible();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
        const preview = page.getByTestId("task-setup-base-pair-caption");
        await expect(preview).toHaveText("Push and open PR against another/main.");
        const controls = await pair.boundingBox();
        const previewBox = await preview.boundingBox();
        if (!controls || !previewBox) throw new Error("Expected both controls and preview");
        expect(previewBox.y).toBeGreaterThanOrEqual(controls.y + controls.height);
        const shot = info.outputPath(`base-pair-editing-${viewport.name}.png`);
        await pair.locator("..").screenshot({ path: shot });
        await info.attach(`base-pair-editing-${viewport.name}`, {
          path: shot,
          contentType: "image/png",
        });
        await page.screenshot({ path: info.outputPath(`base-pair-page-${viewport.name}.png`) });
        await info.attach(`base-pair-page-${viewport.name}`, {
          path: info.outputPath(`base-pair-page-${viewport.name}.png`),
          contentType: "image/png",
        });

        // Escape restores the opened pair and returns focus to the value.
        await page.keyboard.press("Tab");
        await expect(branch).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(rest).toHaveText("origin/main");
        await expect(rest).toBeFocused();

        // Enter on the branch commits.
        await page.keyboard.press("Enter");
        await expect(branch).toBeFocused();
        await page.keyboard.press("Shift+Tab");
        await expect(remote).toBeFocused();
        await page.keyboard.press("ArrowDown");
        await expect(option).toBeVisible();
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("Enter");
        await expect(remote).toContainText("another");
        await expect(option).toHaveCount(0);
        await expect(remote).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(branch).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(rest).toHaveText("another/main");
        await expect(rest).toBeFocused();
        await expect
          .poll(
            async () => (await client.task.repositorySetup.query({ projectId, taskId })).remoteId,
          )
          .toBe(anotherId);

        // A long branch name wraps inside the value cell, caption and error alike.
        const long =
          "feature/ImproveRepositoryReadinessValidationForProtectedBranchesAndQueuedTasks";
        await rest.click();
        await branch.fill(long);
        const caption = page.getByTestId("task-setup-base-pair-caption");
        const error = page.getByTestId("task-setup-base-branch-error");
        await expect(caption).toContainText(long);
        await expect(error).toHaveText(`Branch "${long}" does not exist on another.`);
        const cell = await pair.locator("../..").boundingBox();
        for (const line of [caption, error]) {
          const box = await line.boundingBox();
          expect(box && cell && box.x >= cell.x && box.x + box.width <= cell.x + cell.width).toBe(
            true,
          );
        }
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);

        // A saved branch that is missing marks the closed value; Escape on a
        // reopened pair still returns focus there.
        await page.keyboard.press("Enter");
        await expect(rest).toHaveText(`another/${long}`);
        await expect(rest).toHaveAttribute("aria-invalid", "true");
        await expect(rest).toBeFocused();
        await expect(error).toHaveText(`Branch "${long}" does not exist on another.`);
        await page.keyboard.press("Enter");
        await expect(branch).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(pair).toHaveCount(0);
        await expect(rest).toBeFocused();
        await page.keyboard.press("x");
        await expect(rest).toHaveText(`another/${long}`);
        await expect
          .poll(
            async () => (await client.task.repositorySetup.query({ projectId, taskId })).baseBranch,
          )
          .toBe(long);
      } finally {
        await stub.dispose();
      }
    });
  }
});

/** One tRPC call as the page sent it, decoded. */
interface SentCall {
  procedure: string;
  input: Record<string, JsonValue>;
}

/** Two frames: effects of the last answer have run, and any call they make is sent. */
function nextFrame(page: Page) {
  return page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      }),
  );
}

/** Refuse the held start and wait until the page has its answer. */
async function refuseStart(page: Page, gate: { release: (mode: "refuse") => void }) {
  const answered = page.waitForResponse((response) =>
    new URL(response.url()).pathname.includes("task.startTask"),
  );
  gate.release("refuse");
  await answered;
}

/** A superjson-encoded tRPC input, decoded; anything else decodes to nothing. */
function decodeInput(entry: JsonValue | undefined): Record<string, JsonValue> {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return {};
  const decoded = superjson.deserialize<JsonValue>({ json: entry.json ?? null });
  return decoded && typeof decoded === "object" && !Array.isArray(decoded) ? decoded : {};
}

/** Every tRPC call the page sends from now on, in order, with its decoded input. */
function recordTrpcCalls(page: Page) {
  const calls: SentCall[] = [];
  const onRequest = (request: Request) => {
    let url: URL;
    try {
      url = new URL(request.url());
    } catch {
      return;
    }
    if (!url.pathname.startsWith("/api/trpc/")) return;
    const procedures = decodeURIComponent(url.pathname.slice("/api/trpc/".length)).split(",");
    const raw = request.method() === "POST" ? request.postData() : url.searchParams.get("input");
    let parsed: JsonValue = {};
    try {
      parsed = JSON.parse(raw ?? "{}") as JsonValue;
    } catch {
      parsed = {};
    }
    const batched = url.searchParams.has("batch");
    procedures.forEach((procedure, index) => {
      const entry =
        batched && parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed[String(index)]
          : parsed;
      calls.push({ procedure, input: decodeInput(entry) });
    });
  };
  page.on("request", onRequest);
  return {
    calls,
    of: (procedure: string) => calls.filter((call) => call.procedure === procedure),
    dispose: () => {
      page.off("request", onRequest);
    },
  };
}

/**
 * Holds or fails the page's `task.repositorySetup` reads; every other call in
 * the same batch reaches the server at its own index.
 */
async function controlSetupReads(page: Page) {
  const state = { gate: Promise.resolve(), refused: false, reads: 0 };
  await page.route(/\/api\/trpc\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const procedures = decodeURIComponent(url.pathname.split("/api/trpc/")[1] ?? "").split(",");
    const index = request.method() === "GET" ? procedures.indexOf("task.repositorySetup") : -1;
    if (index < 0 || !url.searchParams.has("batch")) return route.fallback();
    state.reads += 1;
    await state.gate;
    if (!state.refused) return route.fallback();
    const inputs = JSON.parse(url.searchParams.get("input") ?? "{}") as Record<string, JsonValue>;
    const passed = procedures.flatMap((procedure, i) => (i === index ? [] : [{ procedure, i }]));
    const entries: BatchEntry[] = [];
    entries[index] = rpcFailure("task.repositorySetup", "INTERNAL_SERVER_ERROR", "Read failed");
    try {
      if (passed.length > 0) {
        const forward = new URL(url);
        forward.pathname = `/api/trpc/${passed.map(({ procedure }) => procedure).join(",")}`;
        forward.searchParams.set(
          "input",
          JSON.stringify(
            Object.fromEntries(passed.map(({ i }, n) => [String(n), inputs[String(i)]])),
          ),
        );
        const body = (await (await route.fetch({ url: forward.href })).json()) as BatchEntry[];
        passed.forEach(({ i }, n) => {
          const entry = body[n];
          if (entry) entries[i] = entry;
        });
      }
      await route.fulfill({
        status: 207,
        contentType: "application/json",
        body: JSON.stringify(entries),
      });
    } catch {
      // A superseded read is cancelled by the page; its request is gone.
    }
  });
  return {
    reads: () => state.reads,
    /** Hold every setup read until the returned release is called. */
    hold() {
      const gate = Promise.withResolvers<undefined>();
      state.gate = gate.promise.then(() => undefined);
      return () => {
        state.gate = Promise.resolve();
        gate.resolve(undefined);
      };
    },
    refuse(refused = true) {
      state.refused = refused;
    },
  };
}

const POLICY_RUNTIME_CAPABILITIES = [
  "repository-bound-reads-v1",
  REPOSITORY_BOUND_BRANCHES_CAPABILITY,
  REPOSITORY_EDITOR_READS_CAPABILITY,
  GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY,
];
/** A runtime from before branch-policy evidence: every other repository read. */
const OLD_RUNTIME_CAPABILITIES = POLICY_RUNTIME_CAPABILITIES.filter(
  (capability) => capability !== GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY,
);
/** What the GitHub App holds on the installation covering A and B. */
const INSTALLATION_PERMISSIONS = {
  contents: "write",
  workflows: "write",
  metadata: "read",
  administration: "read",
} as const;
const TYPED = "feat/x-y";
/** Branch names longer than a phone's row, for the row's layout. */
const LONG_SOURCE =
  "release/2026/customer-platform-integration/harden-installation-reconciliation-and-provider-dispatch";
const LONG_TARGET =
  "feature/customer-platform-integration/goal-provisioning-with-an-unbreakably-long-branch-name";
/** Longer than a 1280px row beside the line. */
const LONGER_TARGET = `${LONG_TARGET}/verification`;

/**
 * A goal's new base branch, end to end through the real router: the scoped
 * branch check, the GitHub App's token mints (a fake App enforcing the
 * installation's grant), and a fake runtime answering each provider command
 * with the output the Rust adapter proves for the same GitHub state. Only
 * setup reads are held or failed, and Start and the SSH push are gated; no
 * branch verdict is fabricated.
 */
test.describe("task setup: a goal's new base branch through the real router", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let org = "";
  let installationId = 0;
  /** The seeded installation's integration, for Refresh. */
  let integrationId = "";
  const A_ID = "7101";
  const B_ID = "7102";
  const aUrl = () => `https://github.com/${org}/a`;
  const bUrl = () => `https://github.com/${org}/b`;
  interface Fixture {
    projectId: string;
    workflowId: string;
    goalWorkflowId: string;
    aRemoteId: string;
    bRemoteId: string;
  }
  const fixtures = new Map<string, Fixture>();
  const provider = branchPolicyProvider({
    exists: (_, branch) => !branch.startsWith(LONG_TARGET),
  });
  let runtime: FakeRuntime | null = null;

  async function apiClient(page: Page) {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    return createTrpcClient(
      projectBaseURL(),
      cookies.map((c) => `${c.name}=${c.value}`).join("; "),
    );
  }
  function fixture(name: string): Fixture {
    const found = fixtures.get(name);
    if (!found) throw new Error(`Missing fixture project ${name}`);
    return found;
  }
  async function connectRuntime(
    client: ReturnType<typeof createTrpcClient>,
    capabilities: string[],
    created?: { id: string; apiKey: string },
  ) {
    const connected = await connectFakeRuntime(client, projectBaseURL(), {
      name: "Branch policy runtime",
      created,
      ackCommands: true,
      capabilities: [
        ...capabilities,
        PINNED_START_BRANCH_CHECK_CAPABILITY,
        PINNED_PUBLICATION_CAPABILITY,
      ],
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [{ id: "claude", label: "Claude", efforts: ["low", "medium", "high"] }],
        },
      ],
      results: {
        ProviderOp: {
          ...provider.results,
          checkStartBranch: () => ({
            ok: true,
            value: {
              signing: { ok: true, value: { requiresSignedCommits: false } },
              existence: { ok: true, value: { exists: true } },
            },
          }),
        },
      },
    });
    if (created) return connected;
    for (const { projectId } of fixtures.values())
      await client.runtimePref.set.mutate({ projectId, runtimeId: connected.runtimeId });
    return connected;
  }
  async function openTask(page: Page, taskId: string) {
    await page.addInitScript(() => {
      const opened: string[] = [];
      Reflect.set(window, "__openedUrls", opened);
      window.open = (url?: string | URL) => {
        opened.push(String(url));
        return null;
      };
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
  }
  const openedUrls = (page: Page) =>
    page.evaluate(() => Reflect.get(window, "__openedUrls") as string[]);
  const ui = (page: Page) => ({
    rest: page.getByTestId("task-setup-base-branch"),
    pair: page.getByTestId("task-setup-base-pair"),
    remote: page.getByTestId("task-setup-base-remote"),
    branch: page.getByTestId("task-setup-base-pair").getByTestId("task-setup-base-branch"),
    line: page.getByTestId("task-setup-base-branch-error"),
    create: page.getByTestId("task-setup-base-branch-create"),
    retry: page.getByTestId("task-setup-base-branch-retry"),
    primary: page.getByTestId("task-setup-primary"),
    intent: page.locator('[data-goal-base-intent="typed"]'),
  });
  /** Open the pair editor and type a pair; Enter commits it. */
  async function typePair(page: Page, remoteName: string, branch: string, commit = true) {
    const view = ui(page);
    await view.rest.click();
    await view.remote.click();
    await page.getByRole("option", { name: remoteName, exact: true }).click();
    await view.branch.fill(branch);
    if (commit) await view.branch.press("Enter");
  }
  async function createGoal(client: ReturnType<typeof createTrpcClient>, target: Fixture) {
    const goal = await client.task.createQuick.mutate({
      projectId: target.projectId,
      workflowId: target.goalWorkflowId,
      brief: "Goal on a new base branch",
      kind: "goal",
      deliverable: "code",
      requirePlanApproval: false,
    });
    return goal.id;
  }
  async function createCodeTask(client: ReturnType<typeof createTrpcClient>, target: Fixture) {
    const task = await client.task.create.mutate({
      projectId: target.projectId,
      workflowId: target.workflowId,
      slug: `policy-${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`,
      title: "Pair on B",
      content: "See [README](file://README.md) for the layout.",
      requirePlanApproval: false,
      deliverable: "code",
    });
    return task.id;
  }
  /**
   * A standalone goal on B: B/develop is saved first, so every read the page
   * makes is B's; then the typed branch is saved through the row.
   */
  async function typedGoal(
    page: Page,
    client: ReturnType<typeof createTrpcClient>,
    target: Fixture,
  ) {
    const goalId = await createGoal(client, target);
    const created = await client.task.repositorySetup.query({
      projectId: target.projectId,
      taskId: goalId,
    });
    await client.task.update.mutate({
      projectId: target.projectId,
      taskId: goalId,
      expectedCardChangeSeq: created.cardChangeSeq,
      remoteId: target.bRemoteId,
      baseBranch: "develop",
    });
    await openTask(page, goalId);
    const view = ui(page);
    await expect(view.rest).toHaveText("b/develop", { timeout: 20_000 });
    await view.rest.click();
    await view.branch.fill(TYPED);
    await view.branch.press("Enter");
    await expect(view.rest).toHaveText(`b/${TYPED}`);
    await expect
      .poll(async () => {
        const setup = await client.task.repositorySetup.query({
          projectId: target.projectId,
          taskId: goalId,
        });
        return [setup.remoteId, setup.baseBranch];
      })
      .toEqual([target.bRemoteId, TYPED]);
    return goalId;
  }
  /** A grant line can render from earlier existence evidence. Wait for the
   * ordinary check of the granted revision before changing provider answers. */
  async function grantAndSettle(page: Page, branch: string) {
    const reply = page.waitForResponse((response) => {
      const url = decodeURIComponent(response.url());
      return (
        url.includes("project.checkBranchExists") &&
        url.includes(`"branch":"${branch}"`) &&
        !url.includes('"policyEvidence"') &&
        !url.includes('"draft"')
      );
    });
    await ui(page).create.click();
    const response = await reply;
    expect(response.ok()).toBe(true);
    await response.finished();
    await nextFrame(page);
    const input = superjson.deserialize<StubInput>(
      JSON.parse(new URL(response.url()).searchParams.get("input") ?? "{}") as Parameters<
        typeof superjson.deserialize
      >[0],
    );
    expect(input.scope?.expectedCardChangeSeq).toBeDefined();
    return input.scope?.expectedCardChangeSeq;
  }
  /** Consent through the page: Create, then the grant line from the saved setup. */
  async function consent(page: Page) {
    const view = ui(page);
    await expect(view.create).toHaveText("Create from develop");
    await grantAndSettle(page, TYPED);
    await expect(view.line).toHaveText("Will be created from develop when the goal starts.");
    await expect(view.create).toHaveCount(0);
  }
  const missingLine = `Branch "${TYPED}" does not exist on b.`;
  /**
   * The browser's next check of `branch`, received whole; with `evidence`,
   * one that asks for the policy evidence a typed missing branch needs. A
   * check before it can show the same missing line without Create, so a
   * negative assertion waits for this one.
   */
  function typedCheckReply(page: Page, branch: string, evidence = true) {
    return page
      .waitForResponse((response) => {
        const url = decodeURIComponent(response.url());
        return (
          url.includes("project.checkBranchExists") &&
          (!evidence || url.includes('"policyEvidence"')) &&
          url.includes(`"branch":"${branch}"`)
        );
      })
      .then(async (response) => {
        await response.finished();
        return response;
      });
  }
  /** No Create, no typed-intent consent, Go blocked as missing. */
  async function expectMissingWithoutCreate(page: Page) {
    const view = ui(page);
    await expect(view.line).toHaveText(missingLine);
    await expect(view.create).toHaveCount(0);
    await expect(view.primary).toBeDisabled();
  }
  /**
   * Whether a line sits beside the field, within its height: on a desktop row
   * it must not push the rows below down.
   */
  async function besideField(line: Locator, field: Locator) {
    const [text, control] = await Promise.all([line.boundingBox(), field.boundingBox()]);
    if (!text || !control) throw new Error("Expected the line and the field");
    return (
      text.x + text.width <= control.x &&
      text.y >= control.y - 1 &&
      text.y + text.height <= control.y + control.height + 1
    );
  }
  /** Whether a text shows whole: nothing clipped or ellipsized. */
  function fullyShown(text: Locator) {
    return text.evaluate((node) => node.scrollWidth <= node.clientWidth);
  }
  /** Rendered lines of a text, from its height and line height. */
  function lineCount(text: Locator) {
    return text.evaluate((node) =>
      Math.round(
        node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight),
      ),
    );
  }
  async function shoot(page: Page, info: TestInfo, name: string, ...parts: Locator[]) {
    const boxes = await Promise.all(parts.map((part) => part.boundingBox()));
    const shown = boxes.filter((box) => box !== null);
    if (shown.length !== parts.length) throw new Error(`Expected every part of ${name}`);
    const x = Math.max(0, Math.min(...shown.map((box) => box.x)) - 24);
    const y = Math.max(0, Math.min(...shown.map((box) => box.y)) - 16);
    const clip = {
      x,
      y,
      width: Math.max(...shown.map((box) => box.x + box.width)) + 24 - x,
      height: Math.max(...shown.map((box) => box.y + box.height)) + 16 - y,
    };
    const path = info.outputPath(`${name}.png`);
    await page.screenshot({ path, clip });
    await info.attach(name, { path, contentType: "image/png" });
    const shots = process.env.UNC_AGENT_DIR;
    if (shots) await page.screenshot({ path: `${shots}/scratch/${name}.png`, clip });
  }

  test.beforeAll(async ({ request }, testInfo) => {
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-policy-${unique}@example.com`,
      password: "password12345",
      handle: `pwpolicy${unique.slice(0, 8)}`,
      organizationHandle: `policy-org-${unique}`,
    });
    org = `policy-${unique}`;
    const [random = 0] = crypto.getRandomValues(new Uint32Array(1));
    installationId = (random % 1_000_000_000) + 1;
  });

  test.afterAll(async () => {
    await runtime?.close();
  });

  test("setup: A and B covered by one GitHub App installation, and a capable runtime", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });
    const client = await apiClient(page);
    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    // Separate projects keep each case's stored branch observations apart.
    for (const name of [
      "handoff",
      "journey-desktop",
      "journey-mobile",
      "veto",
      "signing",
      "misc",
      "single",
      "empty",
      "long",
    ]) {
      const single = name === "single" || name === "empty";
      const project = await client.projectRemotes.createForAccount.mutate({
        accountId: seed.organizationId,
        slug: `policy-${name}-${unique}`,
      });
      const attach = (remote: string, repoUrl: string, branch: string, forgeRepoId: string) =>
        client.e2e.attachProjectRemote.mutate({
          projectId: project.id,
          name: remote,
          repoUrl,
          defaultBranch: branch,
          forgeRepoId,
        });
      // A project's first remote is origin, and its default.
      const aRemoteId = single ? "" : (await attach("origin", aUrl(), "main", A_ID)).id;
      const bDefault = name === "long" ? LONG_SOURCE : "develop";
      const bRemoteId = (await attach(single ? "origin" : "b", bUrl(), bDefault, B_ID)).id;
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
      const goal = await client.workflow.create.mutate({
        projectId: project.id,
        name: "Goal",
        coordinatorRoleId: role.id,
        roleIds: [],
        isGoalWorkflow: true,
      });
      if (!workflow || !goal) throw new Error("Failed to create workflows");
      fixtures.set(name, {
        projectId: project.id,
        workflowId: workflow.id,
        goalWorkflowId: goal.id,
        aRemoteId,
        bRemoteId,
      });
    }
    const repositories = [
      { fullName: `${org}/a`, repoId: A_ID },
      { fullName: `${org}/b`, repoId: B_ID },
    ];
    ({ integrationId } = await client.e2e.seedGithubAppInstallation.mutate({
      accountId: seed.organizationId,
      installationId,
      targetLogin: org,
      targetType: "Organization",
      repositorySelection: "selected",
      repositories,
      state: "active",
      capabilities: { permissions: { ...INSTALLATION_PERMISSIONS } },
    }));
    await registerGithubInstallation({
      installationId,
      permissions: { ...INSTALLATION_PERMISSIONS },
      repositories: repositories.map(({ fullName, repoId }) => ({ id: Number(repoId), fullName })),
    });
    // The fake names the installation's account `e2e-owner`, not the seeded
    // login. Refresh takes that in now: otherwise the first reconcile (queued
    // by any refused mint) changes the installation's lifecycle, and a branch
    // check in flight then fails as a changed connection.
    await client.accountGithubApp.refreshCoverage.mutate({ integrationId });
    runtime = await connectRuntime(client, POLICY_RUNTIME_CAPABILITIES);

    // Both remotes are ready on the setup's own readiness, with no patch.
    const journey = fixture("journey-desktop");
    const probe = await createCodeTask(client, journey);
    const setup = await client.task.repositorySetup.query({
      projectId: journey.projectId,
      taskId: probe,
    });
    expect(setup).toMatchObject({ remoteId: journey.aRemoteId, baseBranch: "main" });
    expect(
      setup.remotes
        .map(({ name, ready, isDefault, defaultBranch }) => ({
          name,
          ready,
          isDefault,
          defaultBranch,
        }))
        .sort((x, y) => x.name.localeCompare(y.name)),
    ).toEqual([
      { name: "b", ready: true, isDefault: false, defaultBranch: "develop" },
      { name: "origin", ready: true, isDefault: true, defaultBranch: "main" },
    ]);
  });

  test("owner handoff starts the saved non-default pair on the shared runtime", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    if (!runtime) throw new Error("Missing shared runtime");
    const client = await apiClient(page);
    const target = fixture("handoff");
    const { projectId } = target;
    const unique = crypto.randomUUID().slice(0, 8);
    const peer = await client.e2e.seedCollidingGitEmailMember.mutate({
      handle: `peer${unique}`,
      email: `peer-${unique}@example.com`,
      gitEmail: `git-${unique}@example.com`,
    });
    const viewer = await client.user.getSelf.query();
    if (!viewer) throw new Error("Missing task creator");
    const created = await client.runtime.create.mutate({
      accountId: seed.organizationId,
      name: "Viewer only",
      assigneeUserId: viewer.id,
    });
    const dedicated = await connectRuntime(client, POLICY_RUNTIME_CAPABILITIES, created);
    try {
      await client.runtimePref.set.mutate({ projectId, runtimeId: dedicated.runtimeId });
      const taskId = await createCodeTask(client, target);
      const frames = await gateCommandFrames(page);
      await openTask(page, taskId);
      const view = ui(page);
      await expect(view.rest).toHaveText("origin/main", { timeout: 20_000 });
      await expect(page.getByText("Viewer only", { exact: true })).toBeVisible();
      await typePair(page, "b", "develop");
      await expect(view.rest).toHaveText("b/develop");
      // Go must use the write acknowledgement even when neither the card
      // frame nor the confirming snapshot can reach the picker.
      frames.hold();
      const reads = await holdCacheNetworkStaged(page, {
        stages: { snapshot: (names) => names.includes("task.snapshot") },
        ws: false,
      });
      const owner = await gateCommandProcedure(page, "task.setOwner");
      const start = await gateCommandProcedure(page, "task.startTask");
      try {
        await page.getByTestId("task-setup-owner").click();
        await page.getByTestId(`task-setup-owner-option-${peer.userId}`).click();
        await page.keyboard.press("Escape");
        await expect(page.getByTestId("task-setup-owner-menu")).toBeHidden();
        await expect.poll(() => owner.calls.length).toBe(1);
        await expect(view.primary).toBeEnabled();
        await view.primary.click();
        owner.release();
        await reads.stages.snapshot.started;
        await expect.poll(() => start.calls.length, { timeout: 20_000 }).toBe(1);
        expect(start.calls[0]?.input).toMatchObject({ taskId, runtimeId: runtime.runtimeId });
        await expect(page.getByTestId("runtime-select-value")).toContainText(
          "Branch policy runtime",
        );
      } finally {
        await owner.dispose();
        await start.dispose();
        frames.release();
        await reads.dispose();
      }
      const spawn = await runtime.waitForCommand(
        (command): command is Extract<typeof command, { type: "SpawnAgent" }> =>
          command.type === "SpawnAgent" && command.taskId === taskId,
        { timeoutMs: 30_000 },
      );
      expect(spawn.gitConfig).toMatchObject({
        repoUrl: bUrl(),
        verifiedOwner: { repositoryId: B_ID },
        worktree: { parentBranch: "develop" },
      });
      expect(await client.task.get.query({ projectId, id: taskId })).toMatchObject({
        createdBy: peer.userId,
        runtimeId: runtime.runtimeId,
      });
    } finally {
      await dedicated.close();
      await client.runtime.delete.mutate({ id: dedicated.runtimeId });
    }
  });

  for (const viewport of [
    { name: "desktop", width: 1280, height: 800 },
    { name: "mobile", width: 390, height: 844 },
  ] as const) {
    test(`journey: pair on B through default switches, reconnect and a failed read; then a goal's new branch is consented, kept through B's default change, and amended from B (${viewport.name})`, async ({
      page,
    }, info) => {
      test.setTimeout(240_000);
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const client = await apiClient(page);
      const target = fixture(`journey-${viewport.name}`);
      const { projectId } = target;
      const view = ui(page);
      const socket = await installUserSocketController(page);
      const setupReads = await controlSetupReads(page);
      const sent = recordTrpcCalls(page);
      const gate = await gateCommandProcedure(page, "task.startTask");
      const saves = () => sent.of("task.update").length;
      try {
        // 1. B/develop, chosen while A is the default, stays through a default
        // switch to B and back; so do its links.
        const taskId = await createCodeTask(client, target);
        await openTask(page, taskId);
        await expect(view.rest).toHaveText("origin/main", { timeout: 20_000 });
        await typePair(page, "b", "develop");
        await expect(view.rest).toHaveText("b/develop");
        const pill = page
          .getByRole("textbox", { name: "Content", exact: true })
          .locator('a.md-ref[href="file://README.md"]');
        const bReadme = `${bUrl()}/blob/develop/README.md`;
        await pill.click();
        await expect.poll(() => openedUrls(page)).toEqual([bReadme]);
        for (const remoteId of [target.bRemoteId, target.aRemoteId]) {
          const owner = { accountId: seed.organizationId, projectId };
          const version = await client.e2e.remoteSettingsVersion.query(owner);
          const refreshed = page.waitForResponse(async (response) => {
            const index =
              decodeURIComponent(new URL(response.url()).pathname)
                .split("/api/trpc/")[1]
                ?.split(",")
                .indexOf("task.repositorySetup") ?? -1;
            if (index < 0 || !response.ok()) return false;
            const entry = ((await response.json()) as BatchEntry[])[index];
            if (!entry || !("result" in entry)) return false;
            const setup = superjson.deserialize<{
              remoteId: string;
              remotes: { id: string; isDefault: boolean }[];
            }>(entry.result.data);
            return (
              setup.remoteId === target.bRemoteId &&
              setup.remotes.some((r) => r.id === remoteId && r.isDefault)
            );
          });
          await client.e2e.setDefaultRemote.mutate({ ...owner, remoteId, version });
          await refreshed;
          await nextFrame(page);
          await expect(view.rest).toHaveText("b/develop");
          const beforeOpen = await openedUrls(page);
          await pill.click();
          await expect.poll(() => openedUrls(page)).toEqual([...beforeOpen, bReadme]);
        }
        expect(await openedUrls(page)).toEqual([bReadme, bReadme, bReadme]);
        const settled = await client.task.repositorySetup.query({ projectId, taskId });
        expect([settled.remoteId, settled.baseBranch]).toEqual([target.bRemoteId, "develop"]);

        // 2. A reconnect keeps the open pair, its text and focus.
        await view.rest.click();
        await expect(view.branch).toBeFocused();
        const unchanged = async () => {
          await expect(view.pair).toBeVisible();
          await expect(view.remote).toContainText("b");
          await expect(view.branch).toHaveValue("develop");
          await expect(view.branch).toBeFocused();
        };
        const readsBefore = setupReads.reads();
        await socket.disconnect();
        await expect.poll(() => setupReads.reads()).toBeGreaterThan(readsBefore);
        await socket.waitForAutoReconnect();
        await unchanged();
        await view.branch.press("Escape");
        await expect(view.rest).toHaveText("b/develop");

        // 3. A failed setup read. A keyboard Retry is held and Go, pressed
        // meanwhile, waits on the same read: a failed answer cancels Go, and
        // nothing is written or started until a read answers.
        setupReads.refuse();
        await socket.disconnect();
        const unverified = page.getByTestId("task-setup-base-branch-unverified");
        const setupRetry = unverified.getByRole("button", { name: "Retry" });
        await expect(unverified).toBeVisible({ timeout: 30_000 });
        await socket.waitForAutoReconnect();
        const writesBefore = saves();
        const retryThenGo = async () => {
          const release = setupReads.hold();
          await setupRetry.focus();
          await page.keyboard.press("Enter");
          await expect(setupRetry).toHaveAttribute("aria-disabled", "true");
          await expect(view.primary).toBeEnabled();
          await view.primary.click();
          await nextFrame(page);
          await expect(unverified).toBeVisible();
          expect(gate.calls).toHaveLength(0);
          expect(saves()).toBe(writesBefore);
          release();
        };
        await retryThenGo();
        await expect(setupRetry).not.toHaveAttribute("aria-disabled");
        await expect(unverified).toBeVisible();
        await nextFrame(page);
        expect(gate.calls).toHaveLength(0);
        expect(saves()).toBe(writesBefore);
        setupReads.refuse(false);
        await retryThenGo();
        await expect(unverified).toHaveCount(0);
        await expect.poll(() => gate.calls.length).toBe(1);
        expect(gate.calls[0]?.input).toMatchObject({ projectId, taskId });
        expect(saves()).toBe(writesBefore);
        // Go's check went to the provider: B's ordinary reads, no evidence.
        expect(provider.sent(B_ID, "develop")).toContain("checkBranch");
        expect(provider.sent(B_ID, "develop")).not.toContain("branch_rules:installation");
        await refuseStart(page, gate);
        await expect(view.primary).toBeEnabled();
        gate.hold();

        // 5. A standalone goal on private B with a typed slash branch: the real
        // router reads its policy only once the typed save is the setup's.
        const mintsBefore = (await readGithubMints(installationId)).length;
        const opsBefore = provider.ops.length;
        provider.answer(B_ID, TYPED, "unrelated_literal_signing");
        const goalId = await typedGoal(page, client, target);
        await expect(view.create).toHaveText("Create from develop", { timeout: 20_000 });
        await expect(view.line).toHaveText(missingLine);
        const commands = provider.sent(B_ID, TYPED, opsBefore);
        expect(commands.filter((command) => command === "branch_rules:installation")).toHaveLength(
          1,
        );
        expect(commands.slice(-3)).toEqual([
          "branch_rules",
          "checkBranch",
          "branch_rules:installation",
        ]);
        expect(provider.ops.slice(opsBefore).every((op) => op.repositoryId === B_ID)).toBe(true);
        expect(provider.sent(B_ID, "develop", opsBefore)).not.toContain(
          "branch_rules:installation",
        );
        // Repository-bound mints, all for B; the last three are the typed reads.
        const mints = (await readGithubMints(installationId))
          .slice(mintsBefore)
          .filter((mint) => mint.repositoryIds !== null);
        expect(mints.every((mint) => mint.status === 201)).toBe(true);
        expect(mints.every((mint) => JSON.stringify(mint.repositoryIds) === `[${B_ID}]`)).toBe(
          true,
        );
        expect(mints.slice(-3).map((mint) => mint.permissions)).toEqual([
          { metadata: "read", administration: "read" },
          { contents: "read", metadata: "read" },
          { metadata: "read", administration: "read" },
        ]);
        await expect(view.intent).toHaveCount(1);
        expect(await fullyShown(view.line)).toBe(true);
        if (viewport.name === "desktop") expect(await lineCount(view.line)).toBe(1);
        expect(await besideField(view.line, view.rest)).toBe(viewport.name === "desktop");
        // Create is the neutral secondary button, not the line's red.
        expect(
          await view.create.evaluate((button) => [
            getComputedStyle(button).color ===
              getComputedStyle(button.parentElement ?? button).color,
            getComputedStyle(button).backgroundColor,
          ]),
        ).toEqual([false, expect.not.stringMatching(/^rgba\(0, 0, 0, 0\)$|^transparent$/)]);
        await shoot(
          page,
          info,
          `goal-base-create-${viewport.name}`,
          view.rest,
          view.line,
          view.create,
        );
        const before = await client.task.repositorySetup.query({ projectId, taskId: goalId });
        const grant = { remoteId: target.bRemoteId, branch: TYPED, sourceRef: "develop" };

        // 4. A consent against an answer made stale by a later card change is
        // refused by the server and writes nothing.
        await expect(
          client.task.update.mutate({
            projectId,
            taskId: goalId,
            expectedCardChangeSeq: before.cardChangeSeq - 1,
            goalBaseProvision: grant,
          }),
        ).rejects.toMatchObject({ data: { code: "CONFLICT" } });
        expect(
          (await client.task.repositorySetup.query({ projectId, taskId: goalId })).baseProvision,
        ).toBeNull();
        await expect(view.create).toHaveText("Create from develop");

        const consentsBefore = sent.of("task.update").length;
        await consent(page);
        const consents = sent
          .of("task.update")
          .slice(consentsBefore)
          .filter((call) => "goalBaseProvision" in call.input);
        expect(consents.map((call) => call.input)).toEqual([
          {
            projectId,
            taskId: goalId,
            expectedCardChangeSeq: before.cardChangeSeq,
            goalBaseProvision: grant,
          },
        ]);
        expect(
          (await client.task.repositorySetup.query({ projectId, taskId: goalId })).baseProvision,
        ).toMatchObject({ remoteId: target.bRemoteId, sourceRef: "develop" });
        // Beside the field on a desktop, one line; under it on a phone,
        // wrapping. The whole sentence shows either way, and stays in the
        // title for a name truncated on a desktop.
        await expect(view.line).toHaveAttribute(
          "title",
          "Will be created from develop when the goal starts.",
        );
        expect(await fullyShown(view.line)).toBe(true);
        if (viewport.name === "desktop") expect(await lineCount(view.line)).toBe(1);
        expect(await besideField(view.line, view.rest)).toBe(viewport.name === "desktop");
        await shoot(page, info, `goal-base-grant-${viewport.name}`, view.rest, view.line);

        // 6. Go reads the consented policy again, then starts once; a reload
        // replays neither the consent nor the start.
        const goOps = provider.ops.length;
        await view.primary.click();
        await expect.poll(() => gate.calls.length).toBe(2);
        expect(gate.calls[1]?.input).toMatchObject({ projectId, taskId: goalId });
        expect(provider.sent(B_ID, TYPED, goOps)).toContain("branch_rules:installation");
        await refuseStart(page, gate);
        await page.reload();
        await expect(view.line).toHaveText("Will be created from develop when the goal starts.", {
          timeout: 20_000,
        });
        await nextFrame(page);
        expect(gate.calls).toHaveLength(2);
        expect(
          sent.of("task.update").filter((call) => "goalBaseProvision" in call.input),
        ).toHaveLength(1);
        gate.hold();

        // 7. B's default moves on; the consent keeps its source.
        await client.e2e.setRemoteDefaultBranch.mutate({
          accountId: seed.organizationId,
          projectId,
          remoteId: target.bRemoteId,
          defaultBranch: "release",
        });
        await expect
          .poll(
            async () =>
              (await client.task.repositorySetup.query({ projectId, taskId: goalId })).remotes.find(
                (remote) => remote.id === target.bRemoteId,
              )?.defaultBranch,
          )
          .toBe("release");
        await expect(view.line).toHaveText("Will be created from develop when the goal starts.");

        // 8. With A still the default on main, the goal's amendment falls back
        // to B's default.
        // The amendment lives in the running goal's panel.
        await client.e2e.setTaskStatePreset.mutate({
          projectId,
          taskId: goalId,
          preset: "executing",
        });
        await page.reload();
        await suppressToastPointerEvents(page);
        if (viewport.name === "mobile")
          await page.getByRole("button", { name: "Open task panel", exact: true }).click();
        const amend = page.getByTestId("goal-base-branch-trigger");
        await expect(amend).toContainText(TYPED, { timeout: 20_000 });
        await amend.click();
        const amendInput = page.getByTestId("goal-base-branch-input");
        await amendInput.fill("");
        await expect(amendInput).toHaveAttribute("placeholder", "release");
        await expect(page.getByTestId("goal-base-branch-save")).toBeEnabled();
        await page.keyboard.press("Escape");
        await client.e2e.setRemoteDefaultBranch.mutate({
          accountId: seed.organizationId,
          projectId,
          remoteId: target.bRemoteId,
          defaultBranch: "develop",
        });
      } finally {
        sent.dispose();
        await gate.dispose();
      }
    });
  }

  test("Escape leaves no consent, and a reopened saved branch reads no policy", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const target = fixture("misc");
    const view = ui(page);
    provider.answer(B_ID, TYPED, "unrelated_literal_signing");
    const goalId = await createGoal(client, target);
    await openTask(page, goalId);
    await expect(view.rest).toHaveText("origin/main", { timeout: 20_000 });
    const opsBefore = provider.ops.length;
    await typePair(page, "b", TYPED, false);
    await view.branch.press("Escape");
    await expect(view.rest).toHaveText("origin/main");
    await nextFrame(page);
    await expect(view.intent).toHaveCount(0);
    await expect(view.create).toHaveCount(0);
    expect(provider.sent(B_ID, TYPED, opsBefore)).not.toContain("branch_rules:installation");

    // Saved elsewhere, reopened without a typed intent: ordinary reads only.
    const reopened = await createGoal(client, target);
    const setup = await client.task.repositorySetup.query({
      projectId: target.projectId,
      taskId: reopened,
    });
    await client.task.update.mutate({
      projectId: target.projectId,
      taskId: reopened,
      expectedCardChangeSeq: setup.cardChangeSeq,
      remoteId: target.bRemoteId,
      baseBranch: TYPED,
    });
    const reopenOps = provider.ops.length;
    await openTask(page, reopened);
    await expect(view.rest).toHaveText(`b/${TYPED}`, { timeout: 20_000 });
    await expectMissingWithoutCreate(page);
    await expect(view.intent).toHaveCount(0);
    const commands = provider.sent(B_ID, TYPED, reopenOps);
    expect(commands).toContain("checkBranch");
    expect(
      commands.every((command) => command === "branch_rules" || command === "checkBranch"),
    ).toBe(true);
  });

  for (const { title, project, short, target } of [
    { title: "a long source and a short target", project: "long", short: false, target: TYPED },
    {
      title: "a long target and a short source",
      project: "misc",
      short: true,
      target: LONGER_TARGET,
    },
    { title: "a long source and target", project: "long", short: false, target: LONGER_TARGET },
    {
      title: "a long source and a target just short of the row",
      project: "long",
      short: false,
      target: LONG_TARGET,
    },
  ]) {
    test(`at 1280px ${title} keep the line and its action beside the field, one line, through Create, consent and Retry`, async ({
      page,
    }, info) => {
      test.setTimeout(150_000);
      await page.setViewportSize({ width: 1280, height: 800 });
      const client = await apiClient(page);
      const fixtureProject = fixture(project);
      const { projectId } = fixtureProject;
      const source = short ? "develop" : LONG_SOURCE;
      const view = ui(page);
      const gate = await gateCommandProcedure(page, "task.startTask");
      const slug = title.replaceAll(" ", "-");
      provider.answer(B_ID, TYPED, "unrelated_literal_signing");
      const row = view.rest.locator("xpath=ancestor::*[@data-setup-row][1]");
      /** One line beside the field at the row's own floor, nothing scrolled. */
      const beside = async (...parts: Locator[]) => {
        const floor = await row.evaluate((node) => parseFloat(getComputedStyle(node).minHeight));
        expect((await row.boundingBox())?.height).toBe(floor);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
        expect(await lineCount(view.line)).toBe(1);
        for (const part of parts) expect(await besideField(part, view.rest)).toBe(true);
      };
      /**
       * A sentence naming a branch reads whole around the name: its words
       * show, and the name shows at least a character or its whole.
       */
      const readable = async (text: Locator) => {
        const words = text.locator(":scope > span:not([data-name])");
        for (const word of await words.all()) expect(await fullyShown(word)).toBe(true);
        const name = text.locator(":scope > [data-name]");
        expect(await name.evaluate((node) => node.clientWidth)).toBeGreaterThan(12);
      };
      try {
        const goalId = await createGoal(client, fixtureProject);
        const created = await client.task.repositorySetup.query({ projectId, taskId: goalId });
        await client.task.update.mutate({
          projectId,
          taskId: goalId,
          expectedCardChangeSeq: created.cardChangeSeq,
          remoteId: fixtureProject.bRemoteId,
          baseBranch: source,
        });
        await openTask(page, goalId);
        await expect(view.rest).toHaveText(`b/${source}`, { timeout: 20_000 });
        await view.rest.click();
        await view.branch.fill(target);
        await view.branch.press("Enter");
        await expect(view.rest).toHaveText(`b/${target}`);
        await expect(view.rest).toHaveAccessibleName(`Base branch: b/${target}`);
        await expect(view.rest).toHaveAttribute("title", `b/${target}`);
        const create = `Create from ${source}`;
        await expect(view.create).toHaveText(create, { timeout: 20_000 });
        const missing = `Branch "${target}" does not exist on b.`;
        await expect(view.line).toHaveText(missing);
        await expect(view.line).toHaveAttribute("title", missing);
        await expect(view.create).toHaveAccessibleName(create);
        await expect(view.create.locator("[title]")).toHaveAttribute("title", create);
        await beside(view.line, view.create);
        await readable(view.line);
        await readable(view.create.locator("[title]"));
        await shoot(page, info, `goal-base-wide-${slug}-create`, view.rest, view.line, view.create);

        const expectedCardChangeSeq = await grantAndSettle(page, target);
        const grantLine = `Will be created from ${source} when the goal starts.`;
        await expect(view.line).toHaveText(grantLine);
        await expect(view.line).toHaveAttribute("title", grantLine);
        await beside(view.line);
        await readable(view.line);
        await shoot(page, info, `goal-base-wide-${slug}-grant`, view.rest, view.line);

        // Go's read is refused: the failure and its Retry sit beside the
        // field too, and Retry reads the grant back.
        provider.refuse(B_ID, target);
        await view.primary.click();
        await expect(view.retry).toBeVisible({ timeout: 20_000 });
        await expect(view.line).toContainText("HTTP 401");
        await beside(view.line, view.retry);
        expect(await fullyShown(view.line)).toBe(true);
        expect(await fullyShown(view.retry)).toBe(true);
        await shoot(page, info, `goal-base-wide-${slug}-retry`, view.rest, view.line, view.retry);
        expect(gate.calls).toHaveLength(0);
        provider.refuse(B_ID, target, false);
        await view.retry.focus();
        await page.keyboard.press("Enter");
        await expect(view.line).toHaveText(grantLine, { timeout: 20_000 });
        await beside(view.line);
        await view.primary.click();
        await expect.poll(() => gate.calls.length).toBe(1);
        expect(gate.calls[0]?.input).toMatchObject({
          projectId,
          taskId: goalId,
          expectedCardChangeSeq,
        });
        await refuseStart(page, gate);
      } finally {
        provider.refuse(B_ID, target, false);
        await gate.dispose();
      }
    });
  }

  test("at 390px a long source and target keep to the row through Create, consent, a keyboard Retry and Go", async ({
    page,
  }, info) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const client = await apiClient(page);
    const target = fixture("long");
    const { projectId } = target;
    const view = ui(page);
    const gate = await gateCommandProcedure(page, "task.startTask");
    /** No horizontal scroll, and each part inside the viewport, shown whole. */
    const fits = async (...parts: Locator[]) => {
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      for (const part of parts) {
        const box = await part.boundingBox();
        if (!box) throw new Error("Expected a shown part");
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(390);
        expect(await fullyShown(part)).toBe(true);
      }
    };
    try {
      const goalId = await createGoal(client, target);
      const created = await client.task.repositorySetup.query({ projectId, taskId: goalId });
      await client.task.update.mutate({
        projectId,
        taskId: goalId,
        expectedCardChangeSeq: created.cardChangeSeq,
        remoteId: target.bRemoteId,
        baseBranch: LONG_SOURCE,
      });
      await openTask(page, goalId);
      await expect(view.rest).toHaveText(`b/${LONG_SOURCE}`, { timeout: 20_000 });
      await view.rest.click();
      await view.branch.fill(LONG_TARGET);
      await view.branch.press("Enter");
      await expect(view.rest).toHaveText(`b/${LONG_TARGET}`);
      await expect(view.create).toHaveText(`Create from ${LONG_SOURCE}`, { timeout: 20_000 });
      await expect(view.line).toHaveText(`Branch "${LONG_TARGET}" does not exist on b.`);
      const label = view.create.locator("[title]");
      await fits(view.rest, view.line, view.create, label);
      await shoot(page, info, "goal-base-long-create-mobile", view.rest, view.line, view.create);

      const expectedCardChangeSeq = await grantAndSettle(page, LONG_TARGET);
      const grantLine = `Will be created from ${LONG_SOURCE} when the goal starts.`;
      await expect(view.line).toHaveText(grantLine);
      await fits(view.rest, view.line);
      await shoot(page, info, "goal-base-long-grant-mobile", view.rest, view.line);

      // Go's read is refused: the line and its Retry keep to the row; a
      // keyboard Retry reads the grant back, and Go starts.
      provider.refuse(B_ID, LONG_TARGET);
      await view.primary.click();
      await expect(view.retry).toBeVisible({ timeout: 20_000 });
      await expect(view.line).toContainText("HTTP 401");
      await fits(view.rest, view.line, view.retry);
      await shoot(page, info, "goal-base-long-retry-mobile", view.rest, view.line, view.retry);
      expect(gate.calls).toHaveLength(0);
      provider.refuse(B_ID, LONG_TARGET, false);
      await view.retry.focus();
      await page.keyboard.press("Enter");
      await expect(view.line).toHaveText(grantLine, { timeout: 20_000 });
      await fits(view.rest, view.line);
      await view.primary.click();
      await expect.poll(() => gate.calls.length).toBe(1);
      expect(gate.calls[0]?.input).toMatchObject({
        projectId,
        taskId: goalId,
        expectedCardChangeSeq,
      });
      await refuseStart(page, gate);
    } finally {
      provider.refuse(B_ID, LONG_TARGET, false);
      await gate.dispose();
    }
  });

  test("a consented branch vetoed at Go starts only after a Retry reads the rule gone", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const target = fixture("veto");
    const view = ui(page);
    const gate = await gateCommandProcedure(page, "task.startTask");
    try {
      provider.answer(B_ID, TYPED, "unrelated_literal_signing");
      await typedGoal(page, client, target);
      await consent(page);
      provider.answer(B_ID, TYPED, "applicable_literal_signing");
      const goOps = provider.ops.length;
      await view.primary.click();
      await expect(view.line).toHaveText(signedCommitsBaseMessage(TYPED), { timeout: 20_000 });
      expect(provider.sent(B_ID, TYPED, goOps)).toContain("branch_rules:installation");
      await expect(view.primary).toBeDisabled();
      await expect(view.retry).toBeVisible();
      expect(gate.calls).toHaveLength(0);

      provider.answer(B_ID, TYPED, "unrelated_literal_signing");
      const retryOps = provider.ops.length;
      await view.retry.click();
      await expect(view.line).toHaveText("Will be created from develop when the goal starts.", {
        timeout: 20_000,
      });
      expect(
        provider.sent(B_ID, TYPED, retryOps).filter((command) => command.includes(":")),
      ).toEqual(["branch_rules:installation"]);
      expect(gate.calls).toHaveLength(0);
      await expect(view.primary).toBeEnabled();
      await view.primary.click();
      await expect.poll(() => gate.calls.length).toBe(1);
      await refuseStart(page, gate);
    } finally {
      await gate.dispose();
    }
  });

  for (const outcome of ["inventory_other_repository", "credential_rejected"] as const) {
    test(`a consented read answered ${outcome} never starts`, async ({ page }) => {
      test.setTimeout(120_000);
      const client = await apiClient(page);
      const target = fixture("misc");
      const view = ui(page);
      const gate = await gateCommandProcedure(page, "task.startTask");
      try {
        provider.answer(B_ID, TYPED, "unrelated_literal_signing");
        await typedGoal(page, client, target);
        await consent(page);
        provider.answer(B_ID, TYPED, outcome);
        const goOps = provider.ops.length;
        await view.primary.click();
        await expect(view.line).not.toHaveText(
          "Will be created from develop when the goal starts.",
          { timeout: 20_000 },
        );
        await expect(view.line).not.toHaveText(missingLine);
        // The provider's refusal, named by its class.
        await expect(view.line).toContainText(
          outcome === "credential_rejected" ? "(unauthorized)" : "(repository_identity_mismatch)",
        );
        expect(provider.sent(B_ID, TYPED, goOps)).toContain("branch_rules:installation");
        await nextFrame(page);
        expect(gate.calls).toHaveLength(0);
      } finally {
        provider.answer(B_ID, TYPED, "unrelated_literal_signing");
        await gate.dispose();
      }
    });
  }

  test("a signing rule or a refused credential on the typed branch offers no Create", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const client = await apiClient(page);
    const target = fixture("signing");
    const view = ui(page);
    for (const name of ["applicable_literal_signing", "ruleset_signing"] as const) {
      provider.answer(B_ID, TYPED, name);
      await typedGoal(page, client, target);
      await expect(view.line).toHaveText(signedCommitsBaseMessage(TYPED), { timeout: 20_000 });
      await expect(view.create).toHaveCount(0);
      await expect(view.primary).toBeDisabled();
    }
    provider.refuse(B_ID, TYPED);
    try {
      await typedGoal(page, client, fixture("misc"));
      await expect(view.line).not.toHaveText(missingLine, { timeout: 20_000 });
      await expect(view.line).toContainText("HTTP 401");
      await expect(view.create).toHaveCount(0);
      await expect(view.primary).toBeDisabled();
    } finally {
      provider.refuse(B_ID, TYPED, false);
    }
  });

  for (const name of [
    "ambiguous_signing_wildcard",
    "incomplete_pages",
    "held_inventory",
  ] as const) {
    test(`an undecided policy (${name}) leaves the branch missing, with no Create`, async ({
      page,
    }) => {
      test.setTimeout(120_000);
      const client = await apiClient(page);
      provider.answer(B_ID, TYPED, name);
      const opsBefore = provider.ops.length;
      const reply = typedCheckReply(page, TYPED);
      await typedGoal(page, client, fixture("misc"));
      await expect
        .poll(() => provider.sent(B_ID, TYPED, opsBefore))
        .toContain("branch_rules:installation");
      // The evidence answer itself has reached the page and been rendered.
      expect((await reply).ok()).toBe(true);
      await nextFrame(page);
      await expectMissingWithoutCreate(page);
    });
  }

  test("a runtime without branch-policy evidence sends none: an existing branch starts, a typed one stays missing", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const client = await apiClient(page);
    const target = fixture("misc");
    const view = ui(page);
    const gate = await gateCommandProcedure(page, "task.startTask");
    await runtime?.close();
    runtime = await connectRuntime(client, OLD_RUNTIME_CAPABILITIES);
    try {
      provider.answer(B_ID, TYPED, "unrelated_literal_signing");
      const opsBefore = provider.ops.length;
      await typedGoal(page, client, target);
      await expectMissingWithoutCreate(page);
      expect(provider.sent(B_ID, TYPED, opsBefore)).not.toContain("branch_rules:installation");

      const taskId = await createCodeTask(client, target);
      await openTask(page, taskId);
      await expect(view.rest).toHaveText("origin/main", { timeout: 20_000 });
      await typePair(page, "b", "develop");
      await expect(view.rest).toHaveText("b/develop");
      await expect(view.primary).toBeEnabled();
      await view.primary.click();
      await expect.poll(() => gate.calls.length).toBe(1);
      await refuseStart(page, gate);
      expect(provider.ops.slice(opsBefore).some((op) => op.evidence !== undefined)).toBe(false);
    } finally {
      await gate.dispose();
      await runtime.close();
      runtime = await connectRuntime(client, POLICY_RUNTIME_CAPABILITIES);
    }
  });

  test("an open second editor observes consent without a reload", async ({ page }) => {
    const client = await apiClient(page);
    const target = fixture("misc");
    provider.answer(B_ID, TYPED, "unrelated_literal_signing");
    const goalId = await typedGoal(page, client, target);
    await expect(ui(page).create).toBeVisible();
    const reader = await page.context().newPage();
    try {
      await openTask(reader, goalId);
      await expect(ui(reader).line).toHaveText(missingLine, { timeout: 20000 });
      await expect(ui(reader).primary).toBeDisabled();
      await consent(page);
      await expect(ui(reader).line).toHaveText(
        "Will be created from develop when the goal starts.",
        { timeout: 20000 },
      );
      await expect(ui(reader).primary).toBeEnabled();
    } finally {
      await reader.close();
    }
  });

  test("after retirement of the last remote, Other cannot select Code", async ({ page }) => {
    const client = await apiClient(page);
    const target = fixture("empty");
    const answer = await client.task.create.mutate({
      projectId: target.projectId,
      workflowId: target.workflowId,
      slug: "answer-only",
      title: "Other task",
      content: "A question.",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await openTask(page, answer.id);
    const code = page.getByTestId("task-setup-deliverable-code");
    await expect(code).toBeEnabled({ timeout: 20000 });
    // Seed retirement directly: the settings removal preflight deliberately
    // blocks projects with outstanding hook work or live execution claims.
    await client.e2e.historicalBranchFixture.mutate({
      kind: "retire",
      projectId: target.projectId,
      remoteId: target.bRemoteId,
    });
    await expect(code).toBeDisabled({ timeout: 20000 });
    expect(
      (await client.task.repositorySetup.query({ projectId: target.projectId, taskId: answer.id }))
        .remotes,
    ).toEqual([]);
  });

  test("one remote: the same consent through the branch field; a locked or scratch task offers none", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const client = await apiClient(page);
    const target = fixture("single");
    const view = ui(page);
    provider.answer(B_ID, TYPED, "unrelated_literal_signing");
    const goalId = await createGoal(client, target);
    await openTask(page, goalId);
    await expect(view.rest).toHaveText("develop", { timeout: 20_000 });
    await expect(view.pair).toHaveCount(0);
    await view.rest.click();
    await view.rest.fill(TYPED);
    await expect
      .poll(
        async () =>
          (await client.task.repositorySetup.query({ projectId: target.projectId, taskId: goalId }))
            .baseBranch,
      )
      .toBe(TYPED);
    await expect(view.create).toHaveText("Create from develop", { timeout: 20_000 });
    await grantAndSettle(page, TYPED);
    await expect(view.line).toHaveText("Will be created from develop when the goal starts.");

    // Observe Create before locking this open goal. Keep setup mounted
    // through lock delivery: remounting clears the typed intent itself.
    const locked = await createGoal(client, target);
    await openTask(page, locked);
    await expect(view.rest).toHaveText("develop", { timeout: 20_000 });
    await view.rest.click();
    const reply = typedCheckReply(page, TYPED);
    await view.rest.fill(TYPED);
    expect((await reply).ok()).toBe(true);
    await expect(view.create).toHaveText("Create from develop", { timeout: 20_000 });
    await expect(view.intent).toBeVisible();
    await expect(view.rest).toBeEnabled();
    await client.e2e.setSidebarTaskSource.mutate({
      projectId: target.projectId,
      taskId: locked,
      source: "schedule",
    });
    await expect(view.rest).toBeDisabled({ timeout: 20_000 });
    await expect(view.rest).toHaveValue(TYPED);
    await expect(view.line).toHaveText(`Branch "${TYPED}" does not exist on origin.`);
    await expect(view.create).toHaveCount(0);
    expect(
      (await client.task.repositorySetup.query({ projectId: target.projectId, taskId: locked }))
        .baseProvision,
    ).toBeNull();

    // A scratch task (an answer, no Git) has no Base branch row at all.
    const answer = await client.task.create.mutate({
      projectId: target.projectId,
      workflowId: target.workflowId,
      slug: `answer-${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`,
      title: "Answer only",
      content: "A question.",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await openTask(page, answer.id);
    await expect(page.getByTestId("task-setup-primary")).toBeVisible({ timeout: 20_000 });
    await expect(view.rest).toHaveCount(0);
    await expect(view.create).toHaveCount(0);
  });

  test("without Administration on the installation, the rules mint is refused and the branch stays missing", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const client = await apiClient(page);
    const repositories = [
      { id: Number(A_ID), fullName: `${org}/a` },
      { id: Number(B_ID), fullName: `${org}/b` },
    ];
    await registerGithubInstallation({
      installationId,
      permissions: { contents: "write", workflows: "write", metadata: "read" },
      repositories,
    });
    try {
      provider.answer(B_ID, TYPED, "unrelated_literal_signing");
      const opsBefore = provider.ops.length;
      const mintsBefore = (await readGithubMints(installationId)).length;
      await typedGoal(page, client, fixture("misc"));
      await expectMissingWithoutCreate(page);
      expect(provider.sent(B_ID, TYPED, opsBefore)).not.toContain("branch_rules");
      expect(provider.sent(B_ID, TYPED, opsBefore)).not.toContain("branch_rules:installation");
      const refused = (await readGithubMints(installationId))
        .slice(mintsBefore)
        .filter((mint) => mint.status === 422);
      expect(refused.length).toBeGreaterThan(0);
      expect(refused.every((mint) => mint.permissions?.administration === "read")).toBe(true);
    } finally {
      await registerGithubInstallation({
        installationId,
        permissions: { ...INSTALLATION_PERMISSIONS },
        repositories,
      });
    }
  });
});
