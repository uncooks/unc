import { expect, test, type Page } from "@playwright/test";
import {
  COMMAND_UI_TIMEOUT,
  commandRows,
  exerciseQueuedCommand,
  failCommandLookups,
  gateCommandFrames,
  gateCommandProcedure,
} from "./helpers/command-outbox";
import { agentMenuAction } from "./helpers/behavioral-errors";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { readTaskEventRows } from "./helpers/client-db";
import { parseUiEventBatchMessage, parseUiEventWireJson } from "../src/lib/ui-event-wire";
import type { JsonValue } from "../src/lib/json-value";
import { installUserSocketController } from "./helpers/ws-reconnect";
import { seedCommandFixture } from "./helpers/command-fixture";

const commandLabel = (kind: "stopAgent" | "respawnAgent") =>
  kind === "stopAgent" ? "Stopping…" : "Starting…";

/**
 * The chat status line and the sidebar row, each with a finder for the command
 * label it shows. The status line prints it without the trailing ellipsis; the
 * sidebar chip prints no command text, and its dot carries the label, which
 * leads the chip's accessible name.
 */
const agentSurfaces = (page: Page, agentId: number | string, label: string) => {
  const statusLine = page.getByTestId("agent-status-line");
  const statusText = label.replace(/…$/, "");
  const row = page.getByTestId(`sidebar-agent-row-${String(agentId)}`);
  return [
    { label: statusText, find: () => statusLine.getByText(statusText, { exact: true }) },
    // The Stop dialog is modal: the row is outside the accessibility tree while it shows.
    {
      label,
      find: () => row.getByRole("button", { name: new RegExp(`^${label}`), includeHidden: true }),
      // The chip prints no command text beside the dot.
      printed: () => row.locator('[role="status"]'),
    },
  ];
};

