import { expect, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./seed-auth-user";
import { loginViaApi } from "./login";
import { createTrpcClient } from "./trpc-client";
import { connectFakeRuntime, type FakeRuntimeResults } from "./fake-runtime";
import { gotoResolved } from "./nav";
import { suppressToastPointerEvents } from "./toasts";

export function commandSuffix() {
  return `${Date.now()}${crypto.randomUUID().slice(0, 6)}`;
}

export async function seedCommandFixture(
  browser: Browser,
  request: APIRequestContext,
  origin: string,
  results?: FakeRuntimeResults,
) {
  const unique = commandSuffix();
  const user = await seedAuthUserAndOrg(request, {
    email: `pw-outbox-${unique}@example.com`,
    password: "password12345",
    handle: `outbox-${unique}`,
    organizationHandle: `outbox-org-${unique}`,
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  await loginViaApi(page, user);
  const cookies = await context.cookies();
  const client = createTrpcClient(
    origin,
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: user.organizationId,
    slug: `outbox-${unique}`,
  });
  if (!project) throw new Error("Outbox project missing");
  const role = await client.role.create.mutate({
    projectId: project.id,
    name: "Coordinator",
    description: "Outbox coordinator",
    systemPrompt: "Receive commands",
    agent: { type: "claude", model: "claude" },
  });
  if (!role) throw new Error("Outbox coordinator role missing");
  const workflow = await client.workflow.create.mutate({
    projectId: project.id,
    name: "Default",
    coordinatorRoleId: role.id,
    roleIds: [],
  });
  if (!workflow) throw new Error("Outbox workflow missing");
  const runtime = await connectFakeRuntime(client, origin, {
    ackCommands: true,
    results,
    capacity: { cpuCores: 128, totalRamBytes: 256 * 1024 ** 3 },
  });
  await context.close();
  const createTask = async (
    options: { created?: boolean; stopped?: boolean; plan?: boolean } = {},
  ) => {
    const task = await client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      slug: `outbox-${commandSuffix()}`,
      title: "Browser command fixture",
      content: "Verify exact command recovery",
      deliverable: "answer",
      requirePlanApproval: options.plan ?? false,
    });
    if (options.created) return { task, agentId: 0 };
    await client.e2e.setTaskStatePreset.mutate({
      projectId: project.id,
      taskId: task.id,
      preset: options.plan ? "plan_authoring" : "executing",
    });
    if (options.plan) {
      await client.e2e.injectPendingPlan.mutate({
        projectId: project.id,
        taskId: task.id,
        content: "# Browser command plan\n\nKeep the exact owner.",
      });
      return { task, agentId: 0 };
    }
    // A stopped agent has no requested spawn: one without a process or terminal
    // outcome is a start in progress, and reads Starting.
    if (options.stopped) {
      const { agentId } = await client.e2e.injectAgent.mutate({
        projectId: project.id,
        taskId: task.id,
        roleId: role.id,
        wireName: "coordinator",
        state: "unknown",
        runtimeId: runtime.runtimeId,
      });
      return { task, agentId };
    }
    const incarnationId = crypto.randomUUID();
    const { agentId } = await client.e2e.injectAgent.mutate({
      projectId: project.id,
      taskId: task.id,
      roleId: role.id,
      wireName: "coordinator",
      state: "idle",
      runtimeId: runtime.runtimeId,
      pid: 4242,
      turnIncarnationId: incarnationId,
      seedLifecycle: true,
    });
    runtime.rememberAgentIdentity(String(agentId), {
      executionGeneration: 0,
      spawnIncarnationId: incarnationId,
      turnEpoch: 0,
    });
    return { task, agentId };
  };
  const openTask = async (target: Page, taskId: string) => {
    await loginViaApi(target, user);
    await gotoResolved(target, `${origin}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(target);
  };
  return {
    user,
    client,
    projectId: project.id,
    roleId: role.id,
    workflowId: workflow.id,
    runtime,
    createTask,
    openTask,
  };
}

export async function fillCommandEditor(
  page: Page,
  text: string,
  selector = '[contenteditable="true"]',
) {
  const editor = page.locator(selector).last();
  await expect(editor).toBeVisible({ timeout: 20_000 });
  await editor.click();
  await editor.press("ControlOrMeta+a");
  await editor.pressSequentially(text, { delay: 5 });
  await expect(editor).toContainText(text);
}
