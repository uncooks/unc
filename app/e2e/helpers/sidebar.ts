import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Opens the quick-create-task popover for a project from the left sidebar.
 * Assumes the page is authenticated and on a route that renders the sidebar
 * (e.g. `/`). Quick-create controls are revealed on project-row hover.
 */
export async function openQuickCreate(page: Page, projectId: string): Promise<void> {
  // Scoped to what is on screen: the Tasks pane stays mounted (`hidden`) under
  // every other sidebar mode, so in another pane its project row and `+`
  // are a first, invisible match.
  const projectLink = page.getByTestId(`sidebar-project-link-${projectId}`).locator("visible=true");
  await expect(projectLink).toBeVisible({ timeout: 10_000 });
  const trigger = page
    .getByTestId(`sidebar-row-actions-${projectId}`)
    .locator("visible=true")
    .getByTestId("quick-create-trigger");
  // A click that lands on the server-rendered trigger before hydration opens
  // nothing, so click again until the popover is open. Never click an open one:
  // the trigger toggles it.
  await expect(async () => {
    await projectLink.hover();
    if ((await trigger.getAttribute("aria-expanded", { timeout: 2_000 })) !== "true") {
      await trigger.click({ timeout: 2_000 });
    }
    await expect(trigger).toHaveAttribute("aria-expanded", "true", { timeout: 2_000 });
  }).toPass({ timeout: 10_000 });
  // The form is a lazy chunk behind a skeleton.
  await expect(page.getByRole("button", { name: "Create & open" })).toBeVisible({
    timeout: 20_000,
  });
}

/**
 * Hovers a sidebar task row so its row-hover-revealed action button (queue /
 * dequeue) becomes interactable. `TaskRow` (`app-sidebar-left.tsx`) renders
 * the action button as a *sibling* of the task `Link`, both inside the same
 * `group/task-row` `<li>` — hovering the link's own anchor still sets `:hover`
 * on that ancestor `<li>`, so the sibling button's `group-hover/task-row`
 * opacity toggle fires without needing `force: true`.
 */
export async function hoverTaskRow(page: Page, taskId: string): Promise<void> {
  const taskLink = page.getByTestId(`sidebar-task-link-${taskId}`).first();
  await expect(taskLink).toBeVisible({ timeout: 10_000 });
  await taskLink.hover();
}

/**
 * Hovers a sidebar task row until `control`, one of its `.reveal` actions, is
 * visible. Rendered rows still move while the pane's other reads land (another
 * project's rows landing above them, for one), and a row that moved out
 * from under the pointer hides its controls again. Each attempt hovers the row
 * where it is now.
 */
