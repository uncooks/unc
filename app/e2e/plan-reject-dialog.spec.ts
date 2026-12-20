/**
 * Reject on a plan without comments asks for feedback in a modal AlertDialog
 * whose field is a ProseInput. The `@` popover lists documents, tasks and
 * wireframes and takes a mouse pick through the modal; Cmd/Ctrl+Enter submits
 * and closes; a blank field submits nothing. Opened from the plan drawer, the
 * dialog takes real typing despite the drawer's focus trap underneath, and it
 * opens only there even while the chat shows the same plan. A refused
 * rejection reopens the dialog with its feedback.
 */
import { expect, type Page, type Request, test } from "@playwright/test";
import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import { createWireframeDocument } from "@/lib/wireframe/model";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gateCommandProcedure, REFUSAL_MESSAGE } from "./helpers/command-outbox";
import { openCommandDialog } from "./helpers/command-destinations";

const UI_TIMEOUT = 20_000;

function baseURL(): string {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Playwright baseURL is not set");
  return value;
}

function suffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

function captureRejects(page: Page): Request[] {
  const seen: Request[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("task.rejectPlan")) {
      seen.push(request);
    }
  });
  return seen;
}

test.describe("plan Reject dialog", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let token = "";
  let documentRef = "";
  let mentionTaskRef = "";
  let pickTaskId = "";
  let blankTaskId = "";
  let drawerTaskId = "";
  let drawerSubmitTaskId = "";
  let sharedTaskId = "";
  let refusedTaskId = "";

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const unique = `${String(testInfo.workerIndex)}${suffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-plan-reject-${unique}@example.com`,
      password: "password12345",
      handle: `pwplanreject-${unique}`,
      organizationHandle: `plan-reject-${unique}`,
    });
  });

  test("setup: two pending plans and a document, task and wireframe to mention", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", { headers: { Origin: baseURL() } });
    const cookies = await page.context().cookies();
    client = createTrpcClient(baseURL(), cookies.map((c) => `${c.name}=${c.value}`).join("; "));

    const unique = suffix();
    // One token in every title, so a single query lists all three sources.
    token = `Zephyr${unique.slice(-6)}`;
    const projectSlug = `plan-reject-${unique}`;
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: projectSlug,
    });
    if (!project) throw new Error("project missing");
    projectId = project.id;
    const role = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Coordinates plan reject fixtures",
      systemPrompt: "Coordinate",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("role missing");
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("workflow missing");

    await client.document.createKind.mutate({
      projectId,
      name: "reject-guide",
      description: "Plan reject fixture",
    });
    const document = await client.document.create.mutate({
      projectId,
      placement: "library",
      title: `${token} handbook`,
      kind: "reject-guide",
      body: "Handbook body.",
      rationale: "Mention target",
    });
    documentRef = `unc://${projectSlug}/document/${String(document.seq)}`;

    const mentioned = await client.task.create.mutate({
      projectId,
      workflowId: workflow.id,
      slug: `mentioned-${unique}`,
      title: `${token} rollout`,
      content: "A task to mention.",
      deliverable: "answer",
    });
    mentionTaskRef = `unc://${projectSlug}/task/${String(mentioned.number)}`;

    const wireframe = createWireframeDocument();
    wireframe.title = `${token} screen`;
    const root = wireframe.elements[0];
    if (!root) throw new Error("wireframe root missing");
    root.name = wireframe.title;
    await client.wireframe.create.mutate({
      projectId,
      document: wireframeDocumentSchema.parse(wireframe),
      commandId: crypto.randomUUID(),
      rationale: "Mention target",
    });

    const pendingPlan = async (slug: string) => {
      const task = await client.task.create.mutate({
        projectId,
        workflowId: workflow.id,
        slug,
        title: `Plan under review ${slug}`,
        content: "Plan content",
        requirePlanApproval: true,
        deliverable: "answer",
      });
      await client.e2e.setTaskStatePreset.mutate({
        projectId,
        taskId: task.id,
        preset: "plan_authoring",
      });
      await client.e2e.injectPendingPlan.mutate({
        projectId,
        taskId: task.id,
        content: "# Plan\n\nShip it in one step.",
        approvalStatus: "pending",
      });
      return task.id;
    };
    pickTaskId = await pendingPlan(`reject-pick-${unique}`);
    blankTaskId = await pendingPlan(`reject-blank-${unique}`);
    drawerTaskId = await pendingPlan(`reject-drawer-${unique}`);
    drawerSubmitTaskId = await pendingPlan(`reject-typed-${unique}`);
    sharedTaskId = await pendingPlan(`reject-shared-${unique}`);
    refusedTaskId = await pendingPlan(`reject-refused-${unique}`);
  });

  async function openRejectDialog(page: Page, taskId: string) {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await page.getByRole("button", { name: "Reject", exact: true }).click({ timeout: UI_TIMEOUT });
    const dialog = page.getByRole("alertdialog", { name: "Reject plan" });
    await expect(dialog).toBeVisible();
    // Labelled by the Feedback heading through aria-labelledby.
    const feedback = dialog.getByRole("textbox", { name: "Feedback" });
    await expect(feedback).toBeFocused({ timeout: UI_TIMEOUT });
    return { dialog, feedback };
  }

  test("# lists documents, tasks and wireframes; a mouse pick inserts a pill; Mod-Enter rejects and closes", async ({
    page,
  }) => {
    const rejects = captureRejects(page);
    const { dialog, feedback } = await openRejectDialog(page, pickTaskId);
    await feedback.pressSequentially(`Rework, see #${token}`, { delay: 5 });

    // The Plan tray's general comment has its own mention layer: take the dialog's.
    const popover = dialog.getByTestId("mention-popover");
    const documentRow = page.getByTestId(`mention-document-${documentRef}`);
    const taskRow = page.getByTestId(`mention-task-${mentionTaskRef}`);
    const wireframeRow = popover
      .locator('[data-testid^="mention-wireframe-"]')
      .filter({ hasText: `${token} screen` });
    await expect(documentRow).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(taskRow).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(wireframeRow).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(popover.getByRole("group", { name: "References" })).toBeVisible();

    await taskRow.click();
    const pill = feedback.locator(`a.md-ref[href="${mentionTaskRef}"]`);
    await expect(pill).toHaveCount(1);
    await expect(pill).toHaveAttribute("data-ref-kind", "task");
    await expect(feedback).not.toContainText(`#${token}`);
    await expect(popover).toBeHidden();
    await expect(dialog).toBeVisible();
    expect(rejects).toHaveLength(0);

    await feedback.press("ControlOrMeta+Enter");
    await expect(dialog).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect.poll(() => rejects.length).toBe(1);
    const body = rejects[0]?.postData() ?? "";
    expect(body).toContain("Rework, see");
    expect(body).toContain(mentionTaskRef);
    await expect(page.getByTestId("transcript-user-act-plan-rejected")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
  });

  test("a blank feedback field submits nothing, by Mod-Enter or by the button", async ({
    page,
  }) => {
    const rejects = captureRejects(page);
    const { dialog, feedback } = await openRejectDialog(page, blankTaskId);
    await expect(feedback).toHaveAttribute("aria-required", "true");

    await page.keyboard.press("ControlOrMeta+Enter");
    // Whitespace is blank too, though the editor serialises it as entities.
    await feedback.pressSequentially("   ", { delay: 5 });
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(dialog.getByRole("button", { name: "Reject plan" })).toBeDisabled();
    await expect(dialog).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("transcript-user-act-plan-rejected")).toHaveCount(0);

    // Commands leave in order, so the first rejection to arrive is the typed
    // one only if neither blank attempt sent anything.
    await page.getByRole("button", { name: "Reject", exact: true }).click();
    await expect(feedback).toBeFocused({ timeout: UI_TIMEOUT });
    await feedback.pressSequentially("Now with a reason", { delay: 5 });
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect.poll(() => rejects.length).toBeGreaterThan(0);
    expect(rejects[0]?.postData() ?? "").toContain("Now with a reason");
    await expect(page.getByTestId("transcript-user-act-plan-rejected")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    expect(rejects).toHaveLength(1);
  });
  test("Reject opened from the plan drawer takes real typing and Mod-Enter submits it", async ({
    page,
  }) => {
    const rejects = captureRejects(page);
    const comments: Request[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("task.commentOnPlan")) {
        comments.push(request);
      }
    });
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${drawerSubmitTaskId}`);
    await suppressToastPointerEvents(page);
    await page.getByRole("button", { name: "Discuss", exact: true }).click();
    await page.getByTestId("sidebar-plan-open-latest").click();
    const drawer = page.locator('[data-slot="drawer-content"]');
    await drawer
      .getByRole("button", { name: "Reject", exact: true })
      .click({ timeout: UI_TIMEOUT });
    const dialog = page.getByRole("alertdialog", { name: "Reject plan" });
    const feedback = dialog.getByRole("textbox", { name: "Feedback" });
    await expect(feedback).toBeFocused({ timeout: UI_TIMEOUT });

    await page.keyboard.type("Split the rollout from the drawer");
    await expect(feedback).toContainText("Split the rollout from the drawer");
    await expect(feedback).toBeFocused();
    await page.keyboard.press("ControlOrMeta+Enter");

    await expect(dialog).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect.poll(() => rejects.length).toBe(1);
    expect(rejects[0]?.postData() ?? "").toContain("Split the rollout from the drawer");
    expect(comments).toHaveLength(0);
    await expect(page.getByTestId("transcript-user-act-plan-rejected")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
  });

  test("an outside press closes the Reject dialog over the plan drawer, not the drawer", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${drawerTaskId}`);
    await suppressToastPointerEvents(page);
    await page.getByRole("button", { name: "Discuss", exact: true }).click();
    await page.getByTestId("sidebar-plan-open-latest").click();
    const drawer = page.locator('[data-slot="drawer-content"]');
    await drawer
      .getByRole("button", { name: "Reject", exact: true })
      .click({ timeout: UI_TIMEOUT });
    const dialog = page.getByRole("alertdialog", { name: "Reject plan" });
    await expect(dialog).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(dialog).toHaveCount(0);
    await expect(drawer).toBeVisible();
  });

  test("Reject in the drawer opens one dialog while the chat shows the same plan", async ({
    page,
  }) => {
    const rejects = captureRejects(page);
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${sharedTaskId}`);
    await suppressToastPointerEvents(page);
    // The chat's plan stays open: no Discuss before the drawer.
    await expect(page.getByTestId("plan-approve-full-primary")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await page.getByTestId("sidebar-plan-open-latest").click();
    const drawer = page.locator('[data-slot="drawer-content"]');
    await drawer
      .getByRole("button", { name: "Reject", exact: true })
      .click({ timeout: UI_TIMEOUT });
    const dialog = openCommandDialog(page);
    await expect(dialog).toHaveCount(1);
    const feedback = dialog.getByRole("textbox", { name: "Feedback" });
    await expect(feedback).toBeFocused({ timeout: UI_TIMEOUT });
    await page.keyboard.type("One dialog, one rejection");
    await page.keyboard.press("ControlOrMeta+Enter");

    await expect(page.getByTestId("transcript-user-act-plan-rejected")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByRole("alertdialog")).toHaveCount(0, { timeout: UI_TIMEOUT });
    expect(rejects).toHaveLength(1);
    expect(rejects[0]?.postData() ?? "").toContain("One dialog, one rejection");
  });

  test("a refusal reopens the dialog with its feedback after it was closed mid-send", async ({
    page,
  }) => {
    const { dialog, feedback } = await openRejectDialog(page, refusedTaskId);
    const gate = await gateCommandProcedure(page, "task.rejectPlan");
    try {
      await feedback.pressSequentially("Keep this through the refusal", { delay: 5 });
      await page.keyboard.press("ControlOrMeta+Enter");
      await expect.poll(() => gate.calls.length).toBe(1);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);

      gate.release("refuse");
      await expect(page.getByText(REFUSAL_MESSAGE)).toBeVisible({ timeout: UI_TIMEOUT });
      const reopened = openCommandDialog(page);
      await expect(reopened).toHaveCount(1, { timeout: UI_TIMEOUT });
      await expect(reopened.getByRole("textbox", { name: "Feedback" })).toContainText(
        "Keep this through the refusal",
      );
      await expect(page.getByTestId("transcript-user-act-plan-rejected")).toHaveCount(0);
    } finally {
      await gate.dispose();
    }
  });

  test("a refused drawer dialog reopens in the drawer after both surfaces close", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${drawerTaskId}`);
    await suppressToastPointerEvents(page);
    await page.getByRole("button", { name: "Discuss", exact: true }).click();
    await page.getByTestId("sidebar-plan-open-latest").click();
    const drawer = page.locator('[data-slot="drawer-content"]').last();
    await drawer.getByTestId("plan-approve-drawer-reject").click();
    const feedback = openCommandDialog(page).getByRole("textbox", { name: "Feedback" });
    const gate = await gateCommandProcedure(page, "task.rejectPlan");
    try {
      await feedback.fill("Return this to the drawer");
      await feedback.press("ControlOrMeta+Enter");
      await expect.poll(() => gate.calls.length).toBe(1);
      await page.keyboard.press("Escape");
      await expect(openCommandDialog(page)).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();
      gate.release("refuse");
      await expect(drawer).toBeVisible();
      await expect(feedback).toHaveText("Return this to the drawer");
      await expect(openCommandDialog(page)).toHaveCount(1);
      await expect(page.getByTestId("plan-approve-full-primary")).toHaveCount(0);
    } finally {
      await gate.dispose();
    }
  });
});
