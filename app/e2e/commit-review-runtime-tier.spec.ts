import { sealForAccount } from "./helpers/sealed-secrets";
import { test, expect, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { connectFakeRuntime, diffSnapshotFixture, type FakeRuntime } from "./helpers/fake-runtime";
import { loginViaApi } from "./helpers/login";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gotoResolved } from "./helpers/nav";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}
function uniqueSuffix() {
  return crypto.randomUUID().slice(0, 8);
}
const PENDING_SHA = "4".repeat(40);
const SHA = "3f1c9ade5b6c7d8e9f0a1b2c3d4e5f60718293a4";
const patch = (text: string) => `@@ -1 +1 @@\n-before\n+${text}\n`;
const files = ["aaa-first.ts", "scratch.ts"].map((name) => ({
  path: `app/src/${name}`,
  kind: "modified" as const,
  additions: 1,
  deletions: 1,
  diff: patch(`snapshot ${name}`),
  old: "before\n",
  new: `snapshot ${name}\n`,
}));
const largeFiles = ["big-one.ts", "big-two.ts"].map((name) => ({
  path: `app/src/${name}`,
  kind: "modified" as const,
  additions: 1,
  deletions: 1,
  diff: patch(`${name} ${"x".repeat(140_000)}`),
}));
test.describe("Commit review — durable snapshots", () => {
  test.describe.configure({ mode: "serial" });
  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let runtime: FakeRuntime;
  let snapshotIdentity: { agentId: string; generation: number; incarnation: string };
  let projectId = "",
    taskId = "";
  test.beforeAll(async ({ request }, testInfo) => {
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-rttier-${unique}@example.com`,
      password: "password12345",
      handle: `pwrttier-${unique}`,
      organizationHandle: `rttier-e2e-org-${unique}`,
    });
  });

  test.afterAll(async () => {
    await runtime.close();
  });

  test("setup: upload snapshots through the runtime route", async ({ page }) => {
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

    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `rttier-test-${unique}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!project) throw new Error("Failed to create project");
    projectId = project.id;

    const role = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Failed to create coordinator role");

    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");

    const task = await client.task.create.mutate({
      projectId,
      workflowId: workflow.id,
      slug: `task-rttier-${unique}`,
      title: "Runtime-served review",
      content: "Test task content",
      requirePlanApproval: false,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    taskId = task.id;

    const created = await client.runtime.create.mutate({
      name: `snapshot-${unique}`,
      accountId: seed.organizationId,
    });
    runtime = await connectFakeRuntime(client, origin, { created, ackCommands: true });
    // Before the commit artifacts, which need an agent to attribute to. The
    // spawn chain binds it to the socket. `wireName: "coordinator"` is
    // load-bearing: owner discovery and the sidebar both resolve
    // `(task_id, wire_name)`, and an agent under any other wire name is one no
    // production lookup can find, which renders an empty panel with no error to
    // show for it.
    const turnIncarnationId = crypto.randomUUID();
    const coordinator = await client.e2e.injectAgent.mutate({
      projectId,
      taskId,
      roleId: role.id,
      wireName: "coordinator",
      state: "working",
      runtimeId: runtime.runtimeId,
      pid: 4242,
      turnIncarnationId,
      seedLifecycle: true,
    });
    const agentId = String(coordinator.agentId);
    runtime.rememberAgentIdentity(agentId, {
      executionGeneration: 0,
      spawnIncarnationId: turnIncarnationId,
      turnEpoch: 0,
    });
    const identity = { agentId, generation: 0, incarnation: turnIncarnationId };
    snapshotIdentity = identity;
    await expect(
      runtime.uploadDiffSnapshot({
        ...identity,
        incarnation: crypto.randomUUID(),
        seq: 1,
        ...diffSnapshotFixture("task", files),
      }),
    ).rejects.toThrow("409");
    for (const [index, scope] of (["task", "uncommitted"] as const).entries()) {
      await runtime.uploadDiffSnapshot({
        ...identity,
        seq: index + 1,
        ...diffSnapshotFixture(scope, files),
      });
    }
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=",
      "base64",
    );
    const image = {
      path: "image.png",
      kind: "modified" as const,
      binary: true,
      additions: 0,
      deletions: 0,
      mimeType: "image/png",
      old: png,
      new: png,
    };
    await runtime.uploadDiffSnapshot({
      ...identity,
      seq: 3,
      ...diffSnapshotFixture("commit", [...largeFiles, image], SHA),
    });
    await client.e2e.injectCommitArtifact.mutate({
      projectId,
      taskId,
      sha: SHA,
      branch: "unc/snapshot/coordinator",
      message: "feat: snapshot commit",
      changedFiles: [...largeFiles, image].map(({ path, kind, additions, deletions }) => ({
        path,
        kind,
        additions,
        deletions,
      })),
    });
    await runtime.sendSignal({
      type: "WorktreeChanged",
      agentId,
      dirty: true,
      uncommittedOnly: true,
      changedFiles: files.map(({ path, kind, additions, deletions }) => ({
        path,
        kind,
        additions,
        deletions,
      })),
    });
    expect(
      runtime.commands().filter(({ command }) => /ReadDiff|ReadBlob/.test(command.type)),
    ).toEqual([]);
  });

  async function open(page: Page) {
    await loginViaApi(page, seed);
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
  }
  async function review(page: Page) {
    await page.getByRole("button", { name: "Expand drawer" }).click();
    await expect(page.getByRole("button", { name: "Collapse drawer" })).toBeVisible();
  }
  /** Every diff view dates its snapshot once, in the header; files carry no timestamp. */
  async function timestamps(page: Page) {
    const time = page.getByTestId("diff-snapshot-time");
    await expect(time).toHaveCount(1);
    await expect(time).toContainText("Snapshot");
  }
  test("a task-chat commit waits for publication and shows its diff without reload", async ({
    page,
  }) => {
    await open(page);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      projectBaseURL(),
      cookies.map((c) => `${c.name}=${c.value}`).join("; "),
    );
    await client.e2e.injectCommitArtifact.mutate({
      projectId,
      taskId,
      sha: PENDING_SHA,
      branch: "unc/snapshot/coordinator",
      message: "feat: delayed snapshot",
      changedFiles: files.map(({ path, kind, additions, deletions }) => ({
        path,
        kind,
        additions,
        deletions,
      })),
    });
    await page.getByText("feat: delayed snapshot", { exact: false }).first().click();
    await expect(page.getByText("Waiting for the commit snapshot…", { exact: true })).toBeVisible();
    await review(page);
    await expect(page.getByText("Waiting for the commit snapshot…", { exact: true })).toBeVisible();
    await runtime.uploadDiffSnapshot({
      ...snapshotIdentity,
      seq: 4,
      ...diffSnapshotFixture("commit", files, PENDING_SHA),
    });
    await expect(page.getByText("snapshot aaa-first.ts", { exact: false })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole("button", { name: "Collapse drawer" }).click();
    await page.getByTestId("commit-file-app/src/scratch.ts").click();
    await expect(page.getByText("snapshot scratch.ts", { exact: false })).toBeVisible();
    await runtime.close();
    await expect
      .poll(
        async () =>
          (await client.runtime.list.query()).find((r) => r.id === runtime.runtimeId)
            ?.socketConnected,
      )
      .toBe(false);
  });
  test("task, uncommitted and selected file remain reviewable after disconnect", async ({
    page,
  }) => {
    await open(page);
    await page.getByTestId("sidebar-changes-heading").click();
    await page.getByTestId("diff-scope-task").click();
    await expect(page.getByText("snapshot aaa-first.ts", { exact: false })).toBeVisible();
    await timestamps(page);
    await page.getByTestId("diff-scope-uncommitted").click();
    await expect(page.getByText("snapshot aaa-first.ts", { exact: false })).toBeVisible();
    await timestamps(page);
    await page.getByTestId("diff-file-app/src/scratch.ts").click();
    await expect(page.getByText("snapshot scratch.ts", { exact: false })).toBeVisible();
    await expect(page.getByText("snapshot aaa-first.ts", { exact: false })).toHaveCount(0);
    await timestamps(page);
    await expect(page.getByText("No snapshot yet", { exact: true })).toHaveCount(0);
  });
  test("a sidebar file click opens the persisted per-file diff with its timestamp", async ({
    page,
  }) => {
    await open(page);
    await page.locator("button.sb-row", { hasText: "scratch.ts" }).click();
    await expect(page.getByText("snapshot scratch.ts", { exact: false })).toBeVisible();
    await expect(page.getByTestId("diff-snapshot-time").last()).toContainText("Snapshot");
    await expect(page.getByText("No snapshot yet", { exact: true })).toHaveCount(0);
  });
  test("task-chat commit opens all bodies above 256 KiB and image old/new previews", async ({
    page,
  }) => {
    expect(largeFiles.reduce((sum, f) => sum + Buffer.byteLength(f.diff), 0)).toBeGreaterThan(
      256 * 1024,
    );
    await open(page);
    await page.getByText("feat: snapshot commit", { exact: false }).first().click();
    await review(page);
    for (const file of largeFiles) {
      await page.getByTestId(`diff-file-${file.path}`).click();
      await expect(
        page.locator(".diff-line").filter({ hasText: `${file.path.split("/").pop()} xxx` }),
      ).toBeVisible();
      await timestamps(page);
      await expect(page.getByText("No textual changes.", { exact: false })).toHaveCount(0);
    }
    await page.getByTestId("diff-file-image.png").click();
    await expect(page.getByTestId("diff-image-compare")).toBeVisible();
    for (const side of ["Old", "New"]) {
      const img = page.getByAltText(`${side} image.png`);
      await expect(img).toBeVisible();
      await expect
        .poll(() =>
          img.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0),
        )
        .toBe(true);
    }
    await timestamps(page);
  });
});
