import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";

/**
 * The full-screen plan panel auto-opens once per Plan on the coordinator's
 * first idle (`lib/plan-auto-open.ts`). Closing it and reloading the tab keeps
 * it closed; a new Plan opens it again. Working/idle transitions are covered by
 * `tests/lib/plan-auto-open.test.ts`. The transcript behind the panel keeps the
 * memory descriptions it has read.
 */
test("pending plan auto-opens once per plan and stays closed across reload", async ({
  page,
  request,
}) => {
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("baseURL missing");
  const unique = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `plan-auto-${unique}@example.com`,
    password: "password12345",
    handle: `plan-auto-${unique}`,
    organizationHandle: `plan-auto-org-${unique}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const cookies = await page.context().cookies();
  const client = createTrpcClient(baseURL, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `plan-auto-${unique}`,
  });
  const role = await client.role.create.mutate({
    projectId: project.id,
    name: "Coordinator",
    description: "Coordinates plan auto-open tests",
    systemPrompt: "Coordinate",
    agent: { type: "claude", model: "claude" },
  });
  if (!role) throw new Error("role missing");
  const workflow = await client.workflow.create.mutate({
    projectId: project.id,
    name: "Default",
    coordinatorRoleId: role.id,
    roleIds: [],
  });
  if (!workflow) throw new Error("workflow missing");
  const task = await client.task.create.mutate({
    projectId: project.id,
    workflowId: workflow.id,
    slug: `task-${unique}`,
    title: "Plan auto-open target",
    content: "Scope",
    requirePlanApproval: true,
    deliverable: "answer",
  });
  await client.e2e.setTaskStatePreset.mutate({
    projectId: project.id,
    taskId: task.id,
    preset: "plan_authoring",
  });
  // Installs an idle coordinator alongside the pending Plan.
  await client.e2e.injectPendingPlan.mutate({
    projectId: project.id,
    taskId: task.id,
    content: "# Plan\n\nFirst revision.",
  });

  const panel = page.getByText("Plan pending approval");
  const reopen = page.getByTestId("plan-review-open-primary");

  await gotoResolved(page, `${baseURL}/api/go/task/${task.id}`);
  await expect(panel).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "Collapse" }).click();
  await expect(panel).toHaveCount(0);
  await expect(reopen).toBeVisible();

  // Same tab, same Plan: the one-time open is spent.
  await page.reload();
  await expect(reopen).toBeVisible({ timeout: 20_000 });
  await expect(panel).toHaveCount(0);

  // A new Plan gets its own one-time open. Rejecting retires the current one
  // so the fixture can install the next revision.
  const scope = { projectId: project.id, taskId: task.id };
  const actions = await client.task.actions.query(scope);
  const reject = actions?.availableActions.find((action) => action.kind === "reject_plan");
  if (!reject) throw new Error("reject_plan action missing");
  await client.task.rejectPlan.mutate({
    ...scope,
    feedback: "Rework it",
    action: reject,
    commandId: crypto.randomUUID(),
  });
  await client.e2e.injectPendingPlan.mutate({
    projectId: project.id,
    taskId: task.id,
    content: "# Plan\n\nSecond revision.",
  });
  // The live publication can auto-open this revision before a reload. Observe
  // that opening first, then prove its own one-time opening stays spent.
  await expect(panel).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Second revision.")).toBeVisible();
  await page.getByRole("button", { name: "Collapse" }).click();
  await page.reload();
  await expect(reopen).toBeVisible({ timeout: 20_000 });
  await expect(panel).toHaveCount(0);

  // A memory row in the transcript behind the panel asks for its description
  // once, however often the panel replaces the transcript.
  const kind = await client.memory.createKind.mutate({
    projectId: project.id,
    name: "note",
    description: "Notes",
  });
  if (!kind) throw new Error("memory kind missing");
  const memory = await client.memory.create.mutate({
    projectId: project.id,
    kindId: kind.id,
    description: "First name",
    content: "Body",
  });
  const agents = await client.task.listAgents.query(scope);
  const coordinator = agents[0];
  if (!coordinator) throw new Error("coordinator missing");
  let descriptionRequests = 0;
  page.on("request", (sent) => {
    if (sent.url().includes("memory.descriptionsBySeqs")) descriptionRequests += 1;
  });
  await client.e2e.injectMcpToolCall.mutate({
    ...scope,
    agentId: coordinator.id,
    payload: {
      type: "McpToolCall",
      tool: "update_memory",
      args: JSON.stringify({ id: memory.seq }),
      entityRef: { kind: "memory", memoryId: memory.seq },
    },
  });
  await expect(page.getByText("First name")).toBeVisible();
  expect(descriptionRequests).toBe(1);
  for (let round = 0; round < 2; round += 1) {
    await reopen.click();
    await expect(panel).toBeVisible();
    await expect(page.getByText("First name")).toHaveCount(0);
    await page.getByRole("button", { name: "Collapse" }).click();
    await expect(page.getByText("First name")).toBeVisible();
  }
  expect(descriptionRequests).toBe(1);

  // An edit reaches the open transcript with one more request.
  await client.memory.update.mutate({
    projectId: project.id,
    id: memory.id,
    description: "Second name",
  });
  await expect(page.getByText("Second name")).toBeVisible();
  expect(descriptionRequests).toBe(2);
});
