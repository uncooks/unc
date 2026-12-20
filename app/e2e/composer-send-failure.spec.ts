import { expect, test } from "@playwright/test";
import {
  commandRows,
  exerciseQueuedCommand,
  gateCommandFrames,
  gateCommandProcedure,
} from "./helpers/command-outbox";
import { fillCommandEditor, seedCommandFixture } from "./helpers/command-fixture";
import { blockCommandStorageWrites } from "./helpers/client-storage-block";
import { createE2eMcpClient } from "./helpers/mcp";

/** Unknown transport failures retain the durable bubble. Only explicit refusal restores the draft. */
test.describe("Composer command recovery", () => {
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

  test("storage refusal keeps the draft and creates neither a local row nor an RPC", async ({
    page,
  }) => {
    const { task } = await fixture.createTask();
    await fixture.openTask(page, task.id);
    const gate = await gateCommandProcedure(page, "task.sendCoordinatorInput");
    const restore = await blockCommandStorageWrites(page);
    const message = "Keep this draft when IndexedDB refuses the write";
    try {
      await fillCommandEditor(page, message);
      await page.getByTestId("task-chat-send").click();
      await expect(page.locator("[data-sonner-toast]")).toContainText(
        "Command storage writes are blocked by the test",
      );
      await expect(page.locator('[contenteditable="true"]').last()).toContainText(message);
      await expect(page.getByTestId("local-command-row")).toHaveCount(0);
      await expect(page.locator(".chat-bubble").filter({ hasText: message })).toHaveCount(0);
      expect(await commandRows(page)).toEqual([]);
      expect(gate.calls).toHaveLength(0);
      await expect(page.getByTestId("task-chat-send")).toBeEnabled();
    } finally {
      await restore();
      await gate.dispose();
    }
  });

  test("mixed chat, plan and question commands stay ordered at the transcript tail", async ({
    page,
  }) => {
    const { task } = await fixture.createTask({ created: true, plan: true });
    await fixture.client.e2e.setTaskStatePreset.mutate({
      projectId: fixture.projectId,
      taskId: task.id,
      preset: "plan_authoring",
    });
    const incarnation = crypto.randomUUID();
    const { agentId } = await fixture.client.e2e.injectAgent.mutate({
      projectId: fixture.projectId,
      taskId: task.id,
      roleId: fixture.roleId,
      wireName: "coordinator",
      state: "idle",
      seedLifecycle: true,
      runtimeId: fixture.runtime.runtimeId,
      pid: 4343,
      turnIncarnationId: incarnation,
    });
    fixture.runtime.rememberAgentIdentity(String(agentId), {
      executionGeneration: 0,
      spawnIncarnationId: incarnation,
      turnEpoch: 0,
    });
    await fixture.client.e2e.injectPendingPlan.mutate({
      projectId: fixture.projectId,
      taskId: task.id,
    });
    await fixture.openTask(page, task.id);
    await page.getByRole("button", { name: "Collapse", exact: true }).click();
    const gate = await gateCommandProcedure(page, "task.sendCoordinatorInput");
    try {
      await fillCommandEditor(page, "First queued chat");
      await page.getByTestId("task-chat-send").click();
      await expect(page.locator('[data-command-kind="sendCoordinatorInput"]')).toBeVisible();
      await expect.poll(() => gate.calls.length).toBe(1);
      await page.getByTestId("plan-review-open-primary").click();
      await expect(page.getByTestId("plan-approve-full-primary")).toBeEnabled();
      await page.getByTestId("plan-approve-full-primary").click();
      await expect(page.locator('[data-command-kind="approvePlan"]')).toBeVisible();
      // The plan panel stays open, its decision disabled, until the queued approval is
      // accepted; it covers the transcript and composer, so collapse it for the question.
      await expect(page.getByTestId("plan-approve-full-primary")).toBeDisabled();
      await page.getByRole("button", { name: "Collapse", exact: true }).click();
      const mcp = await createE2eMcpClient(origin, {
        projectId: fixture.projectId,
        task: `task_${task.number}`,
        sub: "coordinator",
        role: "coordinator",
        executionGeneration: 0,
      });
      await mcp.callToolText("ask_user", {
        user: fixture.user.handle,
        questions: [{ content: "Third queued question" }],
      });
      await expect(page.getByRole("button", { name: "Answer", exact: true })).toBeVisible();
      await fillCommandEditor(page, "Third queued answer", '[aria-label="Your answer"]');
      await page.getByRole("button", { name: "Answer", exact: true }).click();
      const rows = page.getByTestId("local-command-row");
      await expect(rows).toHaveCount(3);
      expect(
        await rows.evaluateAll((nodes) =>
          nodes.map((node) => node.getAttribute("data-command-kind")),
        ),
      ).toEqual(["sendCoordinatorInput", "approvePlan", "answerUserQuestion"]);
      const commands = (await commandRows(page)).sort((a, b) => a.createdAt - b.createdAt);
      expect(commands.map((row) => row.kind)).toEqual([
        "sendCoordinatorInput",
        "approvePlan",
        "answerUserQuestion",
      ]);
      expect(commands.every((row) => row.queueKey === `task:${task.id}`)).toBe(true);
      expect(commands.map((row) => row.createdAt)).toEqual(
        commands.map((row) => row.createdAt).sort((a, b) => a - b),
      );
      await expect(rows.nth(0)).toContainText("First queued chat");
      await expect(rows.nth(1)).toContainText("Approved the plan");
      await expect(rows.nth(2)).toContainText("Third queued answer");
      expect(
        await rows.first().evaluate((local) => {
          const confirmed = [
            ...document.querySelectorAll("[data-chat-event-id], [data-command-id]"),
          ].filter((node) => !node.closest('[data-testid="local-command-row"]'));
          return confirmed.every(
            (node) =>
              (node.compareDocumentPosition(local) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
          );
        }),
      ).toBe(true);
    } finally {
      await gate.dispose();
    }
  });

  for (const manager of [false, true]) {
    test(`${manager ? "manager" : "coordinator"} chat refuses explicitly and retries unknown sends after reload and offline`, async ({
      page,
    }) => {
      const frames = await gateCommandFrames(page);
      let taskId: string | undefined;
      let documentRef: string | undefined;
      let documentId: string | undefined;
      let consumedRevisionId: string | undefined;
      const documentTitle = "CommandRetryHandbook";
      if (manager) {
        const admitted = await fixture.client.task.createManager.mutate({
          brief: "Coordinate the project",
          projectId: fixture.projectId,
          commandId: crypto.randomUUID(),
        });
        taskId = admitted.taskId;
        await fixture.client.e2e.setTaskStatePreset.mutate({
          projectId: fixture.projectId,
          taskId,
          preset: "executing",
        });
        const project = await fixture.client.project.get.query({ id: fixture.projectId });
        if (!project.managerRoleId) throw new Error("Manager role missing");
        const incarnation = crypto.randomUUID();
        const { agentId } = await fixture.client.e2e.injectAgent.mutate({
          projectId: fixture.projectId,
          taskId,
          roleId: project.managerRoleId,
          wireName: "coordinator",
          state: "idle",
          runtimeId: fixture.runtime.runtimeId,
          pid: 6262,
          turnIncarnationId: incarnation,
          seedLifecycle: true,
        });
        fixture.runtime.rememberAgentIdentity(String(agentId), {
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          turnEpoch: 0,
        });
        await fixture.openTask(page, taskId);
      } else {
        taskId = (await fixture.createTask()).task.id;
        const docs = await fixture.client.projectRemotes.createForAccount.mutate({
          accountId: fixture.user.organizationId,
          slug: `outbox-docs-${Date.now()}`,
        });
        if (!docs) throw new Error("Document project missing");
        await fixture.client.document.createKind.mutate({
          projectId: docs.id,
          name: "retry-guide",
          description: "Exact retry attachment",
        });
        const document = await fixture.client.document.create.mutate({
          projectId: docs.id,
          placement: "library",
          title: documentTitle,
          kind: "retry-guide",
          body: "# Consumed revision",
          rationale: "Retry fixture",
        });
        documentId = document.id;
        consumedRevisionId = document.revisionId;
        documentRef = `unc://${docs.slug}/document/${document.seq}`;
        await fixture.client.document.attach.mutate({
          projectId: docs.id,
          documentId,
          taskId,
          revisionId: consumedRevisionId,
          role: "reference",
          agentAccess: "edit",
        });
        await fixture.client.document.update.mutate({
          projectId: docs.id,
          documentId,
          version: 1,
          title: documentTitle,
          kind: "retry-guide",
          body: "# New revision",
          rationale: "Retain frozen attachment",
        });
        await fixture.openTask(page, taskId);
      }
      const message = `Exact ${manager ? "manager" : "coordinator"} message survives the network`;
      await expect(page.locator('[contenteditable="true"]').last()).toBeVisible({
        timeout: 20_000,
      });
      await exerciseQueuedCommand({
        page,
        taskId,
        frames,
        procedure: "task.sendCoordinatorInput",
        pendingSelector: ".chat-bubble.unsent",
        destination: () => page.locator(".chat-bubble.unsent").filter({ hasText: message }),
        prepare: async () => {
          await fillCommandEditor(page, message);
          if (documentRef) {
            const editor = page.locator('[contenteditable="true"]').last();
            await editor.press("End");
            await editor.pressSequentially(` #${documentTitle}`, { delay: 5 });
            await page.getByTestId(`mention-document-${documentRef}`).click();
            await expect(editor.locator(`a[href="${documentRef}"]`)).toHaveCount(1);
          }
        },
        submit: async () => {
          await page.getByTestId("task-chat-send").click();
          await expect(page.locator('[contenteditable="true"]').last()).not.toContainText(message);
        },
        confirm: async () => {
          const input = await fixture.runtime.waitForCommand(
            (command): command is Extract<typeof command, { type: "SendInput" }> =>
              command.type === "SendInput" && command.text.includes(message),
          );
          await fixture.runtime.emitInputSentFor(input);
        },
        refusedChatText: message,
        afterRefusal: async () => {
          await expect(page.locator('[contenteditable="true"]').last()).not.toContainText(message);
          expect(
            (await page.evaluate(
              (key) => localStorage.getItem(key),
              `unc.taskChatDraft.${taskId}`,
            )) ?? "",
          ).not.toContain(message);
        },
      });
      await expect(page.locator(".chat-bubble").filter({ hasText: message }).first()).toBeVisible();
      if (documentRef && taskId) {
        const documents = await fixture.client.task.documentsSlice.query({
          projectId: fixture.projectId,
          taskId,
        });
        expect(documents.attachments).toEqual([
          expect.objectContaining({ documentId, documentRef, consumedRevisionId }),
        ]);
      }
      await expect(page.locator('[contenteditable="true"]').last()).not.toContainText(message);
    });
  }
});
