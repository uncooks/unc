import { connectFakeRuntime, diffSnapshotFixture } from "./helpers/fake-runtime";
import { test, expect, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gotoResolved } from "./helpers/nav";
import { expectAnchoredPopup } from "./helpers/popup-hover";
import { unroute } from "./helpers/routes";
import type { ScopeDiff } from "@/lib/diff-snapshot";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

function uniqueSuffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

const FIXTURE_REPO_ID = "1";
const SHA = "7094b08c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60";
/** A second commit whose diffs the runtime dropped for being past its cap. */
const BIG_SHA = "b19a2c4d6e8f0a1b2c3d4e5f60718293a4b5c6d7";
/** A third commit with one file past the synchronous tokenize gate. */
const LARGE_FILE_SHA = "c2ab3d5e7f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c";
const LARGE_FILE_LINES = 1200;
/** An amend pair: the same subject, the earlier sha replaced by the later one. */
const PRE_AMEND_SHA = "d3bc4e6f8a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d";
const AMENDED_SHA = "e4cd5f7a9b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e";

const CHANGED_FILES = [
  {
    path: "app/src/server/mcp/register-tools.ts",
    kind: "modified" as const,
    additions: 12,
    deletions: 3,
    old: Array.from({ length: 100 }, (_, i) =>
      i === 9
        ? "const before = 1;"
        : i === 10
          ? "const changed = 2;"
          : i === 11
            ? "const after = 4;"
            : `context ${String(i + 1)}`,
    ).join("\n"),
    diff: [
      "diff --git a/app/src/server/mcp/register-tools.ts b/app/src/server/mcp/register-tools.ts",
      "--- a/app/src/server/mcp/register-tools.ts",
      "+++ b/app/src/server/mcp/register-tools.ts",
      "@@ -10,3 +10,3 @@",
      " const before = 1;",
      "-const changed = 2;",
      "+const changed = 3;",
      " const after = 4;",
      "",
    ].join("\n"),
  },
  {
    path: "app/drizzle/migrations/20260101120000_add_column/migration.sql",
    kind: "added" as const,
    additions: 1,
    deletions: 0,
    diff: [
      "diff --git a/app/drizzle/migrations/20260101120000_add_column/migration.sql b/app/drizzle/migrations/20260101120000_add_column/migration.sql",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/app/drizzle/migrations/20260101120000_add_column/migration.sql",
      "@@ -0,0 +1 @@",
      "+ALTER TABLE tasks ADD COLUMN note text;",
      "",
    ].join("\n"),
  },
];

/**
 * Open the commit drawer from its transcript row. The transcript is windowed:
 * scroll to its top until the row mounts.
 */
async function openCommitDrawer(
  page: Page,
  message = "feat: e2e commit under review",
): Promise<void> {
  const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
  const commit = page.getByText(message, { exact: false }).first();
  await expect
    .poll(async () => {
      await viewport.evaluate((element) => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -10000, bubbles: true }));
        element.scrollTop = 0;
      });
      return commit.count();
    })
    .toBe(1);
  await commit.click();
  // The drawer's own expand control.
  await expect(page.getByRole("button", { name: "Expand drawer" })).toBeVisible({
    timeout: 20_000,
  });
}

/** Collapsed manifest -> full review surface. */
async function enterReview(page: Page): Promise<void> {
  // On a page that just narrowed, the docked task panel is briefly a drawer with the same button.
  await page
    .locator('[data-slot="drawer-content"]')
    .getByRole("button", { name: "Expand drawer" })
    .click();
  await expect(page.getByRole("button", { name: "Collapse drawer" })).toBeVisible();
}

async function revealFromNavigator(page: Page, body: string) {
  await page
    .getByTestId("comment-bar")
    .getByRole("button", { name: /^\d+ comments?$/ })
    .click();
  await page.locator(".comment-navigator-item").filter({ hasText: body }).click();
}

