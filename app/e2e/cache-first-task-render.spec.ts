import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import superjson from "superjson";
import {
  seedCacheFixture,
  holdCacheNetwork,
  holdCacheNetworkStaged,
  waitForCheckpointedTask,
  waitForDurableTask,
  detailCalls,
} from "./helpers/cache-first";
import { gotoResolved } from "./helpers/nav";
import { captureTrpcProcedureCalls } from "./helpers/trpc-request-capture";
import {
  readCheckpointRows,
  readClientCacheStore,
  readTaskSliceRows,
  writeClientCacheRows,
} from "./helpers/client-db";
import {
  RESOURCE_JOINED_TASK_SLICE_PATHS,
  TASK_DETAIL_QUERY_PATHS,
  type TaskDetailQueryPath,
} from "../src/lib/client-cache/policy";
import { clientCheckpointSchema, type ClientCheckpoint } from "../src/lib/client-cache/schema";
import { taskCacheValueSchema } from "../src/lib/task-entity-cache-checkpoint";
import type { TaskCacheRecord } from "../src/lib/task-entity-cache";

declare global {
  interface Window {
    __syncTrace: SyncTrace;
  }
}

/** What the page saw of the Syncing status line since it was last armed. */
interface SyncTrace {
  /** Text whose first appearance is checked against the status line. */
  prose: string | null;
  /** Whether the status line was mounted when `prose` first appeared. */
  atFirstProse: boolean | null;
  /** Times the status line appeared: inserted, or an element taking its test id. */
  mounts: number;
  /** Times it went: removed, or its element dropping the test id. */
  removals: number;
}

const SYNC_STATUS_SELECTOR = '[data-testid="task-sync-status"]';

/** Records every mount and removal of the Syncing status line, from the first document on. */
async function traceSyncStatus(page: Page, prose: string) {
  await page.addInitScript(
    ({ selector, text }) => {
      const trace: SyncTrace = { prose: text, atFirstProse: null, mounts: 0, removals: 0 };
      window.__syncTrace = trace;
      const count = (nodes: NodeList) => {
        let hits = 0;
        nodes.forEach((node) => {
          if (!(node instanceof Element)) return;
          hits += node.matches(selector) ? 1 : node.querySelectorAll(selector).length;
        });
        return hits;
      };
      new MutationObserver((mutations) => {
        const current = window.__syncTrace;
        for (const mutation of mutations) {
          if (mutation.type === "attributes") {
            // The line's root is reused when it swaps with the agent line, so
            // the status appears and goes by its test id changing.
            const was = mutation.oldValue === "task-sync-status";
            const is = (mutation.target as Element).matches(selector);
            if (is && !was) current.mounts += 1;
            if (was && !is) current.removals += 1;
            continue;
          }
          current.mounts += count(mutation.addedNodes);
          current.removals += count(mutation.removedNodes);
        }
        if (current.prose && current.atFirstProse === null) {
          if (document.body.textContent.includes(current.prose))
            current.atFirstProse = document.querySelector(selector) !== null;
        }
      }).observe(document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-testid"],
        attributeOldValue: true,
      });
    },
    { selector: SYNC_STATUS_SELECTOR, text: prose },
  );
}

const syncTrace = (page: Page) => page.evaluate(() => window.__syncTrace);

/** Restarts the trace in this document, checking the next appearance of `prose`. */
const armSyncTrace = (page: Page, prose: string) =>
  page.evaluate((text) => {
    window.__syncTrace = { prose: text, atFirstProse: null, mounts: 0, removals: 0 };
  }, prose);

const syncStatus = (page: Page) => page.getByTestId("task-sync-status");

const isTaskDetailPath = (procedure: string): procedure is TaskDetailQueryPath =>
  (TASK_DETAIL_QUERY_PATHS as readonly string[]).includes(procedure);