test.describe("Agent command recovery", () => {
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

  for (const kind of ["startTask", "stopAgent", "respawnAgent"] as const) {
    const title =
      kind === "respawnAgent"
        ? `${kind} paints within a frame of persistence and settles only its exact attempt`
        : `${kind} paints in the click frame and settles only its exact attempt`;
    test(title, async ({ page }) => {
      const frames = await gateCommandFrames(page);
      const { task, agentId } = await fixture.createTask({
        created: kind === "startTask",
        stopped: kind === "respawnAgent",
      });
      await fixture.openTask(page, task.id);
      if (kind === "startTask")
        await expect(page.getByTestId("task-setup-primary")).toBeEnabled({ timeout: 20_000 });
      else
        await expect(page.getByRole("button", { name: "Agent actions" }).first()).toBeEnabled({
          timeout: 20_000,
        });
      const before = fixture.runtime.commands().length;
      const confirm = async () => {
        if (kind === "stopAgent") {
          await fixture.runtime.waitForCommand((command) => command.type === "StopAgent", {
            after: before,
          });
          await fixture.runtime.sendSignal({
            type: "AgentExited",
            agentId: String(agentId),
            exitCode: 0,
            signal: null,
            exitReason: "stopped",
          });
        } else {
          const spawn = await fixture.runtime.waitForCommand(
            (command) => command.type === "SpawnAgent",
            { after: before },
          );
          await fixture.runtime.emitAgentSpawned(spawn, { pid: 5252 });
          await fixture.runtime.sendSignal({
            type: "AgentStateChanged",
            agentId: spawn.agentId,
            state: { newState: "idle" },
          });
        }
      };
      if (kind === "startTask") {
        await exerciseQueuedCommand({
          page,
          taskId: task.id,
          frames,
          procedure: "task.startTask",
          pendingSelector: '[data-testid="task-setup-primary"][disabled]',
          // The disabled state commits from the click handler, before persistence.
          pendingTiming: "click",
          submit: () => page.getByTestId("task-setup-primary").click(),
          confirm,
        });
        return;
      }

      const surfaces = agentSurfaces(page, agentId, commandLabel(kind));
      const [statusLine] = surfaces;
      if (!statusLine) throw new Error("status line surface missing");
      // The status-line command label is the lasting pending state: it survives reload and replay.
      const statusLabel = statusLine.find;
      // The command label replaces the state label, once per surface.
      const labels = {
        pending: async () => {
          for (const surface of surfaces) {
            await expect(surface.find()).toHaveCount(1, { timeout: COMMAND_UI_TIMEOUT });
            if (surface.printed) await expect(surface.printed()).toHaveCount(0);
          }
        },
        idle: async () => {
          for (const { find } of surfaces) {
            await expect(find()).toHaveCount(0, { timeout: COMMAND_UI_TIMEOUT });
          }
        },
      };

      if (kind === "stopAgent") {
        // The Stop dialog stays open until the command settles; its action disables on the click.
        const dialog = page.locator('[role="alertdialog"][data-open]');
        const stopAction = dialog.getByRole("button", { name: "Stop agent", exact: true });
        const disabledStop =
          '[role="alertdialog"][data-open] [data-slot="alert-dialog-action"]:is(:disabled, [data-disabled])';
        await exerciseQueuedCommand({
          page,
          taskId: task.id,
          frames,
          procedure: "task.stopAgent",
          pendingSelector: disabledStop,
          pendingTiming: "click",
          destination: statusLabel,
          labels,
          prepare: async () => {
            // A refused stop leaves the dialog open with its action enabled again.
            if (!(await dialog.isVisible())) {
              await page.getByRole("button", { name: "Agent actions" }).first().click();
              await page.getByRole("menuitem", { name: "Stop agent", exact: true }).click();
              await expect(dialog).toBeVisible();
            }
            await expect(stopAction).toBeEnabled();
            await expect(page.locator(disabledStop)).toHaveCount(0);
          },
          submit: () => stopAction.click(),
          confirm,
        });
        return;
      }

      const trigger = page.getByTestId("agent-status-line").getByRole("button", {
        name: "Agent actions",
        exact: true,
      });
      const dismissedTrigger =
        '[data-testid="agent-status-line"] button[aria-label="Agent actions"][aria-expanded="false"]';
      const startItem = page.getByRole("menuitem", { name: "Start agent", exact: true });
      await exerciseQueuedCommand({
        page,
        taskId: task.id,
        frames,
        procedure: "task.respawnAgent",
        // The status-line command label paints within a frame of the queued row's commit.
        pendingSelector: '[data-testid="agent-status-line"] [role="status"]',
        pendingText: statusLine.label,
        pendingTiming: "persistence",
        // Start agent dismisses the menu it was chosen from in the click frame.
        clickTransitionSelector: dismissedTrigger,
        destination: statusLabel,
        labels,
        prepare: async () => {
          await trigger.click();
          await expect(trigger).toHaveAttribute("aria-expanded", "true");
          await expect(page.locator(dismissedTrigger)).toHaveCount(0);
          await expect(statusLabel()).toHaveCount(0);
          await expect(startItem).toBeEnabled();
        },
        submit: () => startItem.click(),
        confirm,
      });
    });
  }
});