test.describe("Commit drawer — manifest, review surface, comments", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let taskId = "";

  test.beforeAll(async ({ request }, testInfo) => {
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-commitrev-${unique}@example.com`,
      password: "password12345",
      handle: `pwcommitrev-${unique}`,
      organizationHandle: `commitrev-e2e-org-${unique}`,
    });
  });

  test("setup: create project/task and seed a commit artifact", async ({ page }) => {
    const origin = projectBaseURL();

    await page.goto("/login");
    await page.getByTestId("login-email").fill(seed.email);
    await page.getByTestId("login-password").fill(seed.password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("/home");
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);
    const unique = uniqueSuffix();

    const project = await client.e2e.seedRepositoryProject.mutate({
      accountId: seed.organizationId,
      slug: `commitrev-test-${unique}`,
      repo: {
        repoUrl: "https://github.com/torvalds/linux",
        defaultBranch: "master",
        gitProvider: "github",
        forgeRepoId: FIXTURE_REPO_ID,
        gitToken: "test-placeholder-token",
      },
    });
    projectId = project.id;

    const coordinator = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinator) throw new Error("Failed to create coordinator role");

    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: coordinator.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");

    const task = await client.task.create.mutate({
      projectId,
      workflowId: workflow.id,
      slug: `task-commitrev-${unique}`,
      title: "Test task for the commit review drawer",
      content: "Test task content",
      requirePlanApproval: false,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    taskId = task.id;

    const incarnation = crypto.randomUUID();
    const runtime = await connectFakeRuntime(client, origin, { ackCommands: true });
    const agent = await client.e2e.injectAgent.mutate({
      projectId,
      taskId,
      roleId: coordinator.id,
      wireName: "coordinator",
      state: "working",
      runtimeId: runtime.runtimeId,
      pid: 4242,
      turnIncarnationId: incarnation,
      seedLifecycle: true,
    });
    runtime.rememberAgentIdentity(String(agent.agentId), {
      executionGeneration: 0,
      spawnIncarnationId: incarnation,
      turnEpoch: 0,
    });
    const identity = { agentId: String(agent.agentId), generation: 0, incarnation };
    await runtime.uploadDiffSnapshot({
      ...identity,
      seq: 1,
      ...diffSnapshotFixture("commit", CHANGED_FILES, SHA),
    });
    await runtime.uploadDiffSnapshot({
      ...identity,
      seq: 2,
      ...diffSnapshotFixture(
        "commit",
        [
          {
            path: "app/src/huge-a.ts",
            kind: "modified",
            additions: 9000,
            deletions: 12,
            omitted: ["diff"],
          },
          {
            path: "app/src/huge-b.ts",
            kind: "added",
            additions: 34_223,
            deletions: 0,
            omitted: ["diff"],
          },
        ],
        BIG_SHA,
      ),
    });
    await runtime.uploadDiffSnapshot({
      ...identity,
      seq: 3,
      ...diffSnapshotFixture(
        "commit",
        [
          {
            path: "app/src/large.ts",
            kind: "added",
            additions: LARGE_FILE_LINES,
            deletions: 0,
            diff: `@@ -0,0 +1,${LARGE_FILE_LINES} @@\n${Array.from({ length: LARGE_FILE_LINES }, (_, i) => `+export const value${i} = ${i};`).join("\n")}\n`,
          },
        ],
        LARGE_FILE_SHA,
      ),
    });
    await runtime.uploadDiffSnapshot({ ...identity, seq: 4, ...diffSnapshotFixture("task", []) });
    await runtime.close();

    const seeded = await client.e2e.injectCommitArtifact.mutate({
      projectId,
      taskId,
      sha: SHA,
      branch: "unc/commit-review-454/coordinator",
      message: "feat: e2e commit under review",
      changedFiles: CHANGED_FILES.map(({ diff: _diff, ...file }) => file),
    });
    expect(seeded.artifactId).toBeTruthy();

    // A change past the runtime's TOTAL cap: the file list survived and every
    // body was dropped. Routine for a whole task, and the branch of the review
    // surface that used to print "No textual changes." per file.
    const big = await client.e2e.injectCommitArtifact.mutate({
      projectId,
      taskId,
      sha: BIG_SHA,
      branch: "unc/commit-review-454/coordinator",
      message: "feat: e2e commit past the size cap",
      changedFiles: [
        { path: "app/src/huge-a.ts", kind: "modified", additions: 9000, deletions: 12 },
        { path: "app/src/huge-b.ts", kind: "added", additions: 34_223, deletions: 0 },
      ],
    });
    expect(big.artifactId).toBeTruthy();

    // Past the sync gate, so its tokens come from the worker.
    const large = await client.e2e.injectCommitArtifact.mutate({
      projectId,
      taskId,
      sha: LARGE_FILE_SHA,
      branch: "unc/commit-review-454/coordinator",
      message: "feat: e2e commit with a large file",
      changedFiles: [
        {
          path: "app/src/large.ts",
          kind: "added",
          additions: LARGE_FILE_LINES,
          deletions: 0,
        },
      ],
    });
    expect(large.artifactId).toBeTruthy();
  });

  test("PR tooltip stays outside its row and tracks viewport collisions on mouse and touch", async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    await loginViaApi(page, seed);
    const cookie = (await page.context().cookies())
      .map((item) => `${item.name}=${item.value}`)
      .join("; ");
    const client = createTrpcClient(projectBaseURL(), cookie);
    const artifact = await client.e2e.injectPrArtifact.mutate({
      projectId,
      forgeRepoId: FIXTURE_REPO_ID,
      taskId,
      prNumber: 701,
      prUrl: "https://github.com/torvalds/linux/pull/701",
      providerId: "701",
      ciState: "failure",
    });
    const { jsonValueSchema, isJsonObject } = await import("../src/lib/json-value");
    for (const touch of [false, true]) {
      const context = await browser.newContext({
        hasTouch: touch,
        viewport: { width: 1280, height: 560 },
      });
      const view = await context.newPage();
      try {
        await loginViaApi(view, seed);
        await view.route(/\/api\/trpc\/.*task\.artifactSlice/, async (route) => {
          const response = await route.fetch();
          const data = jsonValueSchema.parse(await response.json());
          const enrich = (value: import("../src/lib/json-value").JsonValue): void => {
            if (Array.isArray(value)) {
              value.forEach(enrich);
              return;
            }
            if (!isJsonObject(value)) return;
            if (
              value.id === artifact.artifactId &&
              value.refData !== undefined &&
              isJsonObject(value.refData)
            ) {
              value.refData.ci_job_0 = "running";
              value.refData.ciRun = {
                pipelineId: 701,
                jobs: Object.fromEntries(
                  Array.from({ length: 12 }, (_, i) => [
                    `job-${i}`,
                    { name: `job-${i}`, status: i === 0 ? "running" : "failure" },
                  ]),
                ),
              };
              value.refData.merge_conflict = "true";
              value.refData.merge_conflict_err = "Conflict with main";
            }
            Object.values(value).forEach(enrich);
          };
          enrich(data);
          await route.fulfill({ response, json: data });
        });
        await gotoResolved(view, `${projectBaseURL()}/api/go/task/${taskId}`);
        const row = view.getByTestId("pr-row");
        await expect(row).toBeVisible();
        const line = row.getByTestId("pr-ci-status-line");
        await expect(line).toBeVisible();
        const alignment = await row.evaluate((element) => {
          const line = element
            .querySelector('[data-testid="pr-ci-status-line"]')
            ?.getBoundingClientRect();
          const icon = element.querySelector("svg")?.getBoundingClientRect();
          const dot = element.querySelector('[data-testid="pr-ci-dot"]')?.getBoundingClientRect();
          return line && icon && dot
            ? { left: line.left - icon.left, right: line.right - dot.right }
            : null;
        });
        expect(alignment).not.toBeNull();
        expect(Math.abs(alignment?.left ?? 999)).toBeLessThanOrEqual(1);
        expect(Math.abs(alignment?.right ?? 999)).toBeLessThanOrEqual(1);
        if (touch) await row.tap();
        else await row.hover();
        const popup = view.locator('[data-slot="tooltip-content"]');
        await expect(popup).toContainText("job-11");
        await expect
          .poll(async () => {
            const trigger = await row.boundingBox();
            const box = await popup.boundingBox();
            if (!trigger || !box) return -999;
            return trigger.x - box.x - box.width;
          })
          .toBeGreaterThan(0);
        const box = await popup.boundingBox();
        if (!box) throw new Error("PR tooltip missing");
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(560);
        await expect
          .poll(async () => {
            const trigger = await row.boundingBox();
            const arrow = await popup.locator('[data-slot="tooltip-arrow"]').boundingBox();
            return trigger && arrow
              ? Math.abs(trigger.y + trigger.height / 2 - arrow.y - arrow.height / 2)
              : 999;
          })
          .toBeLessThan(5);
        await view.mouse.move(640, 10);
        if (touch) await view.locator("body").tap({ position: { x: 640, y: 10 } });
        await expect(popup).toHaveCount(0);
        const commit = view
          .locator("button.sb-row")
          .filter({ hasText: "feat: e2e commit under review" });
        if (touch) await commit.tap();
        else await commit.hover();
        await expect(popup).toContainText("Commit:");
        const commitBox = await commit.boundingBox();
        const tooltipBox = await popup.boundingBox();
        if (!commitBox || !tooltipBox) throw new Error("Commit tooltip missing");
        expect(tooltipBox.x + tooltipBox.width).toBeLessThan(commitBox.x);
      } finally {
        // A live refetch can still be inside the artifact route; closing the
        // context under it fails the test after every assertion passed.
        await view.unrouteAll({ behavior: "ignoreErrors" });
        await context.close();
      }
    }
  });

  test("compact drawer is a manifest: status letters, per-file counts, inline peek", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await openCommitDrawer(page);

    // Commit-level roll-up, summed from the per-file numstat.
    await expect(page.getByText("2 files ·", { exact: false })).toBeVisible();
    await expect(page.getByText("+13", { exact: false }).first()).toBeVisible();

    // The identity lives in the drawer HEADER, once. The unpinned sha is text; the
    // branch is history, so it reads as text rather than linking to whatever
    // the project's current repository holds under that name today.
    await expect(page.getByTestId("commit-drawer-sha-text")).toHaveText(/7094b08/);
    await expect(page.getByTestId("commit-drawer-sha-link")).toHaveCount(0);
    await expect(page.getByTestId("commit-drawer-branch")).toContainText(
      "unc/commit-review-454/coordinator",
    );
    await expect(page.getByTestId("commit-drawer-branch-link")).toHaveCount(0);
    // The short sha is shown; the full one is what gets copied.
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByTestId("commit-drawer-sha-text").hover();
    await page.getByRole("button", { name: "Copy commit sha", exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(SHA);
    // The kind names the strip; the commit message is the title.
    const header = page.locator('[data-slot="ref-header"]');
    await expect(header.locator('[data-slot="ref-header-kind"]')).toHaveText("Commit");
    await expect(header.locator('[data-slot="drawer-title"]')).toHaveText(
      "feat: e2e commit under review",
    );

    const modified = page.getByTestId("commit-file-app/src/server/mcp/register-tools.ts");
    const added = page.getByTestId(
      "commit-file-app/drizzle/migrations/20260101120000_add_column/migration.sql",
    );
    await expect(modified.locator(".chip.min")).toHaveText("M");
    await expect(added.locator(".chip.min")).toHaveText("A");
    await expect(modified).toContainText("+12");
    await expect(modified).toContainText("−3");

    // Every file starts collapsed — no diff body is on screen until asked for.
    await expect(page.locator(".diff-line")).toHaveCount(0);
    await modified.click();
    await expect(page.locator(".diff-line").first()).toBeVisible();
    await expect(page.getByTestId("diff-snapshot-time")).toHaveCount(1);
    // A peek takes no comments, so its new gutter keeps no pin lane.
    const gutterWidths = await page
      .locator(".diff-line")
      .first()
      .evaluate((row) =>
        [...row.querySelectorAll("td.diff-gutter")].map(
          (cell) => cell.getBoundingClientRect().width,
        ),
      );
    expect(gutterWidths).toHaveLength(2);
    expect(Math.abs((gutterWidths[0] ?? 0) - (gutterWidths[1] ?? 0))).toBeLessThanOrEqual(0.5);
    // Clicking again closes the peek.
    await modified.click();
    await expect(page.locator(".diff-line")).toHaveCount(0);
  });

  test("Review preserves the peeked file after a prior scope switch", async ({ page }) => {
    await loginViaApi(page, seed);
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await openCommitDrawer(page);
    await enterReview(page);
    await page.getByTestId("diff-scope-task").click();
    await page.getByRole("button", { name: "Collapse drawer" }).click();
    await page
      .getByTestId("commit-file-app/drizzle/migrations/20260101120000_add_column/migration.sql")
      .click();
    await expect(page.locator(".diff-line").first()).toBeVisible();
    await expect(page.getByTestId("diff-snapshot-time")).toHaveCount(1);
    await enterReview(page);
    await expect(page.getByTestId("diff-scope-commit")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("diff-file-subheader")).toContainText("migration.sql");
    await expect(
      page.getByTestId("diff-file-subheader").getByTestId("diff-line-counts"),
    ).toHaveText("+1 −0");
    await expect(page.getByTestId("diff-snapshot-time")).toHaveCount(1);
  });

  test("the download control writes a patch of what the drawer is showing", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await openCommitDrawer(page);

    const downloadPromise = page.waitForEvent("download");
    await page.getByTestId("diff-drawer-download-patch").click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(`${SHA}.patch`);

    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const patch = Buffer.concat(chunks).toString("utf8");

    expect(patch).toContain("diff --git a/app/src/server/mcp/register-tools.ts");
    expect(patch).toContain(
      "diff --git a/app/drizzle/migrations/20260101120000_add_column/migration.sql",
    );
    expect(patch).toContain("+ALTER TABLE tasks ADD COLUMN note text;");

    // Same control, still there once the drawer becomes the review surface.
    await enterReview(page);
    await expect(page.getByTestId("diff-drawer-download-patch")).toBeVisible();
  });

  test("Review expands the drawer into the scope-switching review surface", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await openCommitDrawer(page);

    await enterReview(page);

    // Only uploaded scopes are offered; there is no uncommitted snapshot.
    await expect(page.getByTestId("diff-scope-commit")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("diff-scope-uncommitted")).toHaveCount(0);

    // The header identifies the persisted capture once.
    await expect(page.getByTestId("diff-snapshot-time")).toHaveCount(1);

    // The file tree lists both files, and the first is selected by default.
    await expect(page.getByTestId("diff-file-app/src/server/mcp/register-tools.ts")).toBeVisible();
    await expect(page.locator(".diff-line").first()).toBeVisible();

    const subheader = page.getByTestId("diff-file-subheader");
    await expect(subheader.getByTestId("diff-line-counts")).toHaveText("+12 −3");
    const root = page.getByTestId("diff-review-root");
    await root.focus();
    await page.keyboard.press("t");
    const search = page.getByRole("textbox", { name: "Filter changed files" });
    await expect(search).toBeFocused();
    await search.fill("MIGRATION.SQL");
    await expect(page.getByTestId("diff-file-app/src/server/mcp/register-tools.ts")).toHaveCount(0);
    await expect(subheader).toContainText("register-tools.ts");
    await search.fill("no-matches");
    await expect(page.getByText("No matching files.")).toBeVisible();
    await page.getByRole("button", { name: "Clear file filter" }).click();
    await expect(search).toHaveValue("");
    await root.focus();
    await page.keyboard.press("f");
    await expect(search).toBeFocused();
    await page.keyboard.type("tf");
    await expect(search).toHaveValue("tf");
    await search.fill("");
    const searchBox = await page.getByTestId("diff-search-row").boundingBox();
    const headerBox = await subheader.boundingBox();
    if (!searchBox || !headerBox) throw new Error("Diff subheaders missing");
    expect(Math.abs(searchBox.height - headerBox.height)).toBeLessThan(1);
    expect(Math.abs(searchBox.y - headerBox.y)).toBeLessThan(1);
    await expect(page.getByTestId("diff-content-padding")).toHaveCSS("padding-bottom", "16px");

    // An empty task capture explains its clean branch without an empty tree.
    await page.getByTestId("diff-scope-task").click();
    await expect(page.getByTestId("diff-scope-task")).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByText("No changes on this task’s branch yet.", { exact: true }),
    ).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("diff-resize-handle")).toHaveCount(0);

    await page.getByTestId("diff-scope-commit").click();
    await expect(page.locator(".diff-line").first()).toBeVisible();
  });

  test("a line comment lives at its anchor, and Send delivers it to the coordinator", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await openCommitDrawer(page);
    await enterReview(page);
    await expect(page.locator(".diff-line").first()).toBeVisible();

    // Clicking a line's new number opens an editor anchored to that line.
    await page.locator('.diff-review-pane [data-diff-side="new"][data-diff-line]').first().click();
    const editor = page
      .locator(".diff-widget-content")
      .getByRole("textbox", { name: "What should change?" });
    await expect(editor).toBeVisible();

    // An unwritten comment is not an item in the batch — no empty row appears
    // while it is being typed.
    await expect(page.getByTestId("diff-review-submit")).toBeDisabled();

    await editor.fill("This branch is unreachable — drop it.");
    await editor.press("ControlOrMeta+Enter");

    // Now it is in the batch, and its file is marked in the tree.
    const submit = page.getByTestId("diff-review-submit");
    await expect(submit).toBeEnabled();
    await expect(
      page.locator(
        '[data-comment-rail="left"] [data-comment-rail-pin="app/src/server/mcp/register-tools.ts"]',
      ),
    ).toBeVisible();

    await submit.click();

    // The drawer closes on submit, and the transcript records that a person
    // commented.
    await expect(page.getByTestId("diff-review-root")).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByTestId("diff-review-submit")).toHaveCount(0);
    await expect(page.getByText("Commented on commit 7094b08", { exact: false })).toBeVisible({
      timeout: 20_000,
    });
  });

  test("context lines take new-side comments only, and the navigator reveals deferred context across files", async ({
    page,
  }) => {
    const submits = captureReviewSubmits(page);
    let deferredReads = 0;
    page.on("request", (request) => {
      if (request.url().includes("diff.getFileDiff")) deferredReads++;
    });
    await page.route("**/api/trpc/**", async (route) => {
      if (!route.request().url().includes("diff.getScopeDiff")) return route.fallback();
      const response = await route.fetch();
      const payload = (await response.json()) as { result?: { data?: { json?: ScopeDiff } } }[];
      for (const entry of payload)
        for (const file of entry.result?.data?.json?.files ?? []) {
          if (file.path === "app/src/server/mcp/register-tools.ts") {
            file.bodyDeferred = true;
            file.diff = null;
          }
        }
      await route.fulfill({ response, json: payload });
    });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await openCommitDrawer(page);
    await enterReview(page);
    const root = page.getByTestId("diff-review-root");
    const editor = root.getByRole("textbox", { name: "What should change?" });
    // Comments anchor to the new text: a context line's old number and a
    // deleted line's number open nothing.
    await root.locator('[data-diff-side="old"][data-diff-line="10"]').click();
    await root.locator('[data-diff-side="old"][data-diff-line="11"]').click();
    await expect(editor).toHaveCount(0);
    await root.locator('[data-diff-side="new"][data-diff-line="10"]').click();
    await expect(editor).toBeEmpty();
    await editor.fill("Review the new side.");
    await root
      .getByTestId("comment-card")
      .getByRole("button", { name: "Save", exact: true })
      .click();
    // Save finishes the comment and closes its card.
    await expect(editor).toHaveCount(0);
    await root.locator('[data-diff-side="old"][data-diff-line="10"]').click();
    await expect(editor).toHaveCount(0);
    // The saved comment's badge covers its number and reopens it.
    await root.locator('[data-comment-rail="new"] [data-comment-rail-pin]').click();
    await expect(editor).toContainText("Review the new side.");
    await editor.press("Escape");
    await expect(root.locator('[data-comment-rail="old"]')).toHaveCount(0);
    await expect(root.locator('[data-comment-rail="new"] [data-comment-rail-pin]')).toHaveCount(1);
    await root.getByTestId("diff-load-file").last().click();
    await root.getByTestId("diff-expand-all").last().click();
    await root.locator('[data-diff-side="new"][data-diff-line="80"]').click();
    await editor.fill("Inspect this hidden context.");
    await editor.press("Escape");
    await root
      .getByTestId("diff-file-app/drizzle/migrations/20260101120000_add_column/migration.sql")
      .click();
    await expect(root.locator('[data-diff-line="80"]')).toHaveCount(0);
    await revealFromNavigator(page, "Inspect this hidden context.");
    await expect(root.getByTestId("diff-file-subheader")).toContainText("register-tools.ts");
    await expect(root.locator('[data-diff-side="new"][data-diff-line="80"]')).toBeVisible();
    await expect(editor).toContainText("Inspect this hidden context.");
    await expect(editor).not.toBeFocused();
    await expect(root).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
    await expect(root).toBeVisible();
    await revealFromNavigator(page, "Inspect this hidden context.");
    expect(deferredReads).toBeGreaterThan(0);
    await page.getByTestId("diff-review-submit").click();
    await expect(root).toHaveCount(0, { timeout: 15_000 });
    expect(submits).toHaveLength(1);
    expect(submits[0]).not.toContain('"side":"old"');
    expect(submits[0]).toContain('"side":"new"');
    expect(submits[0]).toContain('"line":80');
    expect(submits[0]).toContain('"body":"Review the new side."');
  });

  test("snapshot refresh keeps unavailable and deleted-file drafts editable through the navigator", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await loginViaApi(page, seed);
    const cookies = (await page.context().cookies())
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
    const client = createTrpcClient(projectBaseURL(), cookies);
    const initial = await client.diff.getScopeDiff.query({
      projectId,
      taskId,
      scope: "commit",
      sha: SHA,
    });
    const later = await client.diff.getScopeDiff.query({
      projectId,
      taskId,
      scope: "commit",
      sha: BIG_SHA,
    });
    const path = "app/src/server/mcp/register-tools.ts";
    let version: "initial" | "shortened" | "missing" = "initial";
    await page.route("**/api/trpc/**", async (route) => {
      const url = new URL(route.request().url());
      if (!url.pathname.includes("diff.getScopeDiff")) return route.fallback();
      const inputs = JSON.parse(url.searchParams.get("input") ?? "{}") as Record<
        string,
        { json?: { scope?: string } }
      >;
      const response = await route.fetch();
      const payload = (await response.json()) as { result?: { data?: { json?: ScopeDiff } } }[];
      for (const [index, entry] of payload.entries()) {
        if (inputs[String(index)]?.json?.scope !== "task" || !entry.result?.data) continue;
        entry.result.data.json = {
          ...initial,
          snapshotId: version === "initial" ? initial.snapshotId : later.snapshotId,
          files: initial.files.flatMap((file) => {
            if (file.path !== path || version === "initial") return [file];
            if (version === "missing") return [];
            return [
              {
                ...file,
                oldOmitted: true,
                diff: "@@ -1 +1 @@\n-const original = 1;\n+const replacement = 1;\n",
              },
            ];
          }),
        };
      }
      await route.fulfill({ response, json: payload });
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await openCommitDrawer(page);
    await enterReview(page);
    await page.getByTestId("diff-scope-task").click();
    const root = page.getByTestId("diff-review-root");
    const editor = root.getByRole("textbox", { name: "What should change?" });
    for (const [line, body] of [
      [10, "First retained draft."],
      [12, "Second retained draft."],
    ] as const) {
      await root.locator(`[data-diff-side="new"][data-diff-line="${String(line)}"]`).click();
      await editor.fill(body);
      await editor.press("Escape");
    }
    version = "shortened";
    await expect(
      root.locator(".diff-code").filter({ hasText: "const replacement = 1;" }),
    ).toBeVisible({ timeout: 30_000 });
    await revealFromNavigator(page, "First retained draft.");
    const fallback = root.getByTestId("diff-navigator-comment");
    await expect(fallback).toBeVisible();
    await expect(fallback).toContainText(`${path}:10`);
    await expect(fallback).toBeFocused();
    await expect(editor).not.toBeFocused();
    await expect(editor).toContainText("First retained draft.");
    await editor.fill("Edited after the line disappeared.");
    await fallback.getByRole("button", { name: "Save", exact: true }).click();
    await expect(fallback).toHaveCount(0);
    await expect(root).toBeVisible();

    version = "missing";
    await expect(root.getByTestId(`diff-file-${path}`)).toHaveCount(0, { timeout: 30_000 });
    await revealFromNavigator(page, "Edited after the line disappeared.");
    await expect(editor).toContainText("Edited after the line disappeared.");
    // An outside press saves the floating card's draft and closes it.
    await editor.fill("Saved by an outside press.");
    await root.click({ position: { x: 5, y: 5 } });
    await expect(fallback).toHaveCount(0);
    await revealFromNavigator(page, "Saved by an outside press.");
    await expect(editor).toContainText("Saved by an outside press.");
    await editor.fill("Edited after the line disappeared.");
    // Direct fallback-to-fallback navigation preserves each draft's editor identity.
    await revealFromNavigator(page, "Second retained draft.");
    await expect(fallback).toContainText(`${path}:12`);
    await expect(editor).toContainText("Second retained draft.");
    await fallback.getByRole("button", { name: "Delete comment" }).click();
    await expect(root.getByRole("button", { name: "1 comment", exact: true })).toBeVisible();
    await revealFromNavigator(page, "Edited after the line disappeared.");
    await expect(editor).toContainText("Edited after the line disappeared.");
    await fallback.getByRole("button", { name: "Delete comment" }).click();
    await expect(root.getByTestId("comment-list-trigger")).toHaveCount(0);
    await expect(fallback).toHaveCount(0);
  });

  /** Review surface open, an editor on the first new-side line. */
  async function openLineComment(page: Page) {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await openCommitDrawer(page);
    await enterReview(page);
    await expect(page.locator(".diff-line").first()).toBeVisible();
    await page.locator('.diff-review-pane [data-diff-side="new"][data-diff-line]').first().click();
    const editor = page
      .locator(".diff-widget-content")
      .getByRole("textbox", { name: "What should change?" });
    await expect(editor).toBeVisible();
    return editor;
  }

  /** Every POST that calls `task.submitReviewComments`, from now on. */
  function captureReviewSubmits(page: Page): string[] {
    const bodies: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("task.submitReviewComments")) {
        bodies.push(request.postData() ?? "");
      }
    });
    return bodies;
  }

  test("Escape saves and closes a line comment while keeping the drawer open", async ({ page }) => {
    const editor = await openLineComment(page);
    await editor.pressSequentially("Never mind", { delay: 5 });
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
    await expect(page.getByTestId("diff-review-root")).toBeVisible();
    await expect(page.getByTestId("diff-review-submit")).toBeEnabled();
    await revealFromNavigator(page, "Never mind");
    await expect(editor).toContainText("Never mind");
    await expect(editor).not.toBeFocused();
  });

  test("a failed batch submit keeps the drawer and the draft, and the outbox replays it", async ({
    page,
  }) => {
    const submits = captureReviewSubmits(page);
    const editor = await openLineComment(page);
    await editor.fill("Survive a failed submit.");
    await editor.press("ControlOrMeta+Enter");
    await expect(editor).toHaveCount(0);
    const submit = page.getByTestId("diff-review-submit");
    await expect(submit).toBeEnabled();

    await page.route("**/api/trpc/**", async (route) => {
      if (route.request().url().includes("task.submitReviewComments")) {
        await route.abort("connectionfailed");
        return;
      }
      await route.fallback();
    });
    await submit.click();
    // A transport failure is an unknown outcome: the command stays pending,
    // offers to stop retrying, and Send stays busy until the outbox settles it.
    await expect(page.getByRole("button", { name: "Stop retrying review comments" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("diff-review-root")).toBeVisible();
    await expect(
      page.getByTestId("comment-bar").getByRole("button", { name: "1 comment", exact: true }),
    ).toBeVisible();
    await expect(submit).toBeDisabled();

    // The outbox resends on its own after its backoff; nobody clicks Send again.
    await unroute(page, "**/api/trpc/**");
    await expect(page.getByTestId("diff-review-root")).toHaveCount(0, { timeout: 30_000 });
    expect(submits.length).toBeGreaterThanOrEqual(2);
    // Same command, same payload: every retry is a replay of the failed send.
    for (const body of submits) expect(body).toBe(submits[0]);
  });

  /**
   * Line-comment pins live in the file's horizontal scroller, so they follow
   * both the diff's horizontal scroll and the review's vertical scroll in the
   * same frame. Reads are synchronous after each scroll: a scroll-handler
   * placement would still show the pre-scroll offset.
   */
  test("Save closes a line comment; its rail pin scrolls natively with the gutter", async ({
    page,
  }) => {
    const editor = await openLineComment(page);
    await editor.fill("Pinned to its line.");
    await page
      .getByTestId("diff-review-root")
      .getByTestId("comment-card")
      .getByRole("button", { name: "Save", exact: true })
      .click();
    await expect(editor).toHaveCount(0);
    const pin = page.locator(".diff-review-pane [data-comment-rail-pin]");
    await expect(pin).toHaveCount(1);
    const offsets = await pin.evaluate((node) => {
      const pane = node.closest<HTMLElement>(".diff-review-pane");
      const gutter = pane?.querySelector<HTMLElement>(".diff-gutter");
      // The review's vertical scroller, as DiffPaneRails resolves it.
      let root = pane?.parentElement ?? null;
      while (
        root &&
        root.dataset.slot !== "scroll-area-viewport" &&
        !/auto|scroll/.test(getComputedStyle(root).overflowY)
      )
        root = root.parentElement;
      if (!pane || !gutter || !root) throw new Error("missing diff pane, gutter or scroll root");
      const table = pane.querySelector<HTMLElement>("table");
      if (table) table.style.minWidth = `${String(pane.clientWidth + 2000)}px`;
      // Room to scroll vertically whatever the diff's length.
      pane.style.marginBottom = `${String(root.clientHeight + 200)}px`;
      const offset = () => {
        const a = node.getBoundingClientRect();
        const b = gutter.getBoundingClientRect();
        return { x: a.left - b.left, y: a.top - b.top, gutterX: b.left, gutterY: b.top };
      };
      const before = offset();
      pane.scrollLeft += 120;
      const horizontal = offset();
      root.scrollTop += 20;
      const vertical = offset();
      return {
        before,
        horizontal,
        vertical,
        scrolledX: pane.scrollLeft,
        scrolledY: root.scrollTop,
      };
    });
    expect(offsets.scrolledX).toBeGreaterThan(0);
    expect(offsets.horizontal.gutterX).toBeLessThan(offsets.before.gutterX);
    expect(Math.abs(offsets.horizontal.x - offsets.before.x)).toBeLessThan(1);
    expect(Math.abs(offsets.horizontal.y - offsets.before.y)).toBeLessThan(1);
    expect(offsets.scrolledY).toBeGreaterThan(0);
    expect(offsets.vertical.gutterY).toBeLessThan(offsets.before.gutterY);
    expect(Math.abs(offsets.vertical.x - offsets.before.x)).toBeLessThan(1);
    expect(Math.abs(offsets.vertical.y - offsets.before.y)).toBeLessThan(1);
  });

  test("line comment badges cover their new numbers, gutters stay equal, and the well fills the new half", async ({
    page,
  }) => {
    const editor = await openLineComment(page);
    const root = page.getByTestId("diff-review-root");
    const save = root
      .getByTestId("comment-card")
      .getByRole("button", { name: "Save", exact: true });

    // The open comment on a context row is a bordered well across the new half.
    const well = await root.evaluate((node) => {
      const card = node.querySelector<HTMLElement>(".diff-comment-widget .comment-card");
      const gutter = node
        .querySelector<HTMLElement>('[data-diff-side="new"][data-diff-line="10"]')
        ?.closest("td");
      const code = gutter?.nextElementSibling;
      if (!card || !gutter || !code) throw new Error("missing well, gutter or code cell");
      const box = card.getBoundingClientRect();
      return {
        left: box.left,
        right: box.right,
        border: getComputedStyle(card).borderTopWidth,
        from: gutter.getBoundingClientRect().left,
        to: code.getBoundingClientRect().right,
      };
    });
    expect(well.border).toBe("1px");
    expect(Math.abs(well.left - (well.from + 8))).toBeLessThanOrEqual(1);
    expect(Math.abs(well.right - (well.to - 8))).toBeLessThanOrEqual(1);

    // Two comments on adjacent rows, the first on the diff's first row.
    await editor.fill("First row.");
    await save.click();
    await root.locator('[data-diff-side="new"][data-diff-line="11"]').click();
    await editor.fill("Adjacent row.");
    await save.click();
    await expect(editor).toHaveCount(0);
    const pins = root.locator('[data-comment-rail="new"] [data-comment-rail-pin]');
    await expect(pins).toHaveCount(2);

    const placement = (lines: number[]) =>
      root.evaluate(
        (node, lines) =>
          lines.map((line) => {
            const marker = node.querySelector<HTMLElement>(
              `[data-diff-side="new"][data-diff-line="${String(line)}"]`,
            );
            const cell = marker?.closest("td");
            const row = cell?.closest("tr");
            if (!marker || !cell || !row) throw new Error(`missing new line ${String(line)}`);
            const number = marker.getBoundingClientRect();
            const text = document.createRange();
            text.selectNodeContents(marker);
            const glyphs = text.getBoundingClientRect();
            const centre = number.top + number.height / 2;
            const pin = [
              ...node.querySelectorAll<HTMLElement>(
                '[data-comment-rail="new"] [data-comment-rail-pin]',
              ),
            ]
              .map((element) => element.getBoundingClientRect())
              .sort(
                (a, b) =>
                  Math.abs(a.top + a.height / 2 - centre) - Math.abs(b.top + b.height / 2 - centre),
              )[0];
            if (!pin) throw new Error("missing pin");
            const box = cell.getBoundingClientRect();
            const gutters = [...row.querySelectorAll<HTMLElement>("td.diff-gutter")].map(
              (gutter) => gutter.getBoundingClientRect().width,
            );
            return {
              offset: pin.top + pin.height / 2 - centre,
              covers:
                pin.left <= glyphs.left &&
                pin.right >= glyphs.right &&
                pin.top <= glyphs.top + 1 &&
                pin.bottom >= glyphs.bottom - 1,
              inCell: pin.left >= box.left && pin.right <= box.right,
              right: pin.right,
              size: pin.height,
              gutterSpread: Math.max(...gutters) - Math.min(...gutters),
            };
          }),
        lines,
      );
    // The rail re-measures its pins on the next animation frame after the
    // rows move, so placement is asserted once that frame has landed.
    const check = (lines: number[]) =>
      expect(async () => {
        const rows = await placement(lines);
        for (const row of rows) {
          expect(Math.abs(row.offset)).toBeLessThanOrEqual(1);
          expect(row.covers).toBe(true);
          expect(row.inCell).toBe(true);
          expect(row.size).toBe(18);
          // No pin lane: old and new numbers get the same column.
          expect(row.gutterSpread).toBeLessThanOrEqual(0.5);
        }
        const rights = rows.map((row) => row.right);
        expect(Math.max(...rights) - Math.min(...rights)).toBeLessThanOrEqual(0.5);
      }).toPass({ timeout: 10_000 });
    await check([10, 11]);

    // A one-digit number's badge shares the two-digit numbers' right edge.
    // Load the old file and expand the context above the hunk (lines 1-9).
    await root.getByTestId("diff-load-file").first().click();
    await root.getByTestId("diff-expand-all").first().click();
    await root.locator('[data-diff-side="new"][data-diff-line="9"]').click();
    await editor.fill("One digit.");
    await save.click();
    await expect(editor).toHaveCount(0);
    await expect(pins).toHaveCount(3);
    await check([9, 10, 11]);

    // Unified covers the new number the same way.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator(".diff-line").first().locator(".diff-code")).toHaveCount(1);
    await expect(pins).toHaveCount(3);
    await check([9, 10, 11]);

    // Neither an old number nor a deleted row's gutter opens a comment.
    await root.locator('[data-diff-side="old"][data-diff-line="10"]').click();
    await root
      .locator('tr.diff-line:has([data-diff-side="old"][data-diff-line="11"])')
      .locator("td.diff-gutter")
      .last()
      .click();
    await expect(editor).toHaveCount(0);
    await root.locator('[data-diff-side="new"][data-diff-line="12"]').click();
    await expect(editor).toBeVisible();
  });

  test("a line comment's formatting toolbar escapes the pane, and a scrolled-away comment docks in the badge column", async ({
    page,
  }) => {
    const editor = await openLineComment(page);
    const root = page.getByTestId("diff-review-root");
    const save = root
      .getByTestId("comment-card")
      .getByRole("button", { name: "Save", exact: true });

    // Selected text shows the whole toolbar: neither the drawer nor the
    // horizontally scrolling pane clips it.
    await editor.fill("Line ten.");
    await editor.press("End");
    for (let index = 0; index < 4; index++) await editor.press("Shift+ArrowLeft");
    const toolbar = root.locator('.milkdown-selection-toolbar[data-show="true"]');
    await expect(toolbar).toHaveCSS("position", "fixed");
    await expect
      .poll(() =>
        toolbar.evaluate((element) =>
          [...element.querySelectorAll<HTMLElement>("button")].map((button) => {
            const box = button.getBoundingClientRect();
            const hit = document.elementFromPoint(
              box.left + box.width / 2,
              box.top + box.height / 2,
            );
            return !!hit && button.contains(hit);
          }),
        ),
      )
      .toEqual([true, true]);
    await save.click();
    await expect(editor).toHaveCount(0);

    // Load the old file and expand the context above the hunk (lines 1-9).
    await root.getByTestId("diff-load-file").first().click();
    await root.getByTestId("diff-expand-all").first().click();
    await root.locator('[data-diff-side="new"][data-diff-line="9"]').click();
    await editor.fill("Line nine.");
    await save.click();
    await expect(editor).toHaveCount(0);
    const pins = root.locator('[data-comment-rail="new"] [data-comment-rail-pin]');
    await expect(pins).toHaveCount(2);
    const column = await pins.evaluateAll((elements) =>
      elements.map((element) => {
        const box = element.getBoundingClientRect();
        return { left: box.left, width: box.width };
      }),
    );

    // Scroll both commented rows above the review viewport.
    await root.locator('[data-diff-side="new"][data-diff-line="10"]').evaluate((marker) => {
      let scroller = marker.closest<HTMLElement>(".diff-review-pane")?.parentElement ?? null;
      while (
        scroller &&
        scroller.dataset.slot !== "scroll-area-viewport" &&
        !/auto|scroll/.test(getComputedStyle(scroller).overflowY)
      )
        scroller = scroller.parentElement;
      if (!scroller) throw new Error("missing review scroller");
      scroller.scrollTop +=
        marker.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + 120;
    });
    const dock = root.locator('[data-comment-rail="new"] [data-comment-rail-stack="above"]');
    await expect(dock).toBeVisible();
    await expect(pins).toHaveCount(0);
    const dockBox = await dock.boundingBox();
    if (!dockBox) throw new Error("missing dock");
    for (const pin of column) {
      expect(Math.abs(dockBox.x - pin.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(dockBox.width - pin.width)).toBeLessThanOrEqual(1);
    }
    // The dock opens the nearest comment above.
    await dock.click();
    await expect(editor).toContainText("Line ten.");
  });

  test("Clear removes this review's comments but preserves the overall note", async ({ page }) => {
    const submits = captureReviewSubmits(page);
    const editor = await openLineComment(page);
    await editor.fill("Discard this draft.");
    await editor.press("Escape");
    const feedback = page.getByRole("textbox", { name: "General comment" });
    // The note is one row with its paperclip at the end, and grows to a cap.
    const field = page.getByTestId("comment-bar").locator(".comment-surface-note-field");
    const height = async () => (await field.boundingBox())?.height ?? 0;
    expect(Math.abs((await height()) - 28)).toBeLessThanOrEqual(1);
    const fieldBox = await field.boundingBox();
    const clipBox = await field.getByRole("button", { name: "Attach files" }).boundingBox();
    if (!fieldBox || !clipBox) throw new Error("missing note field or paperclip");
    expect(clipBox.y).toBeGreaterThanOrEqual(fieldBox.y);
    expect(clipBox.y + clipBox.height).toBeLessThanOrEqual(fieldBox.y + fieldBox.height);
    await feedback.fill("First line\nSecond line\nThird line");
    await expect.poll(height).toBeGreaterThan(60);
    const lines = await height();
    // One long line wraps and grows the box the same way.
    await feedback.fill("A long note that wraps across the field. ".repeat(12));
    await expect.poll(height).toBeGreaterThan(60);
    await feedback.fill(
      Array.from({ length: 12 }, (_, index) => `Note ${String(index + 1)}`).join("\n"),
    );
    await expect.poll(height).toBeGreaterThan(lines);
    expect(Math.abs((await height()) - 182)).toBeLessThanOrEqual(1);
    const capped = await feedback.evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      scrolls: element.scrollHeight > element.clientHeight,
    }));
    expect(Math.abs(capped.height - 176)).toBeLessThanOrEqual(1);
    expect(capped.scrolls).toBe(true);
    await feedback.fill("Keep the overall note.");
    await page
      .getByTestId("comment-bar")
      .getByRole("button", { name: "1 comment", exact: true })
      .click();
    const navigator = page.locator(
      '[data-slot="popover-content"][data-open].comment-navigator, [data-slot="popover-content"][data-open]:has(.comment-navigator-list)',
    );
    // Joined to its action, the list attaches to the whole split control.
    await expectAnchoredPopup(
      navigator,
      page.getByTestId("comment-bar").getByTestId("comment-split"),
    );
    await page.getByRole("button", { name: "Clear all comments" }).click();
    await expect(page.getByTestId("comment-bar").getByTestId("comment-list-trigger")).toHaveCount(
      0,
    );
    await expect(page.locator(".comment-navigator-item")).toHaveCount(0);
    await expect(feedback).toContainText("Keep the overall note.");
    await page.getByTestId("diff-review-submit").click();
    await expect(page.getByTestId("diff-review-root")).toHaveCount(0, { timeout: 15_000 });
    expect(submits).toHaveLength(1);
    expect(submits[0]).toContain("Keep the overall note.");
    expect(submits[0]).not.toContain("Discard this draft.");
  });

  test("the paperclip in a line comment uploads by mouse and the editor stays mounted", async ({
    page,
  }) => {
    const editor = await openLineComment(page);
    await editor.pressSequentially("See the log ", { delay: 5 });
    const chooser = page.waitForEvent("filechooser");
    const uploaded = page.waitForResponse(
      (response) =>
        response.url().includes("/api/upload") && response.request().method() === "POST",
    );
    await page
      .locator(".diff-widget-content")
      .getByRole("button", { name: "Attach files" })
      .click();
    await (
      await chooser
    ).setFiles({ name: "trace.log", mimeType: "text/plain", buffer: Buffer.from("trace body") });
    expect((await uploaded).ok()).toBe(true);

    // The click on the paperclip blurred the editor; it neither saved nor
    // unmounted, and the upload landed in it.
    await expect(editor).toBeVisible();
    const pill = editor.locator('a.md-ref[data-ref-kind="upload"]');
    await expect(pill).toHaveCount(1, { timeout: 15_000 });
    await expect(pill.locator(".md-ref-label")).toHaveText("trace.log");
    await expect(editor).toContainText("See the log");
    await expect(page.getByTestId("diff-review-submit")).toBeEnabled();

    // Focus is back in the editor: the keyboard reaches it with no click.
    await expect(editor).toBeFocused();
    await page.keyboard.type("and after", { delay: 5 });
    await expect(editor).toContainText("and after");
    // The shortcut saves the comment, upload and all, and closes it.
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(editor).toHaveCount(0);
    await expect(page.getByTestId("diff-review-submit")).toBeEnabled();
    await revealFromNavigator(page, "and after");
    await expect(editor.locator('a.md-ref[data-ref-kind="upload"]')).toHaveCount(1);
  });

  test("a file dropped on a line comment uploads into it", async ({ page }) => {
    const editor = await openLineComment(page);
    await editor.pressSequentially("Dropped ", { delay: 5 });
    const uploaded = page.waitForResponse(
      (response) =>
        response.url().includes("/api/upload") && response.request().method() === "POST",
    );
    await editor.evaluate((el) => {
      const data = new DataTransfer();
      data.items.add(new File(["drop body"], "dropped.log", { type: "text/plain" }));
      const rect = el.getBoundingClientRect();
      const at = { clientX: rect.left + 4, clientY: rect.top + 4 };
      for (const type of ["dragenter", "dragover", "drop"]) {
        el.dispatchEvent(
          new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true, ...at }),
        );
      }
    });
    expect((await uploaded).ok()).toBe(true);
    const pill = editor.locator('a.md-ref[data-ref-kind="upload"]');
    await expect(pill).toHaveCount(1, { timeout: 15_000 });
    await expect(pill.locator(".md-ref-label")).toHaveText("dropped.log");
    await expect(page.getByText("Drop files to attach")).toHaveCount(0);
  });

  test("Send right after typing the feedback sends what was typed", async ({ page }) => {
    const submits = captureReviewSubmits(page);
    const editor = await openLineComment(page);
    await editor.pressSequentially("Line note.", { delay: 5 });
    await editor.press("ControlOrMeta+Enter");
    await expect(editor).toHaveCount(0);

    const feedback = page.getByRole("textbox", { name: "General comment" });
    await feedback.click();
    await feedback.pressSequentially("Last word before Send", { delay: 5 });
    // No wait: the field's onChange runs 200ms behind the caret.
    await page.getByTestId("diff-review-submit").click();
    await expect(page.getByTestId("diff-review-root")).toHaveCount(0, { timeout: 15_000 });
    expect(submits).toHaveLength(1);
    expect(submits[0]).toContain("Last word before Send");
  });

  test("a submit during an upload waits for the attachment", async ({ page }) => {
    const submits = captureReviewSubmits(page);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/upload", async (route) => {
      await held;
      await route.continue();
    });
    const pasteFile = (el: Element, name: string) => {
      const data = new DataTransfer();
      data.items.add(new File([`${name} body`], name, { type: "text/plain" }));
      el.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    };

    // A line comment: Mod-Enter neither saves nor drops the pending file.
    const editor = await openLineComment(page);
    await editor.pressSequentially("With a log ", { delay: 5 });
    await editor.evaluate(pasteFile, "held.log");
    // The pending pill sits in the editor itself, labelled with the filename.
    const status = editor.getByTestId("prose-upload-pending");
    await expect(status).toBeVisible();
    await expect(status.locator(".md-ref-label")).toHaveText("held.log");
    await editor.press("ControlOrMeta+Enter");
    await expect(editor).toBeVisible();
    await expect(page.getByTestId("diff-review-submit")).toBeDisabled();
    release();
    await expect(editor.locator('a.md-ref[data-ref-kind="upload"]')).toHaveCount(1, {
      timeout: 15_000,
    });
    await expect(editor.locator('a.md-ref[data-ref-kind="upload"] .md-ref-label')).toHaveText(
      "held.log",
    );
    await expect(status).toHaveCount(0);
    await editor.press("ControlOrMeta+Enter");
    await expect(editor).toHaveCount(0);

    // The feedback field: Send is disabled and Mod-Enter waits too.
    let releaseFeedback: () => void = () => undefined;
    const heldFeedback = new Promise<void>((resolve) => {
      releaseFeedback = resolve;
    });
    await unroute(page, "**/api/upload");
    await page.route("**/api/upload", async (route) => {
      await heldFeedback;
      await route.continue();
    });
    const feedback = page.getByRole("textbox", { name: "General comment" });
    await feedback.click();
    await feedback.pressSequentially("And this trace ", { delay: 5 });
    await feedback.evaluate(pasteFile, "feedback.log");
    const send = page.getByTestId("diff-review-submit");
    const feedbackStatus = feedback.getByTestId("prose-upload-pending");
    await expect(feedbackStatus).toBeVisible();
    await expect(feedbackStatus.locator(".md-ref-label")).toHaveText("feedback.log");
    await expect(send).toBeDisabled();
    await feedback.press("ControlOrMeta+Enter");
    await expect(page.getByTestId("diff-review-root")).toBeVisible();
    expect(submits).toHaveLength(0);

    releaseFeedback();
    await expect(feedback.locator('a.md-ref[data-ref-kind="upload"]')).toHaveCount(1, {
      timeout: 15_000,
    });
    await expect(send).toBeEnabled();
    await send.click();
    await expect(page.getByTestId("diff-review-root")).toHaveCount(0, { timeout: 15_000 });
    expect(submits).toHaveLength(1);
    expect(submits[0]?.match(/upload:\/\/[0-9a-f-]{36}/g)).toHaveLength(2);
    await unroute(page, "**/api/upload");
  });

  test("an open line comment's shortcut waits for the general note's upload", async ({ page }) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/upload", async (route) => {
      await held;
      await route.continue();
    });
    try {
      const editor = await openLineComment(page);
      await editor.fill("Wait for the trace");

      // The general note starts an upload while the line comment is open.
      const bar = page.getByTestId("comment-bar");
      const feedback = bar.getByRole("textbox", { name: "General comment" });
      await bar
        .locator("input[type='file']")
        .first()
        .setInputFiles({
          name: "held.log",
          mimeType: "text/plain",
          buffer: Buffer.from("held line"),
        });
      await expect(feedback.getByTestId("prose-upload-pending")).toBeVisible();
      await expect(editor).toBeVisible();

      // The inline card's shortcut neither saves nor closes it until the upload lands.
      await editor.focus();
      await editor.press("ControlOrMeta+Enter");
      await expect(editor).toBeVisible();
      await expect(editor).toBeFocused();
      await expect(editor).toHaveText("Wait for the trace");

      release();
      await expect(feedback.locator('a.md-ref[data-ref-kind="upload"]')).toHaveCount(1, {
        timeout: 15_000,
      });
      await editor.press("ControlOrMeta+Enter");
      await expect(editor).toHaveCount(0);
      await expect(page.getByTestId("diff-review-root")).toBeFocused();
    } finally {
      release();
      await unroute(page, "**/api/upload");
    }
  });

  test("an upload into a reopened comment holds Send, every Mod-Enter and editor switching", async ({
    page,
  }) => {
    const submits = captureReviewSubmits(page);
    const editor = await openLineComment(page);
    await editor.pressSequentially("First take.", { delay: 5 });
    await editor.press("ControlOrMeta+Enter");
    await expect(editor).toHaveCount(0);
    const send = page.getByTestId("diff-review-submit");
    await expect(send).toBeEnabled();

    // A second saved comment B, on the changed line.
    const gutters = page.locator(".diff-gutter");
    await page.locator('.diff-review-pane [data-diff-side="new"][data-diff-line="11"]').click();
    await expect(editor).toBeVisible();
    await editor.pressSequentially("Other line.", { delay: 5 });
    await editor.press("ControlOrMeta+Enter");
    await expect(editor).toHaveCount(0);

    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/upload", async (route) => {
      await held;
      await route.continue();
    });

    // Reopen the saved comment and paste a file into it while Send is live.
    await revealFromNavigator(page, "First take.");
    await expect(editor).toBeVisible();
    await editor.press("End");
    await editor.pressSequentially(" Second take ", { delay: 5 });
    await editor.evaluate((el) => {
      const data = new DataTransfer();
      data.items.add(new File(["reopened body"], "reopened.log", { type: "text/plain" }));
      el.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    await expect(page.getByTestId("prose-upload-pending")).toBeVisible();
    await expect(send).toBeDisabled();
    await expect(send).toHaveAttribute("data-uploading", "true");
    await page
      .getByTestId("comment-bar")
      .getByRole("button", { name: "2 comments", exact: true })
      .click();
    await expect(page.getByRole("button", { name: "Clear all comments" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(editor).toBeVisible();

    // Neither the review root nor the feedback field sends while it is in flight.
    const root = page.getByTestId("diff-review-root");
    await root.focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    const feedback = page.getByRole("textbox", { name: "General comment" });
    await feedback.click();
    await feedback.press("ControlOrMeta+Enter");
    await expect(root).toBeVisible();
    await expect(editor).toBeVisible();
    expect(submits).toHaveLength(0);

    // Opening another editor would unmount A before it saves. Neither a click
    // on an uncommented line nor one on saved comment B opens anything, and
    // focus goes back to A.
    const hint = page.locator("[data-sonner-toast]").filter({
      hasText: "Wait for the upload to finish",
    });
    await gutters.filter({ hasText: /\d/ }).last().click();
    await expect(hint).toBeVisible();
    await expect(editor).toHaveCount(1);
    await expect(editor).toContainText("Second take");
    await expect(editor).toBeFocused();
    await page
      .locator('[data-comment-rail="new"] [data-comment-rail-pin]')
      .filter({ has: page.locator("span", { hasText: /^2$/ }) })
      .click();
    await expect(editor).toHaveCount(1);
    await expect(editor).toContainText("Second take");
    await expect(editor).toBeFocused();
    await expect(page.getByTestId("prose-upload-pending")).toBeVisible();
    await expect(send).toBeDisabled();

    // The drawer's own controls are not editor switches: Collapse unmounts the
    // whole review and a scope tab unmounts A's row. A saves its edited text on
    // the way out, and the drawer keeps counting the upload, so Send stays
    // blocked when the review comes back.
    await page.getByRole("button", { name: "Collapse drawer" }).click();
    await expect(root).toHaveCount(0);
    await enterReview(page);
    await expect(editor).toHaveCount(0);
    await expect(send).toBeDisabled();
    await expect(send).toHaveAttribute("data-uploading", "true");
    await page.getByTestId("diff-scope-task").click();
    await expect(page.getByTestId("diff-scope-task")).toHaveAttribute("aria-selected", "true");
    await page.getByTestId("diff-scope-commit").click();
    await expect(send).toBeDisabled();
    await root.focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    expect(submits).toHaveLength(0);

    release();
    await expect(send).toBeEnabled();
    await revealFromNavigator(page, "Second take");
    await expect(editor).not.toBeFocused();
    await expect(editor.locator('a.md-ref[data-ref-kind="upload"]')).toHaveCount(1, {
      timeout: 15_000,
    });
    await editor.press("Escape");
    await revealFromNavigator(page, "Other line.");
    await expect(editor).toContainText("Other line.");
    await editor.press("Escape");
    await expect(editor).toHaveCount(0);

    await send.click();
    await expect(root).toHaveCount(0, { timeout: 15_000 });
    expect(submits).toHaveLength(1);
    expect(submits[0]).toContain("Second take");
    expect(submits[0]).toContain("Other line.");
    expect(submits[0]?.match(/upload:\/\/[0-9a-f-]{36}/g)).toHaveLength(1);
    await unroute(page, "**/api/upload");
  });

  test("feedback text and its upload survive Collapse and a scope change, and Send waits for the file", async ({
    page,
  }) => {
    const submits = captureReviewSubmits(page);
    const editor = await openLineComment(page);
    await editor.pressSequentially("Line before feedback.", { delay: 5 });
    await editor.press("ControlOrMeta+Enter");
    await expect(editor).toHaveCount(0);

    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/upload", async (route) => {
      await held;
      await route.continue();
    });

    const feedback = page.getByRole("textbox", { name: "General comment" });
    await feedback.click();
    await feedback.pressSequentially("Feedback kept across Collapse ", { delay: 5 });
    await feedback.evaluate((el) => {
      const data = new DataTransfer();
      data.items.add(new File(["feedback body"], "feedback-held.log", { type: "text/plain" }));
      el.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    const send = page.getByTestId("diff-review-submit");
    await expect(page.getByTestId("prose-upload-pending")).toBeVisible();
    await expect(send).toBeDisabled();

    // Collapse unmounts the review and the feedback field with it. The drawer
    // keeps the text and keeps counting the upload.
    const root = page.getByTestId("diff-review-root");
    await page.getByRole("button", { name: "Collapse drawer" }).click();
    await expect(root).toHaveCount(0);
    await enterReview(page);
    await expect(feedback).toContainText("Feedback kept across Collapse");
    await expect(send).toBeDisabled();
    await expect(send).toHaveAttribute("data-uploading", "true");
    await page.getByTestId("diff-scope-task").click();
    await expect(page.getByTestId("diff-scope-task")).toHaveAttribute("aria-selected", "true");
    await page.getByTestId("diff-scope-commit").click();
    await expect(feedback).toContainText("Feedback kept across Collapse");
    await expect(send).toBeDisabled();
    await root.focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(root).toBeVisible();
    expect(submits).toHaveLength(0);

    // The file lands in the reopened field, after the text.
    release();
    await expect(feedback.locator('a.md-ref[data-ref-kind="upload"]')).toHaveCount(1, {
      timeout: 15_000,
    });
    await expect(feedback).toContainText("Feedback kept across Collapse");
    await expect(send).toBeEnabled();

    await send.click();
    await expect(root).toHaveCount(0, { timeout: 15_000 });
    expect(submits).toHaveLength(1);
    expect(submits[0]).toContain("Line before feedback.");
    expect(submits[0]).toContain("Feedback kept across Collapse");
    expect(submits[0]?.match(/upload:\/\/[0-9a-f-]{36}/g)).toHaveLength(1);
    await unroute(page, "**/api/upload");
  });

  test("closing a diff discards the tray and deletes an upload that finishes after reopening", async ({
    page,
  }) => {
    const editor = await openLineComment(page);
    await editor.press("Escape");
    const feedback = page.getByRole("textbox", { name: "General comment" });
    await feedback.fill("Discard this diff comment.");
    let release: () => void = () => undefined;
    let start: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    await page.route("**/api/upload", async (route) => {
      start();
      await held;
      await route.continue();
    });
    try {
      await feedback.evaluate((element) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File(["discard"], "discard-diff.txt", { type: "text/plain" }));
        element.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData: transfer,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await started;
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("diff-review-root")).toHaveCount(0);
      await openCommitDrawer(page);
      await enterReview(page);
      await expect(feedback).toBeVisible();
      const removed = page.waitForResponse(
        (response) => response.ok() && response.url().includes("upload.delete"),
      );
      release();
      await removed;
      await expect(feedback).not.toContainText("Discard this diff comment.");
      await expect(feedback).not.toContainText("discard-diff.txt");
      await expect(page.getByTestId("diff-review-submit")).toBeDisabled();
    } finally {
      release();
    }
  });

  test("a comment batch settling during Collapse leaves another scope's draft intact", async ({
    page,
  }) => {
    const editor = await openLineComment(page);
    await editor.fill("Sent only from the commit.");
    await editor.press("ControlOrMeta+Enter");
    // Make the task scope show a file as well; the shared task fixture is empty.
    await page.route("**/api/trpc/**", async (route) => {
      const url = new URL(route.request().url());
      if (!url.pathname.includes("diff.getScopeDiff")) return route.fallback();
      const inputs = JSON.parse(url.searchParams.get("input") ?? "{}") as Record<
        string,
        { json?: { scope?: string; sha?: string } }
      >;
      let changed = false;
      for (const { json } of Object.values(inputs)) {
        if (json?.scope !== "task") continue;
        json.scope = "commit";
        json.sha = SHA;
        changed = true;
      }
      if (!changed) return route.fallback();
      url.searchParams.set("input", JSON.stringify(inputs));
      const response = await route.fetch({ url: url.href });
      await route.fulfill({ response });
    });
    await page.getByTestId("diff-scope-task").click();
    await expect(page.getByTestId("diff-scope-task")).toHaveAttribute("aria-selected", "true");
    const line = page.locator('.diff-review-pane [data-diff-side="new"][data-diff-line]').first();
    await line.click();
    await editor.fill("Keep the task scope draft.");
    await editor.press("ControlOrMeta+Enter");
    await page.getByTestId("diff-scope-commit").click();
    const feedback = page.getByRole("textbox", { name: "General comment" });
    await feedback.fill("Sent feedback that should clear.");
    let release: () => void = () => undefined;
    let start: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    await page.route("**/api/trpc/**", async (route) => {
      if (
        route.request().method() === "POST" &&
        route.request().url().includes("task.submitReviewComments")
      ) {
        start();
        await held;
      }
      await route.continue();
    });
    try {
      await page.getByTestId("diff-review-submit").click();
      await started;
      await page.getByRole("button", { name: "Collapse drawer" }).click();
      await expect(page.getByTestId("diff-review-root")).toHaveCount(0);
      release();
      await expect(
        page.getByText("Sent feedback that should clear.", { exact: false }).first(),
      ).toBeVisible();
      await enterReview(page);
      await expect(feedback).not.toContainText("Sent feedback that should clear.");
      await expect(page.getByTestId("diff-review-submit")).toBeDisabled();
      await page.getByTestId("diff-scope-task").click();
      await revealFromNavigator(page, "Keep the task scope draft.");
      await expect(editor).toContainText("Keep the task scope draft.");
    } finally {
      release();
    }
  });

  test("narrow viewport: the tree is a panel and the diff renders unified", async ({ page }) => {
    const origin = projectBaseURL();
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await openCommitDrawer(page);
    await enterReview(page);

    // The tree is behind a "N files" button rather than a permanent column.
    const sheetTrigger = page.getByTestId("diff-file-sheet-trigger");
    await expect(sheetTrigger).toBeVisible();
    await expect(sheetTrigger).toContainText("2 files");
    await expect(page.getByTestId("diff-file-app/src/server/mcp/register-tools.ts")).toHaveCount(0);

    await sheetTrigger.click();
    const panel = page.getByTestId("diff-file-panel");
    await expect(panel).toBeVisible();
    // Full height of the review area, not a slab across its bottom third. The
    // tree here runs to hundreds of rows in a real task; a 60dvh sheet showed
    // eight of them with the diff still lit above.
    const panelBox = await panel.boundingBox();
    const drawerBox = await page.locator('[data-slot="drawer-content"]').boundingBox();
    expect(panelBox).not.toBeNull();
    expect(drawerBox).not.toBeNull();
    if (panelBox && drawerBox) {
      expect(panelBox.height).toBeGreaterThan(drawerBox.height * 0.5);
    }

    // And it closes without having to pick a file.
    await page.getByTestId("diff-file-panel-close").click();
    await expect(panel).toHaveCount(0);

    await sheetTrigger.click();
    await page
      .getByTestId("diff-file-app/drizzle/migrations/20260101120000_add_column/migration.sql")
      .click();
    await expect(page.getByTestId("diff-file-panel")).toHaveCount(0);

    // Unified, not split: `.diff-line` in split view carries two code cells.
    await expect(page.locator(".diff-line").first()).toBeVisible();
    const cells = await page.locator(".diff-line").first().locator(".diff-code").count();
    expect(cells).toBe(1);
  });

  test("narrow viewport: the header keeps its refs and nothing pans off screen", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await openCommitDrawer(page);
    await enterReview(page);

    const content = page.locator('[data-slot="drawer-content"]');
    await expect(content).toBeVisible();

    // The identity, in text. Reserving 24rem of a 390px drawer for a control
    // cluster left the title and both refs at zero width: a header of two link
    // glyphs and an ellipsis, with every word of it truncated away.
    const title = page.locator('[data-slot="drawer-title"]');
    await expect(title).toHaveText("feat: e2e commit under review");
    const titleBox = await title.boundingBox();
    expect(titleBox).not.toBeNull();
    if (titleBox) expect(titleBox.width).toBeGreaterThan(100);
    const branch = page.getByTestId("commit-drawer-branch").first();
    await expect(branch).toBeVisible();
    const branchBox = await branch.boundingBox();
    expect(branchBox).not.toBeNull();
    if (branchBox) expect(branchBox.width).toBeGreaterThan(60);
    await expect(page.getByTestId("commit-drawer-sha-text")).toBeVisible();

    // The control cluster is inside the drawer rather than clipped off its left
    // edge: overlaid in the corner it ran ~360px wide against a 370px drawer,
    // and `Commit` lost its first letter to the clip.
    for (const id of ["diff-scope-commit", "diff-scope-task", "diff-drawer-download-patch"]) {
      const box = await page.getByTestId(id).boundingBox();
      expect(box, `${id} should be laid out`).not.toBeNull();
      if (box) expect(box.x).toBeGreaterThanOrEqual(0);
    }
    // Nothing sticks out of the drawer's own box, on either side. Measured on
    // real elements rather than `scrollWidth`: vaul gives `DrawerContent` an
    // `::after` that runs 200% past its edge (it fills the gap while the panel
    // is dragged), so the box reports ~1100px of scroll width with every child
    // sitting neatly inside 370.
    const strays = await content.evaluate((root) => {
      const box = root.getBoundingClientRect();
      const out: string[] = [];
      const walk = (el: Element) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        const painted = style.display !== "none" && style.visibility !== "hidden";
        if (painted && rect.width > 0 && (rect.right > box.right + 2 || rect.left < box.left - 2)) {
          out.push(
            `${el.tagName}[${el.getAttribute("data-testid") ?? ""}] ${String(Math.round(rect.left))}..${String(Math.round(rect.right))}`,
          );
        }
        for (const child of Array.from(el.children)) walk(child);
      };
      walk(root);
      return out;
    });
    expect(strays, "everything must fit inside the drawer").toEqual([]);
  });

  test("a summary-only commit explains itself instead of claiming no changes", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    // From the sidebar's Git row: the comments earlier tests sent push this
    // older commit out of the chat transcript's rendered window.
    await page
      .getByRole("button", { name: "Commit: feat: e2e commit past the size cap", exact: true })
      .click();
    await expect(page.getByRole("button", { name: "Expand drawer" })).toBeVisible({
      timeout: 20_000,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await enterReview(page);

    // The file list survived the cap, so the tree is real.
    await expect(page.getByTestId("diff-file-sheet-trigger")).toContainText("2 files");
    await expect(page.getByText("Diff too large for snapshot", { exact: true })).toBeVisible();
    await expect(page.getByText("No textual changes.", { exact: false })).toHaveCount(0);
    await expect(page.getByTestId("diff-snapshot-time")).toHaveCount(1);
  });

  test("a file past the sync tokenize gate renders, then gets highlighted by the worker", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    await openCommitDrawer(page, "feat: e2e commit with a large file");
    await enterReview(page);

    const pane = page.getByTestId("diff-content-padding");
    await expect(pane.getByText("export const value0 =", { exact: false })).toBeVisible();
    // Only the worker can have produced these: the file is past the gate that
    // keeps tokenizing in render.
    await expect(pane.locator(".diff-code .token").first()).toBeVisible({ timeout: 15_000 });
  });

  test("Mod-Enter saves and closes; root Mod-Enter sends, never past an open comment", async ({
    page,
  }) => {
    const submits = captureReviewSubmits(page);
    const editor = await openLineComment(page);
    const root = page.getByTestId("diff-review-root");
    await editor.pressSequentially("Name the **constant**.", { delay: 5 });
    await editor.press("ControlOrMeta+Enter");
    await expect(editor).toHaveCount(0);
    await expect(page.getByTestId("diff-review-submit")).toBeEnabled();
    expect(submits).toHaveLength(0);
    await expect(root).toBeFocused();

    // With the comment open again, neither focus inside its card nor on the
    // root sends.
    await revealFromNavigator(page, "Name the **constant**.");
    await expect(editor).toBeVisible();
    await page
      .getByTestId("comment-card")
      .getByRole("button", { name: "Save", exact: true })
      .focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await root.focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(editor).toBeVisible();
    // Nor does the comment list, open over the root.
    await page
      .getByTestId("comment-bar")
      .getByRole("button", { name: "1 comment", exact: true })
      .click();
    await expect(page.locator(".comment-navigator-item")).toHaveCount(1);
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.keyboard.press("Escape");
    await expect(page.locator(".comment-navigator-item")).toHaveCount(0);
    await expect(root).toBeVisible();
    expect(submits).toHaveLength(0);

    await editor.press("Escape");
    await expect(editor).toHaveCount(0);
    await expect(root).toBeFocused();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(root).toHaveCount(0, { timeout: 15_000 });
    expect(submits).toHaveLength(1);
    expect(submits[0]).toContain("Name the **constant**.");
  });

  test("the general note's shortcut sends, waits for an open comment or picker, and follows the pref", async ({
    page,
  }) => {
    const submits = captureReviewSubmits(page);
    const editor = await openLineComment(page);
    const root = page.getByTestId("diff-review-root");
    const feedback = page.getByRole("textbox", { name: "General comment" });
    await editor.fill("Held while open.");

    // An open line comment holds the note's Enter.
    await feedback.click();
    await expect(editor).toBeVisible();
    await feedback.pressSequentially("Overall note", { delay: 5 });
    await feedback.press("Enter");
    await expect(root).toBeVisible();
    expect(submits).toHaveLength(0);
    await editor.press("Escape");
    await expect(editor).toHaveCount(0);

    // So does an open mention picker.
    await feedback.click();
    await feedback.press("End");
    await feedback.pressSequentially(" @", { delay: 5 });
    const picker = page.getByTestId("comment-bar").getByTestId("mention-popover");
    await expect(picker).toBeVisible();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(root).toBeVisible();
    expect(submits).toHaveLength(0);
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await feedback.press("Backspace");

    // Clear in the comment list leaves the note alone, and its shortcut sends it.
    await page
      .getByTestId("comment-bar")
      .getByRole("button", { name: "1 comment", exact: true })
      .click();
    await page.getByRole("button", { name: "Clear all comments" }).click();
    await expect(page.locator(".comment-navigator-item")).toHaveCount(0);
    await feedback.click();
    await feedback.press("End");
    await feedback.press("Enter");
    await expect(root).toHaveCount(0, { timeout: 15_000 });
    expect(submits).toHaveLength(1);
    expect(submits[0]).toContain("Overall note");
    expect(submits[0]).not.toContain("Held while open.");
  });

  test("a held Enter or Mod-Enter does one thing, and the note's formatting toolbar holds the batch", async ({
    page,
  }) => {
    const submits = captureReviewSubmits(page);
    const editor = await openLineComment(page);
    const root = page.getByTestId("diff-review-root");
    await editor.fill("Saved by one press.");

    // Held: the first press saves and closes; the auto-repeat that follows
    // lands on the root and must not send.
    await page.keyboard.down("ControlOrMeta");
    await page.keyboard.down("Enter");
    await expect(editor).toHaveCount(0);
    await expect(root).toBeFocused();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await page.keyboard.up("ControlOrMeta");
    await expect(root).toBeVisible();
    expect(submits).toHaveLength(0);

    // Enter held to pick a mention (Send with = Enter): the first press picks,
    // the auto-repeat that follows in the note must not send.
    const bar = page.getByTestId("comment-bar");
    const feedback = bar.getByRole("textbox", { name: "General comment" });
    await feedback.click();
    await feedback.pressSequentially("Overall note @", { delay: 5 });
    const picker = bar.getByTestId("mention-popover");
    await expect(picker.locator('[data-mention-index="0"]')).toBeVisible();
    await page.keyboard.down("Enter");
    await expect(picker).toBeHidden();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect(root).toBeVisible();
    expect(submits).toHaveLength(0);

    // A selection in the note shows the formatting toolbar, which holds the
    // shortcut like any other popover.
    await feedback.press("Shift+Home");
    const toolbar = bar.locator(".milkdown-selection-toolbar");
    await expect(toolbar).toBeVisible();
    await feedback.press("ControlOrMeta+Enter");
    await expect(root).toBeVisible();
    expect(submits).toHaveLength(0);

    await feedback.press("End");
    await expect(toolbar).toBeHidden();
    await feedback.press("ControlOrMeta+Enter");
    await expect(root).toHaveCount(0, { timeout: 15_000 });
    expect(submits).toHaveLength(1);
    expect(submits[0]).toContain("Saved by one press.");
    expect(submits[0]).toContain("Overall note");
  });

  test("narrow viewport: the open file panel holds Mod-Enter, even from its filter", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const submits = captureReviewSubmits(page);
    const editor = await openLineComment(page);
    const root = page.getByTestId("diff-review-root");
    await editor.fill("Kept behind the file panel.");
    await editor.press("ControlOrMeta+Enter");
    await expect(editor).toHaveCount(0);

    await page.getByTestId("diff-file-sheet-trigger").click();
    const panel = page.getByTestId("diff-file-panel");
    await expect(panel).toBeVisible();
    const filter = panel.getByRole("textbox", { name: "Filter changed files" });
    await filter.focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(panel).toBeVisible();
    await root.focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(panel).toBeVisible();
    expect(submits).toHaveLength(0);

    await page.getByTestId("diff-file-panel-close").click();
    await expect(panel).toHaveCount(0);
    await root.focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(root).toHaveCount(0, { timeout: 15_000 });
    expect(submits).toHaveLength(1);
    expect(submits[0]).toContain("Kept behind the file panel.");
  });

  test("with Send with = Cmd/Ctrl+Enter, the general note's Enter starts a line and Mod-Enter sends", async ({
    page,
  }) => {
    const submits = captureReviewSubmits(page);
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = (await page.context().cookies())
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
    const client = createTrpcClient(projectBaseURL(), cookies);
    await client.user.updateUiPrefs.mutate({ submitShortcut: "mod-enter" });
    try {
      await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
      await suppressToastPointerEvents(page);
      await openCommitDrawer(page);
      await enterReview(page);
      const root = page.getByTestId("diff-review-root");
      const feedback = page.getByRole("textbox", { name: "General comment" });
      await feedback.click();
      await feedback.pressSequentially("First line", { delay: 5 });
      await feedback.press("Enter");
      await feedback.pressSequentially("Second line", { delay: 5 });
      await expect(feedback.locator("p")).toHaveCount(2);
      expect(submits).toHaveLength(0);
      await feedback.press("ControlOrMeta+Enter");
      await expect(root).toHaveCount(0, { timeout: 15_000 });
      expect(submits).toHaveLength(1);
      expect(submits[0]).toContain("Second line");
    } finally {
      await client.user.updateUiPrefs.mutate({ submitShortcut: "enter" });
    }
  });

  test("an amend's replaced commit strikes through in the chat and leaves the sidebar, live", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, seed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
    const inject = (sha: string) =>
      client.e2e.injectCommitArtifact.mutate({
        projectId,
        taskId,
        sha,
        branch: "unc/commit-review-454/coordinator",
        message: "fix: amended subject",
        changedFiles: [
          { path: "app/src/amended.ts", kind: "modified", additions: 1, deletions: 0 },
        ],
      });
    const older = (await inject(PRE_AMEND_SHA)).artifactId;
    const newer = (await inject(AMENDED_SHA)).artifactId;
    const setWithdrawn = (withdrawn: boolean) =>
      client.e2e.setCommitArtifactWithdrawn.mutate({
        projectId,
        taskId,
        artifactId: older,
        withdrawn,
      });

    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    const transcript = page.locator(".chat-transcript-scroll");
    const sidebar = page.locator(".rside-body:visible");
    const chatRow = (id: string) => transcript.locator(`[data-artifact-id="${id}"]`);
    const sidebarRow = (id: string) => sidebar.locator(`[data-artifact-id="${id}"]`);

    // Both surfaces have loaded both fixtures before the mutation.
    await expect(chatRow(older)).toHaveCount(1, { timeout: 20_000 });
    await expect(chatRow(newer)).toHaveCount(1);
    await expect(sidebarRow(older)).toHaveCount(1);
    await expect(sidebarRow(newer)).toHaveCount(1);
    await expect(chatRow(older)).not.toHaveAttribute("data-withdrawn", /.*/);

    await setWithdrawn(true);
    await expect(chatRow(older)).toHaveAttribute("data-withdrawn", "true", { timeout: 20_000 });
    await expect(chatRow(older).locator(".line-through")).toHaveText("fix: amended subject");
    await expect(chatRow(newer)).not.toHaveAttribute("data-withdrawn", /.*/);
    await expect(chatRow(newer).locator(".line-through")).toHaveCount(0);
    await expect(sidebarRow(older)).toHaveCount(0);
    await expect(sidebarRow(newer)).toHaveCount(1);

    // The surviving sidebar row is the amended commit.
    await sidebarRow(newer).click();
    await expect(page.getByTestId("commit-drawer-sha-text")).toHaveText(
      new RegExp(AMENDED_SHA.slice(0, 7)),
      { timeout: 20_000 },
    );
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("commit-drawer-sha-text")).toHaveCount(0);
    // The withdrawn chat row still opens its commit, marked as withdrawn.
    await chatRow(older).click();
    await expect(page.getByTestId("commit-drawer-withdrawn")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(PRE_AMEND_SHA.slice(0, 7), { exact: true }).first()).toBeVisible();

    await setWithdrawn(false);
    await expect(chatRow(older)).not.toHaveAttribute("data-withdrawn", /.*/, {
      timeout: 20_000,
    });
    await expect(chatRow(older).locator(".line-through")).toHaveCount(0);
    await expect(sidebarRow(older)).toHaveCount(1);
    await expect(sidebarRow(newer)).toHaveCount(1);
  });

  test("tree rows align sibling files with sibling folders, clear the comment lane, and keep labels at 200px", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await loginViaApi(page, seed);
    const template = "app/src/server/mcp/register-tools.ts";
    // Branching paths: a folder beside files at several depths, a long folder
    // name beside a file, and a root-level file whose comment pin sits in the
    // tree's left lane.
    const extra = [
      "app/src/server/mcp/reports/index.ts",
      "app/src/trpc/client.ts",
      "app/src/trpc/routers/member.ts",
      "app/drizzle/migrations/_journal.json",
      "README.md",
    ];
    await page.route("**/api/trpc/**", async (route) => {
      const url = new URL(route.request().url());
      if (!url.pathname.includes("diff.getScopeDiff")) return route.fallback();
      const inputs = JSON.parse(url.searchParams.get("input") ?? "{}") as Record<
        string,
        { json?: { scope?: string } }
      >;
      const response = await route.fetch();
      const payload = (await response.json()) as { result?: { data?: { json?: ScopeDiff } } }[];
      for (const [index, entry] of payload.entries()) {
        const data = entry.result?.data?.json;
        if (inputs[String(index)]?.json?.scope !== "commit" || !data) continue;
        const source = data.files.find((file) => file.path === template);
        if (!source) continue;
        data.files = [...data.files, ...extra.map((path) => ({ ...source, path }))];
      }
      await route.fulfill({ response, json: payload });
    });

    const root = page.getByTestId("diff-review-root");
    const tree = root.getByTestId("diff-file-tree");
    const fileLabel = (path: string) =>
      tree.getByTestId(`diff-file-${path}`).locator("span.truncate.font-mono");
    const folderRow = (name: string) => tree.locator(`button[title="${name}"]`);
    const x = async (locator: ReturnType<Page["locator"]>) => {
      const box = await locator.boundingBox();
      if (!box) throw new Error("Tree row is not rendered");
      return box.x;
    };
    const open = async () => {
      await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
      await suppressToastPointerEvents(page);
      await openCommitDrawer(page);
      await enterReview(page);
      await expect(tree.getByTestId("diff-file-README.md")).toBeVisible({ timeout: 15_000 });
    };

    await open();
    const reports = folderRow("reports");
    const reportsLabel = reports.locator("span.font-mono");
    const sibling = fileLabel(template);
    expect(Math.abs((await x(sibling)) - (await x(reportsLabel)))).toBeLessThanOrEqual(1);
    expect(
      Math.abs(
        (await x(fileLabel("app/src/server/mcp/reports/index.ts"))) - (await x(reportsLabel)) - 12,
      ),
    ).toBeLessThanOrEqual(1);
    await reports.click();
    await expect(tree.getByTestId("diff-file-app/src/server/mcp/reports/index.ts")).toHaveCount(0);
    expect(Math.abs((await x(sibling)) - (await x(reportsLabel)))).toBeLessThanOrEqual(1);

    // A root-level file with a draft: its pin stays left of its status chip.
    await tree.getByTestId("diff-file-README.md").click();
    await root.locator('[data-diff-side="new"][data-diff-line="10"]').click();
    const editor = root.getByRole("textbox", { name: "What should change?" });
    await editor.fill("Root file draft.");
    await editor.press("Escape");
    const pin = page
      .getByRole("navigation", { name: "Files with comments" })
      .locator('[data-comment-rail-pin="README.md"]');
    await expect(pin).toBeVisible();
    const chip = tree.getByTestId("diff-file-README.md").locator(".chip");
    const pinBox = await pin.boundingBox();
    const chipBox = await chip.boundingBox();
    if (!pinBox || !chipBox) throw new Error("Pin or chip missing");
    expect(pinBox.x + pinBox.width).toBeLessThanOrEqual(chipBox.x);
    // An 18px dot, the diff badges' height; root rows start just past the pin.
    const dotBox = await pin.locator("span").boundingBox();
    expect(dotBox?.width).toBe(18);
    expect(dotBox?.height).toBe(18);
    const treeLeft = (await tree.boundingBox())?.x ?? 0;
    const rowPadding = await tree
      .getByTestId("diff-file-README.md")
      .evaluate((row) => getComputedStyle(row).paddingLeft);
    expect(rowPadding).toBe("24px");
    expect(chipBox.x - treeLeft).toBeGreaterThanOrEqual(24);
    await chip.hover({ timeout: 5_000 });

    // The narrowest comfortable width a reviewer can pick.
    await page.evaluate(() => {
      window.localStorage.setItem("unc.diff-review.tree-width", "200");
    });
    await open();
    await expect(root.getByTestId("diff-resize-handle")).toHaveAttribute("aria-valuenow", "200");
    const treeBox = await tree.boundingBox();
    expect(Math.abs((treeBox?.width ?? 0) - 184)).toBeLessThanOrEqual(1);
    const siblingBox = await sibling.boundingBox();
    expect(siblingBox?.width ?? 0).toBeGreaterThanOrEqual(36);
    expect(Math.abs((await x(sibling)) - (await x(reportsLabel)))).toBeLessThanOrEqual(1);
    const longFolder = folderRow("20260101120000_add_column");
    const longLabel = longFolder.locator("span.font-mono");
    expect(await longLabel.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
      true,
    );
    expect(
      Math.abs((await x(longLabel)) - (await x(fileLabel("app/drizzle/migrations/_journal.json")))),
    ).toBeLessThanOrEqual(1);
  });

  // Last in the serial run: it moves the project's default repository.
  test("after the project's default moves to a sibling, the commit drawer shows branch refs as text", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, seed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
    const sibling = { repoUrl: "https://github.com/acme/api-next", forgeRepoId: "202" };
    // The task keeps its commits and its pin to A; the project now defaults
    // to a sibling, and its current repository is that sibling.
    await client.e2e.historicalBranchFixture.mutate({
      kind: "pin",
      projectId,
      taskId,
      repoUrl: "https://github.com/acme/api",
      gitProvider: "github",
      forgeRepoId: "101",
    });
    await client.e2e.historicalBranchFixture.mutate({
      kind: "sibling-default",
      projectId,
      ...sibling,
    });

    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await openCommitDrawer(page);
    const content = page.locator('[data-slot="drawer-content"]');
    await expect(page.getByTestId("commit-drawer-branch")).toContainText(
      "unc/commit-review-454/coordinator",
    );
    await expect(page.getByTestId("commit-drawer-branch-link")).toHaveCount(0);
    await expect(content.locator('a[href*="/tree/"]')).toHaveCount(0);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await content.getByTestId("commit-drawer-branch").hover();
    await content.getByRole("button", { name: "Copy branch name", exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe("unc/commit-review-454/coordinator");
    // A pin without producing execution evidence cannot open any destination.
    await expect(content.locator('a[href*="/commit/"]')).toHaveCount(0);
    const sha = page.getByTestId("commit-drawer-sha-text");
    await expect(sha).toHaveText(SHA.slice(0, 7));
    await expect(page.getByTestId("commit-drawer-sha-link")).toHaveCount(0);
    const calls: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("task.resolveHistoricalCommitLink")) calls.push(r.url());
    });
    const tabs = page.context().pages();
    await sha.click();
    await content.getByRole("button", { name: "Copy commit sha", exact: true }).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(SHA);
    expect(page.context().pages()).toEqual(tabs);
    expect(calls).toEqual([]);

    // Expanded to the task scope, the base ref is text too.
    await enterReview(page);
    await page.getByTestId("diff-scope-task").click();
    await expect(page.getByTestId("diff-scope-task")).toHaveAttribute("aria-selected", "true");
    // Base from the saved task snapshot, then the head; the unmarked "base"
    // placeholder shown while the snapshot loads does not count.
    await expect(content.getByTestId("commit-drawer-branch")).toHaveText([
      "master",
      "unc/commit-review-454/coordinator",
    ]);
    await expect(content.getByTestId("commit-drawer-branch-link")).toHaveCount(0);
    await expect(content.locator('a[href*="/tree/"]')).toHaveCount(0);
    expect(await content.innerHTML()).not.toContain("github.com/acme/api/tree");
    expect(await content.innerHTML()).not.toContain("github.com/acme/api-next/tree");

    // The separate scope drawer keeps its existing branch links.
    await page.keyboard.press("Escape");
    await expect(content).toHaveCount(0);
    await page.getByTestId("sidebar-git-heading").click();
    await expect(page.getByTestId("commit-drawer-branch-link").first()).toBeVisible();
  });
});
