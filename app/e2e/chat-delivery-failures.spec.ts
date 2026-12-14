import { expect, test, type Locator, type Page } from "@playwright/test";
import { commandSuffix, fillCommandEditor, seedCommandFixture } from "./helpers/command-fixture";
import {
  commandRows,
  discardRefusedChatMessage,
  expectRefusedChatMessage,
  gateCommandProcedure,
} from "./helpers/command-outbox";

/** Admission, runtime loss, and recipient routing are distinct delivery states. */
test.describe("Chat delivery failures", () => {
  test.describe.configure({ timeout: 120_000 });
  let fixture: Awaited<ReturnType<typeof seedCommandFixture>>;
  let workerRoleId = "";
  let validatorRoleId = "";
  let pageErrors: string[] = [];
  test.beforeEach(({ page }) => {
    pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
  });
  test.afterEach(() => {
    expect(pageErrors).toEqual([]);
  });

  test.beforeAll(async ({ browser, request }, info) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    fixture = await seedCommandFixture(browser, request, info.project.use.baseURL ?? "");
    for (const validator of [false, true]) {
      const role = await fixture.client.role.create.mutate({
        projectId: fixture.projectId,
        name: validator ? "Reviewer" : "Worker",
        description: "Delivery fixture",
        systemPrompt: "Receive delivery fixture messages",
        isValidator: validator,
        agent: { type: "claude", model: "claude" },
      });
      if (!role) throw new Error("Delivery role missing");
      if (validator) validatorRoleId = role.id;
      else workerRoleId = role.id;
    }
  });
  test.afterAll(async () => {
    await fixture.runtime.close();
  });

  const scope = (taskId: string) => ({ projectId: fixture.projectId, taskId });
  const state = (agentId: number, newState: "idle" | "working") =>
    fixture.runtime.sendSignal({
      type: "AgentStateChanged",
      agentId: String(agentId),
      state: { newState },
    });
  async function inject(taskId: string, wireName: string, roleId: string) {
    const incarnation = crypto.randomUUID();
    const { agentId } = await fixture.client.e2e.injectAgent.mutate({
      ...scope(taskId),
      roleId,
      wireName,
      state: "working",
      seedLifecycle: true,
      runtimeId: fixture.runtime.runtimeId,
      pid: 5252,
      turnIncarnationId: incarnation,
    });
    fixture.runtime.rememberAgentIdentity(String(agentId), {
      executionGeneration: 0,
      spawnIncarnationId: incarnation,
      turnEpoch: 0,
    });
    return agentId;
  }
  const renderedText = (text: string) => text.replace(/\[(@[^\]]+)\]\(agent:\/\/[^)]+\)/g, "$1");
  async function compose(page: Page, text: string) {
    if (!text.includes("agent://")) return fillCommandEditor(page, text);
    const editor = page.locator('[contenteditable="true"]').last();
    await expect(editor).toBeVisible();
    await editor.click();
    await editor.press("ControlOrMeta+a");
    await editor.press("Backspace");
    let offset = 0;
    for (const match of text.matchAll(/\[@([^\]]+)\]\(agent:\/\/[^)]+\)/g)) {
      await editor.pressSequentially(text.slice(offset, match.index));
      await editor.pressSequentially(`@${match[1]}`);
      await page.getByTestId(`mention-agent-${match[1]}`).click();
      offset = match.index + match[0].length;
    }
    await editor.pressSequentially(text.slice(offset));
  }
  async function send(page: Page, text: string) {
    await compose(page, text);
    await page.getByTestId("task-chat-send").click();
    const row = page.locator("[data-chat-event-id]").filter({ hasText: renderedText(text) });
    await expect(row).toHaveCount(1);
    const eventId = await row.getAttribute("data-chat-event-id");
    if (!eventId) throw new Error("Chat event id missing");
    await expect.poll(() => commandRows(page)).toEqual([]);
    return { row, eventId };
  }
  const matchingInputs = (agentId: number, text: string) =>
    fixture.runtime
      .commands()
      .filter(
        ({ command }) =>
          command.type === "SendInput" &&
          command.agentId === String(agentId) &&
          command.text.includes(text),
      );
  async function receipt(agentId: number, text: string, after = 0) {
    const command = await fixture.runtime.waitForCommand(
      (command): command is Extract<typeof command, { type: "SendInput" }> =>
        command.type === "SendInput" &&
        command.agentId === String(agentId) &&
        command.text.includes(text),
      { after },
    );
    await fixture.runtime.emitInputSentFor(command);
    await fixture.runtime.sendSignal({
      type: "AgentStateChanged",
      agentId: String(agentId),
      state: { newState: "working" },
      startedDeliveryId: command.deliveryAttemptId,
    });
    return command;
  }
  async function failed(row: Locator, copy: string) {
    await expect(row.getByTestId("chat-delivery-failure-line")).toHaveText(copy);
    await expect(row.locator(".chat-bubble")).toHaveClass(/bg-destructive/);
    await expect(row.getByRole("button", { name: "Retry message", exact: true })).toBeVisible();
    await expect(row.getByRole("button", { name: "Discard message", exact: true })).toBeVisible();
    await expect(row.locator(".chat-bubble")).not.toContainText("Not delivered");
  }

  for (const goal of [false, true]) {
    test(`validator ${goal ? "on a goal" : "with no submitted Result"} refuses admission as a failed message`, async ({
      page,
    }) => {
      let taskId: string;
      if (goal) {
        taskId = (
          await fixture.client.e2e.seedGoalWithChildren.mutate({
            projectId: fixture.projectId,
            childStatuses: [],
            baseBranch: null,
          })
        ).goalTaskId;
        const goalWorkflow = await fixture.client.workflow.create.mutate({
          projectId: fixture.projectId,
          name: `Goal-${commandSuffix()}`,
          coordinatorRoleId: fixture.roleId,
          roleIds: [],
          isGoalWorkflow: true,
        });
        if (!goalWorkflow) throw new Error("Goal workflow missing");
        await fixture.client.task.setWorkflowId.mutate({
          ...scope(taskId),
          workflowId: goalWorkflow.id,
        });
        await inject(taskId, "coordinator", fixture.roleId);
      } else taskId = (await fixture.createTask()).task.id;
      await inject(taskId, "reviewer", validatorRoleId);
      await fixture.openTask(page, taskId);
      const text = `[@reviewer](agent://reviewer) admission-${commandSuffix()}`;
      const before = fixture.runtime.commands().length;
      await compose(page, text);
      await page.getByTestId("task-chat-send").click();
      const row = await expectRefusedChatMessage(
        page,
        renderedText(text),
        goal ? "A goal runs reviews per child task" : "there is no submitted Result to review",
      );
      await expect(page.locator('[contenteditable="true"]').last()).not.toContainText(
        renderedText(text),
      );
      await discardRefusedChatMessage(page, row);
      await expect.poll(() => commandRows(page)).toEqual([]);
      expect(
        fixture.runtime
          .commands()
          .slice(before)
          .filter(({ command }) => command.type === "SendInput"),
      ).toEqual([]);
    });
  }

  for (const cause of ["refused", "ttl"] as const) {
    test(`coordinator ${cause} shows Retry and Discard, then a receipt clears failure`, async ({
      page,
    }) => {
      const { task, agentId } = await fixture.createTask();
      await state(agentId, "working");
      await fixture.openTask(page, task.id);
      const text = `Coordinator recovery ${commandSuffix()}`;
      const { row, eventId } = await send(page, text);
      expect(
        await fixture.client.e2e.dropChatCoordinatorInput.mutate({
          ...scope(task.id),
          eventId,
          cause,
        }),
      ).toEqual({ removed: 1 });
      await failed(
        row,
        cause === "ttl"
          ? "Not delivered · expired in the queue"
          : "Not delivered · the coordinator refused the input",
      );
      const before = fixture.runtime.commands().length;
      const deliveriesBefore = matchingInputs(agentId, text).length;
      await row.getByTestId("chat-bubble-retry").click();
      await expect(row.getByTestId("chat-delivery-failure-line")).toHaveCount(0);
      await expect(row.locator(".chat-bubble")).toHaveClass(/unsent/);
      await state(agentId, "idle");
      await receipt(agentId, text, before);
      await expect(row.locator(".chat-bubble")).not.toHaveClass(/unsent|bg-destructive/);
      await expect(row.getByTestId("chat-bubble-retry")).toHaveCount(0);
      await expect.poll(() => commandRows(page)).toEqual([]);
      expect(matchingInputs(agentId, text)).toHaveLength(deliveriesBefore + 1);
      await page.reload();
      await expect(row).toBeVisible();
      await expect(row.getByTestId("chat-delivery-failure-line")).toHaveCount(0);
      await expect(row.locator(".chat-bubble")).not.toHaveClass(/unsent|bg-destructive/);

      await state(agentId, "working");
      const discarded = await send(page, `Discard coordinator ${commandSuffix()}`);
      await fixture.client.e2e.dropChatCoordinatorInput.mutate({
        ...scope(task.id),
        eventId: discarded.eventId,
        cause,
      });
      await discarded.row.getByTestId("chat-bubble-discard").click();
      await expect(discarded.row).toHaveCount(0);
      await page.reload();
      await expect(page.locator(`[data-chat-event-id="${discarded.eventId}"]`)).toHaveCount(0);
    });
  }

  test("Retry delivers stopped coordinator chat after the user starts the coordinator", async ({
    page,
  }) => {
    const { task, agentId } = await fixture.createTask();
    await state(agentId, "working");
    await fixture.openTask(page, task.id);
    const text = `Deliberate stop ${commandSuffix()}`;
    await fixture.runtime.sendSignal({
      type: "SessionStarted",
      agentId: String(agentId),
      sessionId: crypto.randomUUID(),
      resumable: true,
    });
    await fixture.client.task.stopAgent.mutate({
      ...scope(task.id),
      agentId,
      commandId: commandSuffix(),
    });
    await fixture.runtime.sendSignal({
      type: "AgentExited",
      agentId: String(agentId),
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
    });
    await fixture.openTask(page, task.id);
    const { row } = await send(page, text);
    await failed(row, "Not delivered · the coordinator was stopped");
    const before = fixture.runtime.commands().length;
    await page.getByRole("button", { name: "Agent actions", exact: true }).first().click();
    await page.getByRole("menuitem", { name: "Start agent", exact: true }).click();
    const spawn = await fixture.runtime.waitForCommand(
      (command): command is Extract<typeof command, { type: "SpawnAgent" }> =>
        command.type === "SpawnAgent" && command.agentId === String(agentId),
      { after: before },
    );
    await fixture.runtime.emitAgentSpawned(spawn, { pid: 6060 });
    await state(agentId, "idle");
    await expect.poll(() => commandRows(page)).toEqual([]);
    const retryBefore = fixture.runtime.commands().length;
    const deliveriesBefore = matchingInputs(agentId, text).length;
    await row.getByTestId("chat-bubble-retry").click();
    await receipt(agentId, text, retryBefore);
    await expect(row.getByTestId("chat-delivery-failure-line")).toHaveCount(0);
    await expect(row.locator(".chat-bubble")).not.toHaveClass(/unsent|bg-destructive/);
    expect(matchingInputs(agentId, text)).toHaveLength(deliveriesBefore + 1);
  });

  test("a retry with an unknown transport outcome offers Stop retrying", async ({ page }) => {
    const { task, agentId } = await fixture.createTask();
    await state(agentId, "working");
    await fixture.openTask(page, task.id);
    const { row, eventId } = await send(page, `Unknown retry ${commandSuffix()}`);
    await fixture.client.e2e.dropChatCoordinatorInput.mutate({
      ...scope(task.id),
      eventId,
      cause: "ttl",
    });
    const gate = await gateCommandProcedure(page, "task.retryChatDelivery");
    try {
      gate.release("abort");
      await row.getByTestId("chat-bubble-retry").click();
      await expect(row.getByTestId("command-outbox-discard")).toBeVisible();
      await expect(row.getByTestId("chat-delivery-failure-line")).toHaveCount(0);
      await expect(row.locator(".chat-bubble")).toHaveClass(/unsent/);
      await row.getByTestId("command-outbox-discard").click();
      await expect.poll(() => commandRows(page)).toEqual([]);
      await failed(row, "Not delivered · expired in the queue");
    } finally {
      await gate.dispose();
    }
  });

  test("Retry routes only to the failed worker and leaves the other assignment intact", async ({
    page,
  }) => {
    const { task, agentId: coordinator } = await fixture.createTask();
    await state(coordinator, "working");
    const first = await inject(task.id, "worker", workerRoleId);
    const second = await inject(task.id, "worker_2", workerRoleId);
    await fixture.openTask(page, task.id);
    const marker = `worker recovery ${commandSuffix()}`;
    const text = `[@worker](agent://worker) [@worker_2](agent://worker_2) ${marker}`;
    const { row, eventId } = await send(page, text);
    const assignments = async () =>
      (await fixture.client.task.todoSlice.query(scope(task.id))).todos.filter(
        (todo) => todo.kind === "assignment",
      );
    await expect.poll(async () => (await assignments()).length).toBe(2);
    await fixture.client.e2e.holdChatMentionRouting.mutate({ ...scope(task.id), held: true });
    try {
      await state(coordinator, "idle");
      await receipt(coordinator, marker);
      await state(second, "idle");
      await receipt(second, marker);
      expect(
        await fixture.client.e2e.dropChatRecipientInput.mutate({
          ...scope(task.id),
          eventId,
          agentId: first,
          cause: "needs_manual_start",
        }),
      ).toEqual({ removed: 1 });
      await failed(row, "Not delivered to @worker · the agent was stopped");
      const todosBefore = await assignments();
      const secondBefore = matchingInputs(second, marker).length;
      const firstBefore = matchingInputs(first, marker).length;
      const before = fixture.runtime.commands().length;
      await row.getByTestId("chat-bubble-retry").click();
      await expect.poll(() => commandRows(page)).toEqual([]);
      await fixture.client.e2e.holdChatMentionRouting.mutate({ ...scope(task.id), held: false });
      await state(first, "idle");
      await receipt(first, marker, before);
      await expect(row.getByTestId("chat-delivery-failure-line")).toHaveCount(0);
      await expect(row.locator(".chat-bubble")).not.toHaveClass(/unsent|bg-destructive/);
      expect(
        (await assignments()).map((todo) => [todo.seq, todo.targetAgentId, todo.content]),
      ).toEqual(todosBefore.map((todo) => [todo.seq, todo.targetAgentId, todo.content]));
      expect(matchingInputs(second, marker)).toHaveLength(secondBefore);
      expect(matchingInputs(first, marker)).toHaveLength(firstBefore + 1);
    } finally {
      await fixture.client.e2e.holdChatMentionRouting.mutate({ ...scope(task.id), held: false });
    }
  });

  test("each failed recipient gets its own line outside the bubble", async ({ page }) => {
    const { task, agentId: coordinator } = await fixture.createTask();
    await state(coordinator, "working");
    const first = await inject(task.id, "worker", workerRoleId);
    const second = await inject(task.id, "worker_2", workerRoleId);
    await fixture.openTask(page, task.id);
    const { row, eventId } = await send(
      page,
      `[@worker](agent://worker) [@worker_2](agent://worker_2) two failures ${commandSuffix()}`,
    );
    for (const agentId of [first, second]) {
      await expect
        .poll(
          async () =>
            (
              await fixture.client.e2e.dropChatRecipientInput.mutate({
                ...scope(task.id),
                eventId,
                agentId,
                cause: "refused",
              })
            ).removed,
        )
        .toBe(1);
    }
    const lines = row.getByTestId("chat-delivery-failure-line");
    await expect(lines).toHaveCount(2);
    expect(await lines.allTextContents()).toEqual([
      "Not delivered to @worker · the agent refused the input",
      "Not delivered to @worker_2 · the agent refused the input",
    ]);
    expect(
      await lines.evaluateAll((nodes) => nodes.every((node) => !node.closest(".chat-bubble"))),
    ).toBe(true);
    await row.getByTestId("chat-bubble-discard").click();
    await expect(row).toHaveCount(0);
  });

  test("cancelling the last row while its text is selected keeps the transcript rendering", async ({
    page,
  }) => {
    const { task, agentId: coordinator } = await fixture.createTask();
    await state(coordinator, "working");
    await fixture.openTask(page, task.id);
    // A second row keeps the list non-empty once the selected last row is gone.
    const { row: kept } = await send(page, `kept above ${commandSuffix()}`);
    const { row } = await send(page, `selected cancel ${commandSuffix()}`);
    await expect(row.locator(".chat-bubble")).toHaveClass(/unsent/);
    // `element.click()` keeps the selection a pointer click on the button could collapse.
    await row.evaluate((node) => {
      const prose = node.querySelector(".chat-bubble");
      const cancel = node.querySelector<HTMLElement>('[data-testid="chat-message-cancel"]');
      if (!prose || !cancel) throw new Error("Pending bubble controls missing");
      const range = document.createRange();
      range.selectNodeContents(prose);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      cancel.click();
    });
    await expect(row).toHaveCount(0);
    await expect(kept).toBeVisible();
  });

  test("Discard cancels held recipient retry before any new input", async ({ page }) => {
    const { task, agentId: coordinator } = await fixture.createTask();
    await state(coordinator, "working");
    const worker = await inject(task.id, "worker", workerRoleId);
    await fixture.openTask(page, task.id);
    const { row, eventId } = await send(
      page,
      `[@worker](agent://worker) held discard ${commandSuffix()}`,
    );
    await expect
      .poll(
        async () =>
          (await fixture.client.task.todoSlice.query(scope(task.id))).todos.filter(
            (todo) => todo.kind === "assignment",
          ).length,
      )
      .toBe(1);
    // The assignment lands before its recipient input is enqueued.
    await expect
      .poll(
        async () =>
          (
            await fixture.client.e2e.dropChatRecipientInput.mutate({
              ...scope(task.id),
              eventId,
              agentId: worker,
              cause: "refused",
            })
          ).removed,
      )
      .toBe(1);
    await failed(row, "Not delivered to @worker · the agent refused the input");
    await fixture.client.e2e.holdChatMentionRouting.mutate({ ...scope(task.id), held: true });
    try {
      await row.getByTestId("chat-bubble-retry").click();
      await expect.poll(() => commandRows(page)).toEqual([]);
      await row.getByTestId("chat-message-cancel").click();
      await expect(row).toHaveCount(0);
      const before = fixture.runtime.commands().length;
      await fixture.client.e2e.holdChatMentionRouting.mutate({ ...scope(task.id), held: false });
      await state(worker, "idle");
      await state(coordinator, "idle");
      await page.reload();
      await expect(page.getByRole("textbox", { name: "Message to coordinator..." })).toBeVisible();
      expect(
        fixture.runtime
          .commands()
          .slice(before)
          .filter(
            ({ command }) => command.type === "SendInput" && command.text.includes("held discard"),
          ),
      ).toEqual([]);
      await expect(page.locator(`[data-chat-event-id="${eventId}"]`)).toHaveCount(0);
    } finally {
      await fixture.client.e2e.holdChatMentionRouting.mutate({ ...scope(task.id), held: false });
    }
  });

  test("a dropped coordinator mention notice names the coordinator", async ({ page }) => {
    const { task, agentId: coordinator } = await fixture.createTask();
    await state(coordinator, "working");
    await inject(task.id, "worker", workerRoleId);
    await fixture.openTask(page, task.id);
    const { row, eventId } = await send(
      page,
      `[@worker](agent://worker) notice failure ${commandSuffix()}`,
    );
    await expect
      .poll(
        async () =>
          (
            await fixture.client.e2e.dropChatRecipientInput.mutate({
              ...scope(task.id),
              eventId,
              agentId: coordinator,
              cause: "ttl",
            })
          ).removed,
      )
      .toBe(1);
    await failed(row, "Not delivered to @coordinator · expired in the queue");
    await row.getByTestId("chat-bubble-discard").click();
    await expect(row).toHaveCount(0);
  });

  test("system and error meta rows keep their labels and classes beside failed chat", async ({
    page,
  }) => {
    const { task, agentId } = await fixture.createTask();
    await state(agentId, "working");
    await fixture.runtime.sendSignal({
      type: "AgentStateChanged",
      agentId: String(agentId),
      state: { newState: "errored", errorType: "process_crashed" },
    });
    await state(agentId, "working");
    await fixture.client.e2e.injectSystemInput.mutate({
      ...scope(task.id),
      kind: "assignment",
      text: "System meta fixture",
      agentId,
    });
    await fixture.openTask(page, task.id);
    const error = page.locator(".chat-meta-row.is-error").filter({ hasText: "Agent error" });
    const system = page.locator(".chat-meta-row").filter({ hasText: "System meta fixture" });
    await expect(error).toHaveCount(1);
    await expect(system).toHaveCount(1);
    const before = await Promise.all(
      [error, system].map(async (node) => ({
        text: await node.textContent(),
        classes: await node.getAttribute("class"),
      })),
    );
    const { row, eventId } = await send(page, `Meta row neighbor ${commandSuffix()}`);
    await fixture.client.e2e.dropChatCoordinatorInput.mutate({
      ...scope(task.id),
      eventId,
      cause: "ttl",
    });
    await failed(row, "Not delivered · expired in the queue");
    for (const [index, node] of [error, system].entries()) {
      expect(await node.textContent()).toBe(before[index]?.text);
      expect(await node.getAttribute("class")).toBe(before[index]?.classes);
      await expect(node.locator('[data-testid="chat-delivery-failure-line"]')).toHaveCount(0);
      await expect(node.locator('[data-testid="chat-bubble-retry"]')).toHaveCount(0);
    }
  });

  test("failure copy sits outside the user bubble with readable contrast in both themes", async ({
    page,
  }) => {
    const { task, agentId } = await fixture.createTask();
    await state(agentId, "working");
    await fixture.openTask(page, task.id);
    const { row, eventId } = await send(page, `Readable failure ${commandSuffix()}`);
    await fixture.client.e2e.dropChatCoordinatorInput.mutate({
      ...scope(task.id),
      eventId,
      cause: "ttl",
    });
    await failed(row, "Not delivered · expired in the queue");
    for (const dark of [false, true]) {
      await page.evaluate((enabled) => {
        document.documentElement.classList.toggle("dark", enabled);
      }, dark);
      const colors = await row.getByTestId("chat-delivery-failure-line").evaluate((line) => {
        const rgba = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
        const ancestors: Element[] = [];
        for (let node: Element | null = line; node; node = node.parentElement)
          ancestors.unshift(node);
        let background = [255, 255, 255];
        for (const node of ancestors) {
          const color = rgba(getComputedStyle(node).backgroundColor);
          const alpha = color[3] ?? 1;
          background = background.map(
            (channel, i) => (color[i] ?? 0) * alpha + channel * (1 - alpha),
          );
        }
        const foreground = rgba(getComputedStyle(line).color).slice(0, 3);
        const luminance = (color: number[]) =>
          color.reduce((sum, channel, index) => {
            const value = channel / 255;
            return (
              sum +
              (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4) *
                ([0.2126, 0.7152, 0.0722][index] ?? 0)
            );
          }, 0);
        const a = luminance(foreground),
          b = luminance(background);
        return {
          foreground,
          contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
          insideBubble: !!line.closest(".chat-bubble"),
        };
      });
      expect(colors.insideBubble).toBe(false);
      expect(colors.foreground).toEqual(dark ? [248, 113, 113] : [185, 28, 28]);
      expect(colors.contrast).toBeGreaterThanOrEqual(4.5);
      const proseColors = await page
        .locator(".chat-bubble p, .chat-bubble a")
        .evaluateAll((nodes) =>
          nodes
            .filter((node) => !node.closest("button"))
            .map((node) => getComputedStyle(node).color),
        );
      expect(proseColors).not.toContain(dark ? "rgb(248, 113, 113)" : "rgb(185, 28, 28)");
    }
  });
});