export async function revealRowControl(row: Locator, control: Locator): Promise<void> {
  await expect(row).toBeVisible({ timeout: 10_000 });
  await expect(async () => {
    await row.hover({ timeout: 2_000 });
    await expect(control).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}

/**
 * Hovers a sidebar project row so its row-hover-revealed buttons (archive
 * toggle, quick-create, settings) become interactable — same
 * `group/project-row` opacity-on-hover pattern as `hoverTaskRow`. Until
 * hovered, those controls sit at `opacity-0 pointer-events-none`, so a raw
 * `.click()` retries forever with "element intercepts pointer events" against
 * the row `<div>` underneath it. (Pane switching goes through
 * `switchSidebarMode` below, not a hover-revealed row toggle.)
 */
export async function hoverProjectRow(page: Page, projectId: string): Promise<void> {
  const projectLink = page.getByTestId(`sidebar-project-link-${projectId}`).first();
  await expect(projectLink).toBeVisible({ timeout: 10_000 });
  // Each project section holds three skeleton rows until its tasks load, then
  // shrinks to its rows or "No tasks yet". A hover taken before that lands on
  // a row that then moves out from under the pointer, and the revealed
  // controls hide again.
  await expect(
    page.locator('[data-slot="sidebar-container"][data-side="left"] [data-slot="skeleton"]'),
  ).toHaveCount(0, { timeout: 10_000 });
  await projectLink.hover();
}

/**
 * Switches the left sidebar's mode rail (`AppSidebarLeft`'s `SidebarMode`) to
 * the given pane and waits for the rail button to report `aria-pressed`.
 * Source panes mount only while selected; overflow sources are reached through More.
 */
export async function switchSidebarMode(
  page: Page,
  mode: "user" | "slack" | "github" | "gitlab" | "webhook" | "schedule" | "docs",
): Promise<void> {
  const modeBtn = page.getByTestId(`sidebar-mode-${mode}`);
  const rail = page.getByRole("navigation", { name: "Sidebar modes" });
  await expect(rail).toBeVisible({ timeout: 10_000 });
  const railButton = rail.getByTestId(`sidebar-mode-${mode}`);
  const more = rail.getByTestId("sidebar-mode-more");
  await expect(railButton.or(more).first()).toBeVisible({ timeout: 10_000 });
  const inOverflow = !(await railButton.isVisible());
  if (inOverflow) {
    await expect(more).toBeVisible({ timeout: 10_000 });
    if ((await more.getAttribute("aria-expanded")) !== "true") {
      await expect(page.getByRole("menu")).toBeHidden();
      await more.click();
    }
  }
  await expect(modeBtn).toBeVisible({ timeout: 10_000 });
  await modeBtn.click();
  if (inOverflow)
    await expect(page.getByTestId("sidebar-mode-more")).toHaveAttribute("aria-pressed", "true");
  else await expect(modeBtn).toHaveAttribute("aria-pressed", "true");
}

/**
 * Opens the project settings modal from a sidebar project row's gear button
 * (`sidebar-project-settings-${projectId}`). The gear is hover-revealed
 * (wrapped in a `.reveal` span, `visibility:hidden` until the
 * row's `.itm` ancestor is hovered), so the row is hovered first via
 * `hoverProjectRow`. Waits for the modal's General tab — the project
 * default — before optionally switching to `tab`.
 *
 * Requires a sidebar-rendering page (`/` or a project URL) with the project
 * already listed. `tab` is one of: general | memories | workflows | loops |
 * rules | integrations | analytics.
 *
 * NOTE: the `settings-modal-tab-*` testids live on the desktop side-rail
 * (`sm:` and up); below `sm` the shell swaps to a `Select` tab-picker without
 * them. These helpers assume the desktop viewport the Playwright project uses.
 */
export async function openProjectSettings(
  page: Page,
  projectId: string,
  tab?: string,
): Promise<void> {
  await hoverProjectRow(page, projectId);
  // `.first()` for the same reason as `hoverProjectRow`: the Tasks pane is always
  // mounted (CSS-hidden when inactive), so in a non-tasks sidebar mode a second,
  // hidden copy of this gear exists — scope to the first to avoid a strict-mode
  // multi-match when this shared helper is reused outside the default pane.
  await page.getByTestId(`sidebar-project-settings-${projectId}`).first().click();
  await expect(page.getByTestId("settings-modal-tab-general")).toBeVisible({
    timeout: 10_000,
  });
  if (tab) {
    await page.getByTestId(`settings-modal-tab-${tab}`).click();
  }
}

/**
 * Opens the org settings modal from the org group header
 * (`sidebar-org-settings-${accountSlug}`, always visible — not hover-gated).
 * Optionally switches to `tab` (projects | members | runtimes | settings).
 *
 * Requires a sidebar-rendering page (`/` or a project URL). NOTE: the sidebar
 * drops projectless orgs (`app-sidebar-left.tsx` filters org groups to
 * `projects.length > 0`), so the header only exists once the org has ≥1 project.
 * To reach a fresh org's settings, go via `openAccountSettings(page,
 * "organizations")` → `account-org-link` instead.
 */
export async function openOrgSettings(
  page: Page,
  accountSlug: string,
  tab?: string,
): Promise<void> {
  await page.getByTestId(`sidebar-org-settings-${accountSlug}`).click();
  if (tab) {
    await page.getByTestId(`settings-modal-tab-${tab}`).click();
  }
}

/**
 * Opens the account settings modal through the sidebar footer menu's profile card
 * (`sidebar-account-menu-trigger`, always visible). Optionally switches to `tab`
 * (profile | preferences | analytics | runtimes | organizations | notifications).
 *
 * Requires a sidebar-rendering page (`/` or a project URL).
 */
export async function openAccountSettings(page: Page, tab?: string): Promise<void> {
  await page.getByTestId("sidebar-account-menu-trigger").click();
  await page.getByTestId("sidebar-account-menu-profile").click();
  if (tab) {
    await page.getByTestId(`settings-modal-tab-${tab}`).click();
  }
}

/**
 * Asserts one row of the task's composite state as the right sidebar shows it:
 * the `Task #N` heading's tooltip (`TaskStateDetailRows`). Labels are the row
 * names — `Needs attention`, `Activity`, `Outcome` (closure cause), `Plan`,
 * `Review` (assess mode, e.g. `Dormant`), `Mode`. The state arrives live, so it
 * re-hovers until the row reads `value`, then moves the pointer off so the
 * tooltip does not cover what the test does next.
 */
export async function expectTaskStateRow(
  page: Page,
  label: string,
  value: string,
  timeout = 20_000,
): Promise<void> {
  const heading = page.getByTestId("task-section-heading").locator("visible=true");
  const row = page
    .locator('[data-slot="tooltip-content"] dt')
    .filter({ hasText: new RegExp(`^${label}:$`) })
    .locator("xpath=following-sibling::dd[1]");
  await expect(async () => {
    await heading.hover({ timeout: 2_000 });
    await expect(row).toHaveText(value, { timeout: 2_000 });
  }).toPass({ timeout });
  await page.mouse.move(0, 0);
}

/**
 * Opens the shared task drawer from the right sidebar's `Task #N` heading and
 * returns it. The heading opens the same drawer a task ref does.
 */
export async function openSidebarTaskDrawer(page: Page): Promise<Locator> {
  await page.getByTestId("task-section-heading").locator("visible=true").click();
  const drawer = page
    .locator('[data-slot="drawer-content"]')
    .filter({ has: page.getByTestId("task-drawer-open-full-page") });
  await expect(drawer).toBeVisible({ timeout: 20_000 });
  return drawer;
}
