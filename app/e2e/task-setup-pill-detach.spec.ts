/**
 * Deleting the only pill of a setup field and saving empties the field. The
 * editor stays mounted, so Cmd-Z brings the pill back and the next save
 * attaches its document again.
 */
import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { loginViaApi } from "./helpers/login";
import { createTrpcClient } from "./helpers/trpc-client";
import { gotoResolved } from "./helpers/nav";

function baseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

test("deleting the only content pill, saving, then undoing re-attaches the document", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const unique = `${String(test.info().workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-pill-detach-${unique}@example.com`,
    password: "password12345",
    handle: `pwpilldetach${unique.slice(0, 8)}`,
    organizationHandle: `pill-detach-${unique}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  await page.request.post("/api/account/ensure-active", { headers: { Origin: baseURL() } });
  const cookies = await page.context().cookies();
  const client = createTrpcClient(baseURL(), cookies.map((c) => `${c.name}=${c.value}`).join("; "));

  const projectSlug = `pill-${unique}`;
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: projectSlug,
  });
  if (!project) throw new Error("project missing");
  const role = await client.role.create.mutate({
    projectId: project.id,
    name: "Coordinator",
    description: "Coordinates",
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
  await client.document.createKind.mutate({
    projectId: project.id,
    name: "pill-guide",
    description: "Pill detach fixture",
  });
  const guide = await client.document.create.mutate({
    projectId: project.id,
    placement: "library",
    title: `PillGuide${unique}`,
    kind: "pill-guide",
    body: "# Guide",
    rationale: "Pill target",
  });
  const guideRef = `unc://${projectSlug}/document/${String(guide.seq)}`;
  const task = await client.task.create.mutate({
    projectId: project.id,
    workflowId: workflow.id,
    slug: `pill-detach-${unique.slice(0, 12)}`,
    title: "Pill detach",
    content: "Body",
    deliverable: "answer",
    requirePlanApproval: false,
  });
  await client.task.update.mutate({
    projectId: project.id,
    taskId: task.id,
    brief: "Brief text",
    content: `[PillGuide](${guideRef})`,
  });
  const attached = async () =>
    (await client.document.listAttachable.query({ taskId: task.id })).some(
      (row) => row.documentId === guide.id && row.attachmentId !== null,
    );
  expect(await attached()).toBe(true);

  await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);
  const content = page.getByRole("textbox", { name: "Content", exact: true });
  await expect(content).toHaveAttribute("contenteditable", "true", { timeout: 20_000 });
  await expect(content).toContainText("PillGuide");

  await content.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await expect(content).not.toContainText("PillGuide");
  await page.getByText("Execution", { exact: true }).click();
  await expect
    .poll(
      async () =>
        (await client.task.taskMetaSlice.query({ projectId: project.id, taskId: task.id })).task
          .content,
    )
    .toBe("");
  await expect.poll(attached).toBe(false);
  // The emptied field keeps its editor.
  await expect(content).toBeVisible();

  await content.click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(content).toContainText("PillGuide");
  await page.getByText("Execution", { exact: true }).click();
  await expect.poll(attached).toBe(true);
});