test.describe("ERR-11 Stopping an agent ends an unconfirmed start", () => {
  test.describe.configure({ timeout: 120_000 });

  // Covers ERR-11.
  test("ERR-11 Stopping an agent ends an unconfirmed start", async ({
    page,
    browser,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const fixture = await seedCommandFixture(browser, request, baseURL);
    const startGate = await gateCommandProcedure(page, "task.startTask");
    const lookups = await failCommandLookups(page);
    try {
      const { task } = await fixture.createTask({ created: true });
      await fixture.openTask(page, task.id);
      const startButton = page.getByTestId("task-setup-primary");
      await expect(startButton).toBeEnabled({ timeout: 20_000 });
      const startRows = async () =>
        (await commandRows(page)).filter((row) => row.kind === "startTask");
      let agentId = "";

      await test.step("ERR-11-Start-Unconfirmed", async () => {
        // The server starts the task; the browser never sees the answer.
        startGate.release("commit-abort");
        const before = fixture.runtime.commands().length;
        await startButton.click();
        const spawn = await fixture.runtime.waitForCommand(
          (command) => command.type === "SpawnAgent",
          { after: before },
        );
        agentId = spawn.agentId;
        await fixture.runtime.emitAgentSpawned(spawn, { pid: 6161 });
        await fixture.runtime.sendSignal({
          type: "AgentStateChanged",
          agentId,
          state: { newState: "idle" },
        });
        await expect(
          page.getByTestId(`sidebar-agent-row-${agentId}`).getByRole("button", { name: /^Ready/ }),
        ).toBeVisible({ timeout: COMMAND_UI_TIMEOUT });
        // Start stays pending: its outcome is unknown and each lookup fails.
        await expect
          .poll(async () =>
            (await startRows()).map((row) => ({
              state: row.state,
              hadUnknownAttempt: row.hadUnknownAttempt,
            })),
          )
          .toEqual([{ state: "unknown", hadUnknownAttempt: true }]);
        await expect.poll(() => lookups.failed()).toBeGreaterThan(1);
        expect(await startRows()).toHaveLength(1);
        // The pending Start prints no row and offers no retry ×.
        await expect(page.getByRole("status").filter({ hasText: /^Starting…/ })).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Stop retrying Starting…" })).toHaveCount(0);
      });

      await test.step("ERR-11-Stop-Ends-Retry", async () => {
        const before = fixture.runtime.commands().length;
        await agentMenuAction(page, Number(agentId), "Stop agent");
        await page
          .locator('[role="alertdialog"][data-open]')
          .getByRole("button", { name: "Stop agent", exact: true })
          .click();
        const stop = await fixture.runtime.waitForCommand(
          (command) => command.type === "StopAgent",
          { after: before },
        );
        expect(stop.agentId).toBe(agentId);
        await fixture.runtime.sendSignal({
          type: "AgentExited",
          agentId,
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
        });
        await expect(
          page
            .getByTestId(`sidebar-agent-row-${agentId}`)
            .getByRole("button", { name: /^Not running/ }),
        ).toBeVisible({ timeout: COMMAND_UI_TIMEOUT });
        await expect.poll(startRows).toEqual([]);
      });
    } finally {
      await startGate.dispose();
      await lookups.dispose();
      await fixture.runtime.close();
    }
  });
});

test.describe("Manager status recovery", () => {
  test.describe.configure({ timeout: 180_000 });

  test("shows status and Start from the agent row without state events", async ({
    page,
    browser,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const fixture = await seedCommandFixture(browser, request, baseURL);
    try {
      await fixture.client.tokens.create.mutate({
        projectId: fixture.projectId,
        label: "External client",
      });
      const lookup = await fixture.client.task.createManager.mutate({
        brief: "Coordinate the project",
        commandId: crypto.randomUUID(),
        projectId: fixture.projectId,
      });
      if (!lookup.taskId) throw new Error("manager task missing");
      const taskId = lookup.taskId;
      const managerProject = await fixture.client.project.get.query({ id: fixture.projectId });
      if (!managerProject.managerRoleId) throw new Error("manager role missing");
      await loginViaApi(page, fixture.user);
      await gotoResolved(page, `${baseURL}/api/go/task/${taskId}`);
      const status = page.getByTestId("agent-status-line");
      await expect(status).toHaveCount(0);
      await fixture.client.e2e.setTaskStatePreset.mutate({
        projectId: fixture.projectId,
        taskId,
        preset: "executing",
      });
      await fixture.client.e2e.injectAgent.mutate({
        projectId: fixture.projectId,
        taskId,
        roleId: managerProject.managerRoleId,
        wireName: "coordinator",
        state: "errored",
        runtimeId: fixture.runtime.runtimeId,
      });
      await page.reload();
      await expect(status).toHaveCount(1);
      await expect(status.getByText("Error", { exact: true })).toBeVisible();
      await status.getByRole("button", { name: "Agent actions" }).click();
      await expect(page.getByRole("menuitem", { name: "Start agent", exact: true })).toBeEnabled();
      expect(
        (await readTaskEventRows(page)).filter(
          (row) => row.taskId === taskId && row.value.includes('"AgentStateChanged"'),
        ),
      ).toHaveLength(0);
    } finally {
      await fixture.runtime.close();
    }
  });

  test("restores saved manager events across zero-event reloads and keeps resets isolated", async ({
    page,
    browser,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("baseURL missing");
    const fixture = await seedCommandFixture(browser, request, baseURL);
    try {
      const projectId = fixture.projectId;
      await fixture.client.tokens.create.mutate({ projectId, label: "External client" });
      const lookup = await fixture.client.task.createManager.mutate({
        brief: "Coordinate the project",
        commandId: crypto.randomUUID(),
        projectId,
      });
      if (!lookup.taskId) throw new Error("manager task missing");
      const taskId = lookup.taskId;
      const managerProject = await fixture.client.project.get.query({ id: fixture.projectId });
      if (!managerProject.managerRoleId) throw new Error("manager role missing");
      await fixture.client.e2e.setTaskStatePreset.mutate({
        projectId,
        taskId,
        preset: "executing",
      });
      const incarnation = crypto.randomUUID();
      const { agentId } = await fixture.client.e2e.injectAgent.mutate({
        projectId,
        taskId,
        roleId: managerProject.managerRoleId,
        wireName: "coordinator",
        state: "working",
        pid: 4242,
        runtimeId: fixture.runtime.runtimeId,
        turnIncarnationId: incarnation,
        seedLifecycle: true,
      });
      fixture.runtime.rememberAgentIdentity(String(agentId), {
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        turnEpoch: 0,
      });
      const author = await fixture.client.user.getSelf.query();
      if (!author) throw new Error("missing manager input author");
      const prose = "Manager journal survives a zero-event replay";
      await fixture.client.e2e.injectSystemInput.mutate({
        projectId,
        taskId,
        kind: "assignment",
        senderUserId: author.id,
        senderWire: `user_${fixture.user.handle}`,
        text: prose,
      });
      await fixture.runtime.sendSignal({
        type: "AgentStateChanged",
        agentId: String(agentId),
        state: { newState: "errored", errorType: "auth_failure" },
      });
      await loginViaApi(page, fixture.user);
      await gotoResolved(page, `${baseURL}/api/go/task/${taskId}`);
      const status = page.getByTestId("agent-status-line");
      await expect(page.getByText(prose, { exact: true })).toHaveCount(1);
      await expect(status.getByText("Error", { exact: true })).toBeVisible();
      const authPanel = page.getByTestId("agent-auth-panel");
      await expect(authPanel).toHaveCount(1);
      await expect(authPanel).toContainText("sign-in required");
      await expect(authPanel).toContainText("What to do next");
      await expect(page.getByText(/Agent error:/)).toHaveCount(0);

      await expect
        .poll(async () =>
          (await readTaskEventRows(page)).some(
            (row) => row.taskId === taskId && row.value.includes('"AgentStateChanged"'),
          ),
        )
        .toBe(true);
      const saved = (await readTaskEventRows(page))
        .filter((row) => row.taskId === taskId)
        .sort((a, b) => a.eventId.localeCompare(b.eventId));
      const lastId = saved.at(-1)?.eventId;
      expect(lastId).toBeTruthy();
      const userSocket = await installUserSocketController(page);
      const resumeCursors: (string | null)[] = [];
      let replayedEvents = 0;
      await page.routeWebSocket(/\/ws\/ui(?:\?|$)/, (socket) => {
        resumeCursors.push(new URL(socket.url()).searchParams.get("after"));
        const server = socket.connectToServer();
        socket.onMessage((message) => {
          server.send(message);
        });
        server.onMessage((message) => {
          const text = String(message);
          const batch = parseUiEventBatchMessage(JSON.parse(text) as JsonValue);
          replayedEvents += batch?.length ?? (parseUiEventWireJson(text) ? 1 : 0);
          socket.send(message);
        });
      });
      await page.reload();
      await expect.poll(() => resumeCursors).toContain(lastId);
      // Cached history can render before the proxied server streams subscribe.
      // noticesChanged is the user stream's server-side subscription acknowledgement.
      await userSocket.waitForAutoReconnect();
      await expect(page.getByText(prose, { exact: true })).toHaveCount(1);
      await expect(status.getByText("Error", { exact: true })).toBeVisible();
      await expect(authPanel).toHaveCount(1);

      await status.getByRole("button", { name: "Agent actions" }).click();
      await expect(page.getByRole("menuitem", { name: "Start agent", exact: true })).toBeEnabled();
      await page.keyboard.press("Escape");
      expect(replayedEvents).toBe(0);

      await fixture.runtime.sendSignal({
        type: "AgentStateChanged",
        agentId: String(agentId),
        state: { newState: "working", activity: { type: "compacting" } },
      });
      await expect
        .poll(
          async () =>
            (await fixture.client.task.listAgents.query({ projectId, taskId })).find(
              (agent) => agent.id === agentId,
            )?.state,
        )
        .toBe("working");
      await expect(status).toContainText("Compacting conversation");
      await expect(status.getByText("Working", { exact: true })).toBeVisible();
      await expect(page.getByText(prose, { exact: true })).toHaveCount(1);

      const other = await fixture.client.projectRemotes.createForAccount.mutate({
        accountId: fixture.user.organizationId,
        slug: `other-manager-${crypto.randomUUID()}`,
      });
      if (!other) throw new Error("second project missing");
      await fixture.client.tokens.create.mutate({
        projectId: other.id,
        label: "Other external client",
      });
      const otherManager = await fixture.client.task.createManager.mutate({
        brief: "Coordinate the project",
        projectId: other.id,
        commandId: crypto.randomUUID(),
      });
      await gotoResolved(page, `${baseURL}/api/go/task/${otherManager.taskId}`);
      await expect(status).toHaveCount(0);
      await expect(page.getByText(prose, { exact: true })).toHaveCount(0);
      await gotoResolved(page, `${baseURL}/api/go/task/${taskId}`);
      await expect(status).toContainText("Compacting conversation");
      await expect(page.getByText(prose, { exact: true })).toHaveCount(1);

      const verboseText = "Manager verbose-only journal event";
      await fixture.client.e2e.injectSystemInput.mutate({
        projectId,
        taskId,
        agentId,
        kind: "resume_continue_nudge",
        text: verboseText,
      });
      await fixture.client.user.updateUiPrefs.mutate({ chatVerbose: true });
      await page.reload();
      await expect
        .poll(async () =>
          (await readTaskEventRows(page)).some(
            (row) => row.taskId === taskId && row.value.includes(verboseText),
          ),
        )
        .toBe(true);
      await fixture.client.user.updateUiPrefs.mutate({ chatVerbose: false });
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-chat-verbose", "false");
      await expect(page.getByText(prose, { exact: true })).toHaveCount(1);
      await expect
        .poll(async () =>
          (await readTaskEventRows(page)).some(
            (row) => row.taskId === taskId && row.value.includes(verboseText),
          ),
        )
        .toBe(false);
      await expect(status).toContainText("Compacting conversation");

      await fixture.client.task.resetConversation.mutate({ projectId, taskId });
      await expect(page.getByText(prose, { exact: true })).toHaveCount(0);
      await expect(status).toContainText("Not running");
      await page.reload();
      await expect(status).toHaveCount(0);
      await expect(page.getByText(prose, { exact: true })).toHaveCount(0);
      await expect
        .poll(async () =>
          (await readTaskEventRows(page)).some(
            (row) => row.taskId === taskId && row.value.includes(prose),
          ),
        )
        .toBe(false);
    } finally {
      await fixture.runtime.close();
    }
  });
});