const background = new Set<TaskDetailQueryPath>([
  "task.snapshot",
  "task.actions",
  ...RESOURCE_JOINED_TASK_SLICE_PATHS,
]);
/**
 * Closes the app tab and rewrites the persisted cache from a same-origin page
 * that runs no app code, so no writer flush can overwrite the edit. The task's
 * `task.snapshot` slice row gets a task with a legacy `templateId` field and no
 * required `loopId` field, so it does not parse as an entity.
 */
async function corruptPersistedSnapshot(
  page: Page,
  context: BrowserContext,
  baseURL: string,
  taskId: string,
  edit: (checkpoint: ClientCheckpoint) => ClientCheckpoint,
): Promise<Page> {
  await page.close();
  const editor = await context.newPage();
  await editor.goto(`${baseURL}/api/health`);
  const checkpointRow = (await readCheckpointRows(editor)).find(
    (row) => row.key === "entity-store",
  );
  if (!checkpointRow) throw new Error("checkpoint missing");
  const checkpoint = clientCheckpointSchema.parse(superjson.parse(checkpointRow.value));
  expect(
    checkpoint.envelopes.some(
      (envelope) => envelope.kind === "snapshot" && envelope.input.taskId === taskId,
    ),
  ).toBe(true);
  await writeClientCacheRows(editor, "checkpoint", [
    { ...checkpointRow, value: superjson.stringify(edit(checkpoint)) },
  ]);
  const snapshotRow = (await readTaskSliceRows(editor)).find(
    (row) => row.taskId === taskId && row.path === "task.snapshot",
  );
  if (!snapshotRow) throw new Error("snapshot slice row missing");
  const value = superjson.parse<{ task: TaskCacheRecord }>(snapshotRow.value);
  const { loopId, ...task } = value.task;
  await writeClientCacheRows(editor, "taskSlices", [
    {
      ...snapshotRow,
      value: superjson.stringify({ ...value, task: { ...task, templateId: loopId } }),
    },
  ]);
  return editor;
}

const stripSnapshotSlot =
  (taskId: string) =>
  (checkpoint: ClientCheckpoint): ClientCheckpoint => ({
    ...checkpoint,
    envelopes: checkpoint.envelopes.map((envelope) =>
      envelope.kind === "snapshot" && envelope.input.taskId === taskId
        ? { ...envelope, slots: {} }
        : envelope,
    ),
  });

const editor = (page: Page) =>
  page.locator('[data-editor-ready="true"] [contenteditable="true"]').last();
const rightSidebar = (page: Page) =>
  page
    .locator('[data-slot="sidebar"]')
    .filter({ has: page.locator(".rside-body") })
    .last();

