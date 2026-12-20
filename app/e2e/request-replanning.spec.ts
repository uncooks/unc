import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";

test("Return to planning from the task panel preserves the draft and final keystroke", async ({
  page,
  request,
}) => {
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("baseURL missing");
  const unique = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `replan-${unique}@example.com`,
    password: "password12345",
    handle: `replan-${unique}`,
    organizationHandle: `replan-org-${unique}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  await page.request.post("/api/account/ensure-active", { headers: { Origin: baseURL } });
  const cookies = await page.context().cookies();
  const client = createTrpcClient(baseURL, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `replan-${unique}`,
  });
  if (!project) throw new Error("project missing");
  const role = await client.role.create.mutate({
    projectId: project.id,
    name: "Coordinator",
    description: "Coordinates replanning tests",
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
    title: "Replanning target",
    content: "Initial scope",
    requirePlanApproval: true,
    deliverable: "answer",
  });
  await client.e2e.setTaskStatePreset.mutate({
    projectId: project.id,
    taskId: task.id,
    preset: "plan_authoring",
  });
  await client.e2e.injectPendingPlan.mutate({
    projectId: project.id,
    taskId: task.id,
    content: "Approved scope",
  });
  const actions = await client.task.actions.query({ projectId: project.id, taskId: task.id });
  const approve = actions?.availableActions.find((a) => a.kind === "approve_plan");
  if (!approve) throw new Error("approval action missing");
  await client.task.approvePlan.mutate({
    projectId: project.id,
    taskId: task.id,
    action: approve,
    commandId: crypto.randomUUID(),
  });
  // The control lives in the right sidebar's footer, so the task page is the
  // whole entry path — no drawer to open first.
  await gotoResolved(page, `${baseURL}/api/go/task/${task.id}`);
  await page.getByTestId("request-replanning").click();
  const dialog = page.getByRole("dialog").filter({ has: page.getByTestId("replanning-editor") });
  const editor = dialog.getByTestId("replanning-editor").locator('[contenteditable="true"]');
  await expect(dialog.getByTestId("confirm-replanning")).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(
    (await client.task.snapshot.query({ projectId: project.id, taskId: task.id }))?.taskState.phase,
  ).toBe("execute");
  await page.getByTestId("request-replanning").click();
  await editor.fill("é".repeat(3073));
  await dialog.getByTestId("confirm-replanning").click();
  await expect(dialog.getByRole("alert")).toContainText("6 KiB");
  expect(
    (await client.task.snapshot.query({ projectId: project.id, taskId: task.id }))?.taskState.phase,
  ).toBe("execute");
  await editor.fill("Cover cancellation");
  await page.route(/task\.requestReplanning/, (route) => route.abort(), { times: 1 });
  await dialog.getByTestId("confirm-replanning").click();
  await expect(dialog.getByRole("alert")).toContainText("Couldn't complete the request");
  await expect(dialog.getByTestId("confirm-replanning")).toBeEnabled();
  await expect(editor).toContainText("Cover cancellation");
  await editor.press("End");
  await editor.pressSequentially("Z");
  const submitted = page.waitForRequest((r) => r.url().includes("task.requestReplanning"));
  await editor.press("ControlOrMeta+Enter");
  expect((await submitted).postData()).toContain("Cover cancellationZ");
  await expect(dialog).not.toBeVisible({ timeout: 20_000 });
  await expect
    .poll(
      async () =>
        (await client.task.snapshot.query({ projectId: project.id, taskId: task.id }))?.taskState
          .phase,
    )
    .toBe("plan");
  await expect(page.getByTestId("request-replanning")).toHaveCount(0);
});