test.describe("Cache-first task rendering", () => {
  test.setTimeout(90_000);
  test("warm reload paints cached rows, transcript, composer and sections with every RPC and socket frame held", async ({
    page,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const fixture = await seedCacheFixture(page, request, baseURL);
    await gotoResolved(page, `${baseURL}/api/go/task/${fixture.task.id}`);
    await expect(editor(page)).toBeVisible();
    await expect(page.getByText(fixture.prose).first()).toBeVisible();
    await waitForDurableTask(page, fixture.task.id);
    const calls = detailCalls(page);
    const lists = captureTrpcProcedureCalls(page, "task.list", "projectId");
    const changes = captureTrpcProcedureCalls(page, "task.listCardChanges", "projectId");
    const hold = await holdCacheNetwork(page);
    try {
      await page.reload({ waitUntil: "domcontentloaded" });
      await hold.started;
      await expect(page.getByTestId(`sidebar-task-link-${fixture.task.id}`)).toContainText(
        fixture.title,
      );
      await expect(page.getByText(fixture.prose).first()).toBeVisible();
      await expect(editor(page)).toBeVisible();
      await expect(rightSidebar(page).getByText(fixture.todoText).first()).toBeVisible();
      await expect(
        rightSidebar(page).getByText("Cache-Coordinator", { exact: true }).first(),
      ).toBeVisible();
      await expect(page.getByTestId("task-chat-loading")).toHaveCount(0);
      await expect(
        rightSidebar(page).getByRole("button", { name: "Archive", exact: true }),
      ).toBeDisabled();
      await editor(page).click();
      await page.keyboard.insertText("held draft");
      await expect(editor(page)).toContainText("held draft");
      await expect(page.getByTestId("task-chat-send")).toBeDisabled();
      await editor(page).press("Control+Enter");
      await expect(editor(page)).toContainText("held draft");
      hold.release();
      await expect(page.getByTestId("task-chat-send")).toBeEnabled();
      await expect(
        rightSidebar(page).getByRole("button", { name: "Archive", exact: true }),
      ).toBeEnabled();
      await expect.poll(() => changes.calls.length).toBeGreaterThan(0);
      for (const capture of calls) {
        if (capture.path === "task.childrenSlice") continue;
        if (background.has(capture.path))
          await expect.poll(() => capture.calls.length, { message: capture.path }).toBe(1);
        else expect(capture.calls, capture.path).toHaveLength(0);
      }
      expect(lists.calls).toHaveLength(0);
      await expect(editor(page)).toContainText("held draft");
    } finally {
      await hold.dispose();
      for (const capture of calls) capture.dispose();
      lists.dispose();
      changes.dispose();
    }
  });

  test("warm reload nests a linked child under its foreign collab parent with every RPC and socket frame held", async ({
    page,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const { seed, client, project: hub } = await seedCacheFixture(page, request, baseURL);
    const linked = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `cache-linked-${crypto.randomUUID().slice(0, 8)}`,
    });
    const seeded = await client.e2e.seedCollabWithLinkedChildren.mutate({
      projectId: hub.id,
      targetProjectId: linked.id,
    });
    const tasksPane = page.getByTestId("sidebar-tasks-pane");
    const projectBlock = (id: string) =>
      tasksPane.locator('[data-slot="collapsible"]').filter({
        has: page.getByTestId(`sidebar-project-link-${id}`),
      });
    const childRow = `sidebar-task-link-${seeded.linkedChildTaskId}`;
    const childHref = `/${seed.organizationHandle}/${linked.slug}/${String(seeded.linkedChildNumber)}`;
    const assertTree = async () => {
      const parent = projectBlock(hub.id).getByTestId(`sidebar-task-link-${seeded.parentTaskId}`);
      await expect(parent).toBeVisible();
      const nested = projectBlock(hub.id).getByTestId(childRow);
      await expect(nested).toBeVisible();
      await expect(nested).toHaveAttribute("href", childHref);
      await expect(projectBlock(linked.id).getByTestId(childRow)).toHaveCount(0);
    };
    await gotoResolved(page, `${baseURL}/api/go/task/${seeded.parentTaskId}`);
    await assertTree();
    // Both projects' lists must be checkpointed for the reload to restore the tree.
    await waitForCheckpointedTask(page, seeded.parentTaskId);
    await waitForCheckpointedTask(page, seeded.linkedChildTaskId);
    const hold = await holdCacheNetwork(page);
    try {
      await page.reload({ waitUntil: "domcontentloaded" });
      await hold.started;
      await assertTree();
      hold.release();
      await assertTree();
    } finally {
      await hold.dispose();
    }
  });

  const gates = {
    snapshot: "the snapshot",
    sidebar: "the sidebar batch",
    ws: "the /ws/ui replay",
  } as const;
  for (const gate of Object.keys(gates) as (keyof typeof gates)[]) {
    test(`warm reload: Syncing holds until ${gates[gate]} settles`, async ({
      page,
      request,
      baseURL,
    }) => {
      if (!baseURL) throw new Error("baseURL missing");
      const fixture = await seedCacheFixture(page, request, baseURL);
      await gotoResolved(page, `${baseURL}/api/go/task/${fixture.task.id}`);
      await expect(page.getByText(fixture.prose).first()).toBeVisible();
      await waitForDurableTask(page, fixture.task.id);
      await traceSyncStatus(page, fixture.prose);
      const calls = detailCalls(page);
      const lists = captureTrpcProcedureCalls(page, "task.list", "projectId");
      const hold = await holdCacheNetworkStaged(page, {
        stages: {
          snapshot: (procedures) => procedures.includes("task.snapshot"),
          sidebar: (procedures) =>
            procedures.some(
              (procedure) => procedure !== "task.snapshot" && isTaskDetailPath(procedure),
            ),
        },
        ws: true,
      });
      const release = {
        snapshot: hold.stages.snapshot.release,
        sidebar: hold.stages.sidebar.release,
        ws: hold.ws.release,
      };
      try {
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(page.getByText(fixture.prose).first()).toBeVisible();
        for (const other of Object.keys(release) as (keyof typeof release)[])
          if (other !== gate) release[other]();
        // Everything but the gate has finished client-side once the status
        // line's own witnesses say only the gate's work is left.
        const status = syncStatus(page);
        if (gate === "snapshot") {
          await expect(status).toHaveAttribute("data-pending-paths", "task.snapshot");
          await expect(status).toHaveAttribute("data-conversation-pending", "false");
        } else if (gate === "sidebar") {
          await expect(status).toHaveAttribute("data-conversation-pending", "false");
          await expect
            .poll(async () => {
              const paths = (await status.getAttribute("data-pending-paths")) ?? "";
              const pending = paths.split(",").filter(Boolean);
              return (
                pending.length > 0 &&
                !pending.includes("task.snapshot") &&
                pending.every((path) => hold.stages.sidebar.held.has(path))
              );
            })
            .toBe(true);
        } else {
          await expect(status).toHaveAttribute("data-pending-paths", "");
          await expect(status).toHaveAttribute("data-conversation-pending", "true");
        }
        await expect(status).toBeVisible();
        expect((await syncTrace(page)).removals).toBe(0);
        release[gate]();
        await expect(status).toHaveCount(0);
        const trace = await syncTrace(page);
        expect(trace.atFirstProse).toBe(true);
        expect(trace.removals).toBe(1);
        for (const capture of calls) {
          if (capture.path === "task.childrenSlice") continue;
          if (background.has(capture.path))
            await expect.poll(() => capture.calls.length, { message: capture.path }).toBe(1);
          else expect(capture.calls, capture.path).toHaveLength(0);
        }
        expect(lists.calls).toHaveLength(0);
        expect(hold.uiSockets()).toBe(1);
      } finally {
        await hold.dispose();
        for (const capture of calls) capture.dispose();
        lists.dispose();
      }
    });
  }

  test("warm reopen keeps one Syncing line from the replay through the refetch of an artifact written before the sockets registered", async ({
    page,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const fixture = await seedCacheFixture(page, request, baseURL);
    await gotoResolved(page, `${baseURL}/api/go/task/${fixture.task.id}`);
    await expect(page.getByText(fixture.prose).first()).toBeVisible();
    await waitForDurableTask(page, fixture.task.id);
    await traceSyncStatus(page, fixture.prose);
    // Only the refetch the replay's task version starts is held, not the boot read.
    let armed = false;
    const connect = { ui: Promise.withResolvers<null>(), user: Promise.withResolvers<null>() };
    const hold = await holdCacheNetworkStaged(page, {
      stages: { artifacts: (procedures) => armed && procedures.includes("task.artifactSlice") },
      ws: true,
      connectAfter: { ui: connect.ui.promise, user: connect.user.promise },
    });
    try {
      // Off the task first: the reopen starts new sockets, which the route holds back.
      await page.goto("about:blank");
      await gotoResolved(page, `${baseURL}/api/go/task/${fixture.task.id}`);
      await expect(page.getByText(fixture.prose).first()).toBeVisible();
      const status = syncStatus(page);
      await expect(status).toHaveAttribute("data-pending-paths", "");
      await expect(status).toHaveAttribute("data-conversation-pending", "true");
      armed = true;
      // After the page's own reads and before either socket is registered:
      // only the replay marker's version tells the page about this write.
      await fixture.client.e2e.injectCommitArtifact.mutate({
        projectId: fixture.project.id,
        taskId: fixture.task.id,
        sha: "abcdef1234567",
        branch: "unc/cache-first/coordinator",
        message: "feat: replayed artifact",
        changedFiles: [],
      });
      connect.ui.resolve(null);
      await hold.ws.started;
      // The event and the replay marker arrive in one burst.
      hold.ws.release();
      await hold.stages.artifacts.started;
      await expect(status).toHaveAttribute("data-pending-paths", /\btask\.artifactSlice\b/);
      await expect(status).toHaveAttribute("data-conversation-pending", "false");
      expect((await syncTrace(page)).removals).toBe(0);
      hold.stages.artifacts.release();
      await expect(status).toHaveCount(0);
      const trace = await syncTrace(page);
      expect(trace.atFirstProse).toBe(true);
      expect(trace.removals).toBe(1);
    } finally {
      connect.ui.resolve(null);
      connect.user.resolve(null);
      await hold.dispose();
    }
  });

  test("in-document cached revisit shows Syncing until the revisit's replay completes", async ({
    page,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const fixture = await seedCacheFixture(page, request, baseURL);
    const other = await fixture.client.task.create.mutate({
      projectId: fixture.project.id,
      slug: `other-${crypto.randomUUID().slice(0, 8)}`,
      title: `Other ${fixture.title}`,
      content: "Second task",
      deliverable: "answer",
      requirePlanApproval: false,
    });
    await traceSyncStatus(page, fixture.prose);
    const hold = await holdCacheNetworkStaged(page, { stages: {}, ws: true });
    hold.ws.release();
    const snapshots = captureTrpcProcedureCalls(page, "task.snapshot", "taskId");
    try {
      await gotoResolved(page, `${baseURL}/api/go/task/${fixture.task.id}`);
      await expect(page.getByText(fixture.prose).first()).toBeVisible();
      await expect(syncStatus(page)).toHaveCount(0);
      await page.getByTestId(`sidebar-task-link-${other.id}`).click();
      await expect(page.getByTestId(`sidebar-task-link-${other.id}`)).toHaveClass(/task-sel/);
      await expect(syncStatus(page)).toHaveCount(0);
      const socketsBefore = hold.uiSockets();
      const snapshotsBefore = snapshots.calls.length;
      hold.ws.hold();
      await armSyncTrace(page, fixture.prose);
      await page.getByTestId(`sidebar-task-link-${fixture.task.id}`).click();
      await expect(page.getByText(fixture.prose).first()).toBeVisible();
      const status = syncStatus(page);
      // Everything else of the revisit has settled; only its replay is held.
      await expect(status).toHaveAttribute("data-pending-paths", "");
      await expect(status).toHaveAttribute("data-conversation-pending", "true");
      const held = await syncTrace(page);
      expect(held.atFirstProse).toBe(true);
      expect(held.removals).toBe(0);
      hold.ws.release();
      await expect(status).toHaveCount(0);
      // The snapshot boots once per document; the revisit sends none.
      expect(
        snapshots.calls
          .slice(snapshotsBefore)
          .filter((call) => decodeURIComponent(call.url).includes(fixture.task.id)),
      ).toHaveLength(0);
      expect(hold.uiSockets() - socketsBefore).toBe(1);
    } finally {
      await hold.dispose();
      snapshots.dispose();
    }
  });

  test("cold visit keeps Syncing under the transcript skeleton while taskMetaSlice is held", async ({
    page,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const fixture = await seedCacheFixture(page, request, baseURL);
    const hold = await holdCacheNetworkStaged(page, {
      stages: { meta: (procedures) => procedures.includes("task.taskMetaSlice") },
      ws: false,
    });
    try {
      await gotoResolved(page, `${baseURL}/api/go/task/${fixture.task.id}`);
      await hold.stages.meta.started;
      await expect(page.getByTestId("task-transcript-loading")).toBeVisible();
      await expect(syncStatus(page)).toBeVisible();
      hold.stages.meta.release();
      await expect(page.getByText(fixture.prose).first()).toBeVisible();
      await expect(syncStatus(page)).toHaveCount(0);
    } finally {
      await hold.dispose();
    }
  });

  test("cold load fetches each requested slice once and reload inherits a covered baseline without a socket reconnect", async ({
    page,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const fixture = await seedCacheFixture(page, request, baseURL);
    await traceSyncStatus(page, fixture.prose);
    const calls = detailCalls(page);
    let userConnections = 0;
    await page.routeWebSocket(/\/ws\/user(?:\?|$)/, (socket) => {
      userConnections += 1;
      socket.connectToServer();
    });
    await gotoResolved(page, `${baseURL}/api/go/task/${fixture.task.id}`);
    await expect(editor(page)).toBeVisible();
    await waitForDurableTask(page, fixture.task.id);
    // Syncing shows on a cold visit too, and goes once it has synced.
    await expect(syncStatus(page)).toHaveCount(0);
    expect((await syncTrace(page)).mounts).toBeGreaterThanOrEqual(1);
    for (const capture of calls)
      expect(capture.calls, capture.path).toHaveLength(
        capture.path === "task.childrenSlice" ? 0 : 1,
      );
    expect(userConnections).toBe(1);
    const rows = await readClientCacheStore<{ key: string; value: string }>(page, "checkpoint");
    const row = rows.find((item) => item.key === "entity-store");
    if (!row) throw new Error("checkpoint missing");
    const checkpoint = clientCheckpointSchema.parse(superjson.parse(row.value));
    expect(
      checkpoint.envelopes.some(
        (envelope) =>
          envelope.kind === "list" &&
          envelope.input.projectId === fixture.project.id &&
          (envelope.coveredCursor ?? 0) > 0,
      ),
    ).toBe(true);
    const hold = await holdCacheNetwork(page);
    try {
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.getByTestId(`sidebar-task-link-${fixture.task.id}`)).toContainText(
        fixture.title,
      );
      await expect(page.getByText(fixture.prose).first()).toBeVisible();
    } finally {
      await hold.dispose();
      for (const capture of calls) capture.dispose();
    }
  });

  test("a cached snapshot that lost its task opens from a server refetch, not a redirect home", async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const fixture = await seedCacheFixture(page, request, baseURL);
    const taskId = fixture.task.id;
    await gotoResolved(page, `${baseURL}/api/go/task/${taskId}`);
    await waitForDurableTask(page, taskId);
    // No usable resident entity or snapshot slice: the entity leaves the
    // checkpoint and every list slot, and the snapshot slice row is unreadable.
    const reopened = await corruptPersistedSnapshot(
      page,
      context,
      baseURL,
      taskId,
      (checkpoint) => {
        const stripped = stripSnapshotSlot(taskId)(checkpoint);
        return {
          ...stripped,
          entities: stripped.entities.filter((entity) => entity.id !== taskId),
          envelopes: stripped.envelopes.map((envelope) => ({
            ...envelope,
            slots: Object.fromEntries(
              Object.entries(envelope.slots).map(([slot, ids]) => [
                slot,
                ids.filter((id) => id !== taskId),
              ]),
            ),
          })),
        };
      },
    );
    // Reads that could install the task (its snapshot or entity) wait until the
    // skeleton has been seen; the route lookup and everything else go through.
    let snapshotRequested = false;
    let releaseTaskReads!: () => void;
    const taskReadsHeld = new Promise<void>((resolve) => {
      releaseTaskReads = resolve;
    });
    await reopened.route("**/api/trpc/**", async (route) => {
      const url = new URL(route.request().url());
      const procedures = decodeURIComponent(url.pathname).replace("/api/trpc/", "").split(",");
      const namesTask = decodeURIComponent(url.search).includes(taskId);
      if (
        namesTask &&
        procedures.some((procedure) => procedure === "task.snapshot" || procedure === "task.entity")
      ) {
        if (procedures.includes("task.snapshot")) snapshotRequested = true;
        await taskReadsHeld;
      }
      await route.continue().catch(() => undefined);
    });
    const taskPath = `/${fixture.seed.organizationHandle}/${fixture.project.slug}/${fixture.task.number}`;
    try {
      await reopened.goto(`${baseURL}${taskPath}`, { waitUntil: "domcontentloaded" });
      await expect.poll(() => snapshotRequested, { timeout: 30_000 }).toBe(true);
      await expect(reopened.getByTestId("task-chat-loading")).toBeVisible();
      expect(new URL(reopened.url()).pathname).toBe(taskPath);
      releaseTaskReads();
      await expect(reopened.getByText(fixture.prose).first()).toBeVisible();
      await expect(reopened.getByTestId("task-chat-loading")).toHaveCount(0);
      expect(new URL(reopened.url()).pathname).toBe(taskPath);
    } finally {
      releaseTaskReads();
      await reopened.unrouteAll({ behavior: "ignoreErrors" });
      await reopened.close();
    }
  });

  test("a checkpoint snapshot whose slot was stripped heals from its resident task", async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const fixture = await seedCacheFixture(page, request, baseURL);
    const taskId = fixture.task.id;
    await gotoResolved(page, `${baseURL}/api/go/task/${taskId}`);
    await waitForDurableTask(page, taskId);
    const reopened = await corruptPersistedSnapshot(
      page,
      context,
      baseURL,
      taskId,
      stripSnapshotSlot(taskId),
    );
    const hold = await holdCacheNetwork(reopened);
    const taskPath = `/${fixture.seed.organizationHandle}/${fixture.project.slug}/${fixture.task.number}`;
    try {
      await reopened.goto(`${baseURL}${taskPath}`, { waitUntil: "domcontentloaded" });
      await expect(reopened.getByText(fixture.prose).first()).toBeVisible();
      await expect(reopened.getByTestId("task-chat-loading")).toHaveCount(0);
      expect(new URL(reopened.url()).pathname).toBe(taskPath);
    } finally {
      await hold.dispose();
      await reopened.close();
    }
  });

  test("a project renamed while the tab is closed refreshes result and document refs to the new slug", async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const fixture = await seedCacheFixture(page, request, baseURL, true);
    await gotoResolved(page, `${baseURL}/api/go/task/${fixture.task.id}`);
    await waitForDurableTask(page, fixture.task.id);
    const scope = { projectId: fixture.project.id, id: fixture.task.id };
    const before = await fixture.client.task.entity.query(scope);
    await page.close();
    const slug = `${fixture.project.slug}-renamed`;
    await fixture.client.project.update.mutate({ id: fixture.project.id, slug });
    expect((await fixture.client.task.entity.query(scope))?.version).toBe(before?.version);
    const reopened = await context.newPage();
    const result = captureTrpcProcedureCalls(reopened, "task.resultSlice", "taskId");
    const documents = captureTrpcProcedureCalls(reopened, "task.documentsSlice", "taskId");
    try {
      await reopened.goto(
        `${baseURL}/${fixture.seed.organizationHandle}/${slug}/${fixture.task.number}`,
      );
      await expect(reopened.getByTestId(`sidebar-task-link-${fixture.task.id}`)).toBeVisible();
      await expect.poll(() => result.calls.length).toBe(1);
      await expect.poll(() => documents.calls.length).toBe(1);
      for (const path of ["task.resultSlice", "task.documentsSlice"]) {
        await expect
          .poll(
            async () => {
              const rows = await readClientCacheStore<{
                taskId: string;
                path: string;
                value: string;
              }>(reopened, "taskSlices");
              const row = rows.find(
                (item) => item.taskId === fixture.task.id && item.path === path,
              );
              if (!row) return false;
              const value = JSON.stringify(taskCacheValueSchema.parse(superjson.parse(row.value)));
              return (
                value.includes(
                  `unc://${slug}/${path === "task.resultSlice" ? "result" : "document"}/`,
                ) && !value.includes(`unc://${fixture.project.slug}/`)
              );
            },
            { message: path, timeout: 15_000 },
          )
          .toBe(true);
      }
    } finally {
      result.dispose();
      documents.dispose();
      await reopened.close();
    }
  });
});
