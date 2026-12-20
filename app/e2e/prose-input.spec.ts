/**
 * ProseInput on the surfaces that took it over from plain fields: the ask_user
 * answer and dismiss dialog, the task setup brief, the document body, and the
 * request-replanning dialog. Each test drives `#` (the reference source) and
 * Cmd/Ctrl+Enter, and checks what reached the server. An image paste goes
 * through the same upload path as any other file.
 */
import {
  type APIRequestContext,
  expect,
  type Locator,
  type Page,
  type Request,
  type Response,
  test,
} from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { holdSelectionChange, settleEditorFocus } from "./helpers/editor";
import { createE2eMcpClient } from "./helpers/mcp";

const UI_TIMEOUT = 20_000;

// The smallest valid PNG: one transparent pixel.
const PNG_1PX_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function baseURL(): string {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Playwright baseURL is not set");
  return value;
}

function suffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

/** True when a tRPC URL (single or batched) calls exactly `procedure`. */
function callsProcedure(url: string, procedure: string): boolean {
  const { pathname } = new URL(url);
  const prefix = "/api/trpc/";
  if (!pathname.startsWith(prefix)) return false;
  return pathname.slice(prefix.length).split(",").includes(procedure);
}

/** Every POST to one tRPC procedure, collected from now on. */
function captureProcedure(page: Page, procedure: string): Request[] {
  const seen: Request[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && callsProcedure(request.url(), procedure)) {
      seen.push(request);
    }
  });
  return seen;
}

let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>> | undefined;
let client: ReturnType<typeof createTrpcClient>;
let fakeRuntime: FakeRuntime | undefined;
let projectId = "";
let projectSlug = "";
let workflowId = "";
let coordinatorRoleId = "";
let guideTitle = "";
let guideRef = "";
let hostDocumentId = "";
let hostDocumentSeq = 0;

test.afterAll(async () => fakeRuntime?.close());

function user() {
  if (!seed) throw new Error("fixture not seeded");
  return seed;
}

/**
 * One user, project, workflow, runtime and two library documents per worker.
 * Both describes call it, so the bug pins below run without the serial chain.
 */
async function ensureFixture(request: APIRequestContext, page: Page): Promise<void> {
  if (seed) return;
  const unique = `${String(test.info().workerIndex)}${suffix()}`;
  const seeded = await seedAuthUserAndOrg(request, {
    email: `pw-prose-input-${unique}@example.com`,
    password: "password12345",
    handle: `pwproseinput-${unique}`,
    organizationHandle: `prose-input-${unique}`,
  });
  await loginViaApi(page, { email: seeded.email, password: seeded.password });
  await page.request.post("/api/account/ensure-active", { headers: { Origin: baseURL() } });
  const cookies = await page.context().cookies();
  client = createTrpcClient(baseURL(), cookies.map((c) => `${c.name}=${c.value}`).join("; "));

  projectSlug = `prose-${unique}`;
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seeded.organizationId,
    slug: projectSlug,
  });
  if (!project) throw new Error("project missing");
  projectId = project.id;
  const role = await client.role.create.mutate({
    projectId,
    name: "Coordinator",
    description: "Coordinates ProseInput fixtures",
    systemPrompt: "Coordinate",
    agent: { type: "claude", model: "claude" },
  });
  if (!role) throw new Error("role missing");
  coordinatorRoleId = role.id;
  const workflow = await client.workflow.create.mutate({
    projectId,
    name: "Default",
    coordinatorRoleId,
    roleIds: [],
  });
  if (!workflow) throw new Error("workflow missing");
  workflowId = workflow.id;

  await client.document.createKind.mutate({
    projectId,
    name: "prose-guide",
    description: "ProseInput fixture",
  });
  guideTitle = `ProseGuide${unique}`;
  const guide = await client.document.create.mutate({
    projectId,
    placement: "library",
    title: guideTitle,
    kind: "prose-guide",
    body: "# Guide\n\nThe document every `#` here should list.",
    rationale: "Mention target",
  });
  guideRef = `unc://${projectSlug}/document/${String(guide.seq)}`;
  const host = await client.document.create.mutate({
    projectId,
    placement: "library",
    title: `ProseHost${unique}`,
    kind: "prose-guide",
    body: "Host body.",
    rationale: "Body editor fixture",
  });
  hostDocumentId = host.id;
  hostDocumentSeq = host.seq;

  fakeRuntime = await connectFakeRuntime(client, baseURL(), {
    name: `prose-runtime-${unique}`,
    ackCommands: true,
  });
  seed = seeded;
}

type QuestionItem = string | { content: string; choices?: string[] };

/** An executing task whose coordinator has one open ask_user question. */
async function createQuestion(question: string | QuestionItem[]) {
  const task = await client.task.create.mutate({
    projectId,
    workflowId,
    slug: `ask-${suffix()}`,
    title: "ProseInput question",
    content: "Ask the user something",
    deliverable: "answer",
  });
  await client.e2e.setTaskStatePreset.mutate({ projectId, taskId: task.id, preset: "executing" });
  const wire = `questioner_${suffix()}`;
  await client.e2e.injectAgent.mutate({
    projectId,
    taskId: task.id,
    roleId: coordinatorRoleId,
    wireName: wire,
  });
  const mcp = await createE2eMcpClient(baseURL(), {
    projectId,
    task: `task_${String(task.number)}`,
    sub: wire,
    role: "coordinator",
    executionGeneration: 0,
  });
  await mcp.callToolText("ask_user", {
    user: user().handle,
    questions: (Array.isArray(question) ? question : [question]).map((item) =>
      typeof item === "string" ? { content: item } : item,
    ),
  });
  return task;
}

async function pendingQuestionActions(taskId: string) {
  const actions = await client.task.actions.query({ projectId, taskId });
  return (actions?.availableActions ?? [])
    .map((action) => action.kind)
    .filter((kind) => kind === "answer_question" || kind === "dismiss_question");
}

/** Types `#<guide title>` and waits for the guide's row. */
async function openGuideMention(page: Page, editor: ReturnType<Page["locator"]>) {
  await editor.pressSequentially(`#${guideTitle}`, { delay: 5 });
  const row = page.getByTestId(`mention-document-${guideRef}`);
  await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
  return row;
}

test.describe("ProseInput surfaces", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  test("setup: project, workflow, runtime and two library documents", async ({ request, page }) => {
    await ensureFixture(request, page);
  });

  test("the ask_user answer lists documents on #, uploads a pasted image, and Mod-Enter answers", async ({
    page,
  }) => {
    const task = await createQuestion("Which guide applies?");
    const answers = captureProcedure(page, "task.answerUserQuestion");
    await loginViaApi(page, { email: user().email, password: user().password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);
    await expect(page.getByText("Which guide applies?")).toBeVisible({ timeout: UI_TIMEOUT });

    const answer = page.getByRole("textbox", { name: "Your answer" });
    await expect(answer).toBeVisible({ timeout: UI_TIMEOUT });
    await answer.click();
    const row = await openGuideMention(page, answer);
    // A typed query ranks every reference kind into one "References" section.
    await expect(
      page.getByTestId("mention-popover").getByRole("group", { name: "References" }),
    ).toBeVisible();
    await row.click();
    const pill = answer.locator(`a.md-ref[href="${guideRef}"]`);
    await expect(pill).toHaveCount(1);
    await expect(pill).toHaveAttribute("data-ref-kind", "document");
    await expect(answer).not.toContainText(`#${guideTitle}`);

    const uploaded = page.waitForResponse(
      (response) =>
        response.url().includes("/api/upload") && response.request().method() === "POST",
    );
    await answer.evaluate((el, base64) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], "shot.png", { type: "image/png" }));
      el.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, PNG_1PX_BASE64);
    expect((await uploaded).ok()).toBe(true);
    const upload = answer.locator('a.md-ref[data-ref-kind="upload"]');
    await expect(upload).toHaveCount(1, { timeout: UI_TIMEOUT });
    await expect(upload).toHaveAttribute("href", /^upload:\/\/[0-9a-f-]{36}$/);
    await expect(upload.locator(".md-ref-label")).toHaveText("shot.png");
    // The pasted image becomes a pill, never an inline image. ProseMirror's own
    // separator img after a trailing inline atom does not count.
    await expect(answer.locator("img:not(.ProseMirror-separator)")).toHaveCount(0);

    // The answer takes its uploads from the panel's shared uploader. The `#`
    // menu still lists the task's uploads.
    await answer.pressSequentially(" #shot", { delay: 5 });
    const uploadRow = page
      .getByTestId("mention-popover")
      .locator('[data-testid^="mention-upload-"]', { hasText: "shot.png" })
      .first();
    await expect(uploadRow).toBeVisible({ timeout: UI_TIMEOUT });
    await uploadRow.click();
    await expect(upload).toHaveCount(2);

    const pages = page.context().pages().length;
    await upload.first().click();
    const viewer = page.getByRole("dialog", { name: "shot.png" });
    await expect(viewer).toBeVisible();
    const preview = viewer.getByRole("img", { name: "shot.png" });
    await expect(preview).toBeVisible();
    await expect
      .poll(() => preview.evaluate((el) => (el as HTMLImageElement).naturalWidth))
      .toBe(1);
    expect(page.context().pages()).toHaveLength(pages);
    await viewer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(viewer).toHaveCount(0);
    await answer.focus();

    // Mod-Enter reads the editor itself. The Answer button reads state that
    // trails the editor; the last test in the file covers it.
    await answer.press("ControlOrMeta+Enter");
    await expect(page.getByRole("button", { name: "Answer", exact: true })).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    await expect.poll(() => answers.length).toBe(1);
    const body = answers[0]?.postData() ?? "";
    expect(body).toContain(guideRef);
    expect(body).toMatch(/upload:\/\/[0-9a-f-]{36}/);
    await expect.poll(() => pendingQuestionActions(task.id)).toEqual([]);
  });

  test("the dismiss dialog keeps a cancelled draft, Escape closes only the popover, Mod-Enter on an empty message dismisses", async ({
    page,
  }) => {
    const task = await createQuestion("Dismiss me by keyboard?");
    const dismissals = captureProcedure(page, "task.dismissUserQuestion");
    await loginViaApi(page, { email: user().email, password: user().password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);
    await expect(page.getByText("Dismiss me by keyboard?")).toBeVisible({ timeout: UI_TIMEOUT });

    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog.getByRole("heading", { name: "Dismiss question" })).toBeVisible();
    const message = page.locator("#dismiss-msg");
    await expect(message).toHaveAttribute("contenteditable", "true");
    await expect(page.getByLabel("Message (optional)")).toHaveCount(1);
    // autoFocus: the caret is already in the message.
    await expect(message).toBeFocused();

    // Cancelling right after typing keeps the text, though `onChange` trails
    // the caret by 200ms and closing unmounts the editor.
    await page.keyboard.type("Kept draft");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(message).toHaveText("Kept draft");
    await expect(message).toBeFocused();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await expect(message).toHaveText("");

    await openGuideMention(page, message);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId(`mention-document-${guideRef}`)).toBeHidden();
    await expect(dialog).toBeVisible();
    expect(dismissals).toHaveLength(0);

    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await expect(message).toHaveText("");
    await expect(message.locator("a")).toHaveCount(0);

    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(dialog).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect.poll(() => dismissals.length).toBe(1);
    // A blank message goes out as the stock reason.
    expect(dismissals[0]?.postData() ?? "").toContain("user did not answer");
    await expect.poll(() => pendingQuestionActions(task.id)).toEqual([]);
  });

  test("Mod-Enter in the setup brief saves it and does not start the task", async ({ page }) => {
    const created = await client.task.createQuick.mutate({
      projectId,
      workflowId,
      brief: "Brief before keyboard save",
      deliverable: "answer",
      draftId: crypto.randomUUID(),
    });
    const before = await client.task.get.query({ projectId, id: created.id });
    const updates = captureProcedure(page, "task.update");
    const starts = captureProcedure(page, "task.startTask");
    await loginViaApi(page, { email: user().email, password: user().password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${created.id}`);

    const brief = page.getByRole("textbox", { name: "Brief" });
    await expect(brief).toContainText("Brief before keyboard save", { timeout: UI_TIMEOUT });
    await brief.click();
    await brief.press("End");
    await brief.pressSequentially(" plus keys", { delay: 5 });
    const saved = page.waitForResponse((response) => callsProcedure(response.url(), "task.update"));
    await page.keyboard.press("ControlOrMeta+Enter");
    expect((await saved).ok()).toBe(true);
    // The save came from the keyboard: focus never left the brief, so no blur
    // save can account for it.
    await expect(brief).toBeFocused();
    expect(updates).toHaveLength(1);
    expect(updates[0]?.postData() ?? "").toContain("Brief before keyboard save plus keys");
    const after = await client.task.get.query({ projectId, id: created.id });
    // trimEnd: the stored trailing newline is the unchanged-brief bug, pinned
    // by the last test in the file.
    expect(after?.brief.trimEnd()).toBe("Brief before keyboard save plus keys");
    expect(after?.state).toEqual(before?.state);
    expect(starts).toHaveLength(0);
    // Mod-Enter must not reach a newline either.
    await expect(brief.locator("p")).toHaveCount(1);
  });

  test("the document body lists documents on # and Mod-Enter runs Save", async ({ page }) => {
    const updates = captureProcedure(page, "document.update");
    const before = await client.document.get.query({ projectId, documentId: hostDocumentId });
    await loginViaApi(page, { email: user().email, password: user().password });
    await page.goto(
      `${baseURL()}/${user().organizationHandle}/${projectSlug}/documents/doc_${String(hostDocumentSeq)}`,
    );
    await page.getByTestId("document-edit").click({ timeout: UI_TIMEOUT });
    const body = page.getByRole("textbox", { name: "Document body" });
    await expect(body).toContainText("Host body.", { timeout: UI_TIMEOUT });
    await body.click();
    await body.press("ControlOrMeta+End");
    await body.pressSequentially(" See ", { delay: 5 });
    await openGuideMention(page, body);
    await page.keyboard.press("Enter");
    const pill = body.locator(`a.md-ref[href="${guideRef}"]`);
    await expect(pill).toHaveCount(1);
    // Enter picked the row; it did not split the paragraph or save.
    await expect(body.locator("p")).toHaveCount(1);
    expect(updates).toHaveLength(0);

    // Save is disabled without a rationale, and so is the shortcut.
    const rationale = page.getByLabel("Save rationale");
    await rationale.fill("");
    // focus, not click: a click can land on the pill, which opens its drawer.
    await body.focus();
    await expect(body).toBeFocused();
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.waitForTimeout(500);
    expect(updates).toHaveLength(0);
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();

    await rationale.fill("Keyboard save");
    await body.focus();
    await expect(body).toBeFocused();
    const saved = page.waitForResponse((response) =>
      callsProcedure(response.url(), "document.update"),
    );
    await page.keyboard.press("ControlOrMeta+Enter");
    expect((await saved).ok()).toBe(true);
    expect(updates).toHaveLength(1);
    await expect
      .poll(
        async () =>
          (await client.document.get.query({ projectId, documentId: hostDocumentId })).version,
      )
      .toBe(before.version + 1);
    const after = await client.document.get.query({ projectId, documentId: hostDocumentId });
    expect(after.body).toContain(guideRef);
    expect(after.body).toContain("Host body. See");
  });

  test("End at a soft break stays on its line, and the break saves as a newline", async ({
    page,
  }) => {
    const created = await client.document.create.mutate({
      projectId,
      placement: "library",
      title: `SoftBreak${String(Date.now())}`,
      kind: "prose-guide",
      body: "first line\nsecond line",
      rationale: "Soft break fixture",
    });
    await loginViaApi(page, { email: user().email, password: user().password });
    await page.goto(
      `${baseURL()}/${user().organizationHandle}/${projectSlug}/documents/doc_${String(created.seq)}`,
    );
    await page.getByTestId("document-edit").click({ timeout: UI_TIMEOUT });
    const body = page.getByRole("textbox", { name: "Document body" });
    await expect(body).toContainText("second line", { timeout: UI_TIMEOUT });
    // The soft break is a real <br>, so the two lines sit on separate rows.
    await expect(body.locator('p br[data-is-inline="true"]')).toHaveCount(1);
    await body
      .locator("p")
      .first()
      .click({ position: { x: 2, y: 4 } });
    await expect(body).toBeFocused();
    await settleEditorFocus(page);
    // Holding `selectionchange` back puts the typed key ahead of it, the order
    // a busy page produces.
    const releaseSelection = await holdSelectionChange(page);
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await releaseSelection();
    await expect(body.locator("p").first()).toContainText("first line!");
    await page.getByLabel("Save rationale").fill("End at a soft break");
    await body.focus();
    const saved = page.waitForResponse((response) =>
      callsProcedure(response.url(), "document.update"),
    );
    await page.keyboard.press("ControlOrMeta+Enter");
    expect((await saved).ok()).toBe(true);
    await expect
      .poll(
        async () => (await client.document.get.query({ projectId, documentId: created.id })).body,
      )
      .toBe("first line!\nsecond line");
  });

  test("request replanning: a mouse pick inside the dialog inserts a pill and Mod-Enter submits", async ({
    page,
  }) => {
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `replan-${suffix()}`,
      title: "Replanning by keyboard",
      content: "Initial scope",
      requirePlanApproval: true,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "plan_authoring",
    });
    await client.e2e.injectPendingPlan.mutate({ projectId, taskId: task.id, content: "Scope" });
    const actions = await client.task.actions.query({ projectId, taskId: task.id });
    const approve = actions?.availableActions.find((action) => action.kind === "approve_plan");
    if (!approve) throw new Error("approval action missing");
    await client.task.approvePlan.mutate({
      projectId,
      taskId: task.id,
      action: approve,
      commandId: crypto.randomUUID(),
    });

    const replans = captureProcedure(page, "task.requestReplanning");
    await loginViaApi(page, { email: user().email, password: user().password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);
    await page.getByTestId("request-replanning").click();
    const dialog = page.getByRole("dialog").filter({ has: page.getByTestId("replanning-editor") });
    const editor = dialog.getByRole("textbox");
    await expect(editor).toBeVisible({ timeout: UI_TIMEOUT });
    await editor.click();
    await editor.pressSequentially("Read ", { delay: 5 });
    const row = await openGuideMention(page, editor);
    // A modal dialog makes everything outside it inert; the popover must still
    // take the click.
    await row.click();
    const pill = editor.locator(`a.md-ref[href="${guideRef}"]`);
    await expect(pill).toHaveCount(1);
    await expect(dialog).toBeVisible();
    await expect(editor).not.toContainText(`#${guideTitle}`);
    expect(replans).toHaveLength(0);

    await editor.press("ControlOrMeta+Enter");
    await expect(dialog).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect.poll(() => replans.length).toBe(1);
    expect(replans[0]?.postData() ?? "").toContain(guideRef);
    await expect
      .poll(
        async () =>
          (await client.task.snapshot.query({ projectId, taskId: task.id }))?.taskState.phase,
      )
      .toBe("plan");
  });
});

// Each pins a product bug, so neither may sit in the serial chain: a failure
// there skips every later test.
test.describe("ProseInput known gaps", () => {
  test.describe.configure({ timeout: 120_000 });

  test("an unchanged setup brief writes nothing on Mod-Enter or on blur", async ({
    request,
    page,
  }) => {
    await ensureFixture(request, page);
    const created = await client.task.createQuick.mutate({
      projectId,
      workflowId,
      brief: "Brief nobody edits",
      deliverable: "answer",
      draftId: crypto.randomUUID(),
    });
    const updates = captureProcedure(page, "task.update");
    await loginViaApi(page, { email: user().email, password: user().password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${created.id}`);
    const brief = page.getByRole("textbox", { name: "Brief" });
    await expect(brief).toContainText("Brief nobody edits", { timeout: UI_TIMEOUT });

    await brief.click();
    await brief.press("End");
    await page.keyboard.press("ControlOrMeta+Enter");
    await brief.blur();
    await page.waitForTimeout(1_000);
    const sent = updates.map((request) => request.postData() ?? "");
    expect(sent.filter((body) => body.includes('"brief"'))).toEqual([]);
    const after = await client.task.get.query({ projectId, id: created.id });
    expect(after?.brief).toBe("Brief nobody edits");
  });
  test("delayed uploads stay with their question and open the shared viewer", async ({
    request,
    page,
  }) => {
    await ensureFixture(request, page);
    const task = await createQuestion(["First upload question?", "Second upload question?"]);
    await loginViaApi(page, { email: user().email, password: user().password });
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);
    const first = page.getByRole("textbox", { name: "Your answer: First upload question?" });
    await expect(first).toBeVisible();
    let release: (() => void) | undefined;
    let uploadIndex = 0;
    await page.route("**/api/upload", async (route) => {
      if (uploadIndex++ === 1) {
        await route.fulfill({ status: 500, json: { error: "Second file failed" } });
        return;
      }
      if (uploadIndex > 1) {
        await route.continue();
        return;
      }
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await route.continue();
    });
    const filename = `${"long-filename-".repeat(15)}.txt`;
    await pasteFiles(first, [textFile(filename), textFile("failed.txt"), textFile("third.txt")]);
    await expect(first.getByTestId("prose-upload-pending")).toHaveCount(3);
    await expect.poll(() => release !== undefined).toBe(true);
    await page.getByRole("button", { name: /Second upload question/ }).click();
    const second = page.getByRole("textbox", { name: "Your answer: Second upload question?" });
    await second.fill("Second answer");
    await expect(page.getByRole("button", { name: "Submit answers" })).toBeDisabled();
    release?.();
    await expect(page.getByRole("button", { name: "Submit answers" })).toBeEnabled();
    await expect(second.locator("a.md-ref")).toHaveCount(0);
    await page.getByRole("button", { name: /First upload question/ }).click();
    await expect(first.locator("a.md-ref")).toHaveCount(2);
    await expect(first).not.toContainText("failed.txt");
    const pill = first.locator("a.md-ref").first();
    await expect(pill.locator(".md-ref-label")).toHaveText(filename);
    const box = await pill.boundingBox();
    const field = await first.boundingBox();
    if (!box || !field) throw new Error("missing answer geometry");
    expect(box.x + box.width).toBeLessThan(field.x + field.width - 12);
    await page.mouse.click(box.x + box.width + 8, box.y + box.height / 2);
    await page.keyboard.insertText(" after");
    await expect(first).toContainText(" after");
    const pages = page.context().pages().length;
    await pill.click();
    const dialog = page.getByRole("dialog", { name: filename });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(`${filename} body`, { exact: true })).toBeVisible();
    expect(page.context().pages()).toHaveLength(pages);
  });

  test("switching question tabs shows the new question from its tab bar", async ({
    request,
    page,
  }) => {
    await ensureFixture(request, page);
    const longTitle =
      "Which rollout should the staged migration follow once the replica catches up?";
    const task = await createQuestion([
      { content: "Ship it?", choices: ["Yes", "No"] },
      { content: longTitle, choices: ["Canary first", "All at once", "Hold"] },
    ]);
    await loginViaApi(page, { email: user().email, password: user().password });
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);
    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    const tabs = page.getByTestId("question-tabs");
    const shortTab = tabs.getByRole("button", { name: "Ship it?" });
    const longTab = tabs.getByRole("button", { name: longTitle });
    const shortAnswer = page.getByRole("textbox", { name: "Your answer: Ship it?" });
    const longAnswer = page.getByRole("textbox", { name: `Your answer: ${longTitle}` });
    const fullTitle = page.locator("p", { hasText: longTitle });
    await expect(shortAnswer).toBeVisible({ timeout: UI_TIMEOUT });

    /** Tab bar offset in the transcript, its distance from the top edge, and the scroll range. */
    const geometry = () =>
      viewport.evaluate((vp) => {
        const bar = document.querySelector('[data-testid="question-tabs"]');
        if (!bar) throw new Error("tab bar missing");
        const fromTop = bar.getBoundingClientRect().top - vp.getBoundingClientRect().top;
        return {
          offset: fromTop + vp.scrollTop,
          fromTop,
          tail: vp.scrollHeight - fromTop - vp.scrollTop,
          clientHeight: vp.clientHeight,
          fromBottom: vp.scrollHeight - vp.clientHeight - vp.scrollTop,
        };
      });
    /** Resizes the window until the transcript viewport is `target` px tall. */
    const fitViewport = async (target: number) => {
      for (let attempt = 0; attempt < 4; attempt++) {
        const { clientHeight } = await geometry();
        if (clientHeight === target) return;
        const size = page.viewportSize();
        if (!size) throw new Error("viewport size missing");
        await page.setViewportSize({ width: 390, height: size.height + target - clientHeight });
      }
      expect((await geometry()).clientHeight).toBe(target);
    };
    /** Scrolls up as the reader, so the transcript stops following its end. */
    const readerScrollsUp = async () => {
      await viewport.hover();
      await page.mouse.wheel(0, -5000);
      await expect.poll(async () => (await geometry()).fromBottom).toBeGreaterThan(16);
    };

    // Q2 settled: the clipped tab title shows in full below the bar.
    await longTab.click();
    await expect(longAnswer).toBeVisible();
    await expect(fullTitle).toBeVisible();
    const tailHeight = (await geometry()).tail;
    const titleHeight = (await fullTitle.boundingBox())?.height ?? 0;
    expect(titleHeight).toBeGreaterThan(8);
    await shortTab.click();
    await expect(shortAnswer).toBeVisible();

    // The question fits with 8px to spare: the chat goes to its end.
    await fitViewport(tailHeight + 8);
    await readerScrollsUp();
    await longTab.click();
    await expect(longAnswer).toBeVisible();
    await expect.poll(async () => (await geometry()).fromBottom).toBeLessThanOrEqual(1);

    // 8px too tall, though it would fit without the full title: the tab bar
    // lands under the top edge and stays there while the answer grows.
    await shortTab.click();
    await expect(shortAnswer).toBeVisible();
    await fitViewport(tailHeight - 8);
    const before = await geometry();
    expect(before.offset).toBeGreaterThan(16);
    await longTab.click();
    await expect(longAnswer).toBeVisible();
    await expect.poll(async () => Math.abs((await geometry()).fromTop - 16)).toBeLessThanOrEqual(2);
    const settled = await geometry();
    await longAnswer.click();
    await page.keyboard.type("Canary in one region");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("then the rest");
    await expect(longAnswer).toContainText("then the rest");
    await expect.poll(async () => (await geometry()).tail).toBeGreaterThan(settled.tail);
    expect(Math.abs((await geometry()).fromTop - settled.fromTop)).toBeLessThanOrEqual(1);

    // Back to the short question, which fits: the chat goes to its end.
    await shortTab.click();
    await expect(shortAnswer).toBeVisible();
    await expect.poll(async () => (await geometry()).fromBottom).toBeLessThanOrEqual(1);
  });

  test("an upload into an empty field shows its pending pill in place of the prompt", async ({
    request,
    page,
  }) => {
    await ensureFixture(request, page);
    const task = await createQuestion("Pending pill in an empty answer?");
    await loginViaApi(page, { email: user().email, password: user().password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);
    const answer = page.getByRole("textbox", { name: "Your answer" });
    await expect(answer).toBeVisible({ timeout: UI_TIMEOUT });
    await answer.click();
    const prompt = () =>
      answer.evaluate((el) => getComputedStyle(el, "::before").getPropertyValue("content"));
    expect(await prompt()).not.toBe("none");

    // The prompt follows the document, not the 200ms change flush: a zero-delay
    // timer queued right after the edit runs before that flush can.
    const emptyAfter = (command: "insertText" | "delete") =>
      answer.evaluate(async (el, cmd) => {
        el.focus();
        // oxlint-disable-next-line typescript/no-deprecated -- the only in-page edit ProseMirror reads as typing; keeps the read ahead of the flush timer
        document.execCommand(cmd, false, cmd === "insertText" ? "x" : undefined);
        await new Promise((resolve) => setTimeout(resolve, 0));
        return el.hasAttribute("data-empty");
      }, command);
    expect(await emptyAfter("insertText")).toBe(false);
    expect(await emptyAfter("delete")).toBe(true);

    // Each held upload waits for one outcome: fail the first, pass the second.
    const outcomes: ((fail: boolean) => void)[] = [];
    await page.route("**/api/upload", async (route) => {
      const fail = await new Promise<boolean>((resolve) => outcomes.push(resolve));
      if (fail) await route.fulfill({ status: 500, json: { error: "held failure" } });
      else await route.continue();
    });
    const paste = (name: string) =>
      answer.evaluate((el, fileName) => {
        const data = new DataTransfer();
        data.items.add(new File([`${fileName} body`], fileName, { type: "text/plain" }));
        el.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
        );
      }, name);

    // In flight: the pill sits in the editor with the filename and the prompt
    // is gone, though the document is still empty.
    await paste("failing.log");
    const pending = answer.getByTestId("prose-upload-pending");
    await expect(pending).toHaveCount(1);
    await expect(pending.locator(".md-ref-label")).toHaveText("failing.log");
    await expect(answer).toHaveAttribute("data-empty", "");
    await expect.poll(prompt).toBe("none");

    // A failed upload takes its pill away and the prompt comes back.
    await expect.poll(() => outcomes.length).toBe(1);
    outcomes.shift()?.(true);
    await expect(pending).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect.poll(prompt).not.toBe("none");

    // A landed upload turns into the file's pill with the same label.
    await paste("landing.log");
    await expect(pending.locator(".md-ref-label")).toHaveText("landing.log");
    await expect.poll(() => outcomes.length).toBe(1);
    outcomes.shift()?.(false);
    const upload = answer.locator('a.md-ref[data-ref-kind="upload"]');
    await expect(upload.locator(".md-ref-label")).toHaveText("landing.log", {
      timeout: UI_TIMEOUT,
    });
    await expect(pending).toHaveCount(0);
  });
  test("the Answer button sends an edit made just before the click", async ({ request, page }) => {
    await ensureFixture(request, page);
    const task = await createQuestion("Answer by button?");
    const answers = captureProcedure(page, "task.answerUserQuestion");
    await loginViaApi(page, { email: user().email, password: user().password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);
    const answer = page.getByRole("textbox", { name: "Your answer" });
    await expect(answer).toBeVisible({ timeout: UI_TIMEOUT });
    await answer.click();
    await answer.pressSequentially("first draft", { delay: 5 });
    // Long enough for the panel state to hold "first draft".
    await page.waitForTimeout(500);
    await answer.pressSequentially(" then the final words", { delay: 5 });
    // What the user sees is what the button must send, however fast the click.
    await page.getByRole("button", { name: "Answer", exact: true }).click();
    await expect.poll(() => answers.length).toBe(1);
    expect(answers[0]?.postData() ?? "").toContain("first draft then the final words");
  });
});

interface DropFile {
  name: string;
  type: string;
  base64: string;
}

const ZIP_FILE: DropFile = {
  name: "b_f.zip",
  type: "application/zip",
  // An empty zip archive: the end-of-central-directory record alone.
  base64: "UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
};
const PNG_FILE: DropFile = { name: "shot.png", type: "image/png", base64: PNG_1PX_BASE64 };

function textFile(name: string): DropFile {
  return { name, type: "text/plain", base64: Buffer.from(`${name} body`).toString("base64") };
}

/**
 * Drags files onto `target` with synthetic events and reports whether the drop
 * was cancelled. A cancelled drop never reaches the browser's own insert, which
 * in Firefox inlines the file as a `data:` image.
 */
async function dropFiles(target: Locator, files: DropFile[]): Promise<boolean> {
  return target.evaluate((el, list) => {
    const data = new DataTransfer();
    for (const file of list) {
      const bytes = Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0));
      data.items.add(new File([bytes], file.name, { type: file.type }));
    }
    const init = { dataTransfer: data, bubbles: true, cancelable: true };
    el.dispatchEvent(new DragEvent("dragenter", init));
    el.dispatchEvent(new DragEvent("dragover", init));
    return !el.dispatchEvent(new DragEvent("drop", init));
  }, files);
}

/** Pastes files, plus `text` when given, and reports whether the paste was cancelled. */
async function pasteFiles(target: Locator, files: DropFile[], text?: string): Promise<boolean> {
  return target.evaluate(
    (el, { list, plain }) => {
      const data = new DataTransfer();
      for (const file of list) {
        const bytes = Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0));
        data.items.add(new File([bytes], file.name, { type: file.type }));
      }
      if (plain) data.setData("text/plain", plain);
      return !el.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    },
    { list: files, plain: text },
  );
}

/** Every `POST /api/upload` response from now on. */
function captureUploads(page: Page): Response[] {
  const seen: Response[] = [];
  page.on("response", (response) => {
    if (response.url().includes("/api/upload") && response.request().method() === "POST") {
      seen.push(response);
    }
  });
  return seen;
}

/** The field's landed upload pills, in document order, by label. */
async function expectUploadPills(editor: Locator, labels: string[]): Promise<void> {
  await expect(editor.getByTestId("prose-upload-pending")).toHaveCount(0, { timeout: UI_TIMEOUT });
  await expect(editor.locator('a.md-ref[data-ref-kind="upload"] .md-ref-label')).toHaveText(
    labels,
    { timeout: UI_TIMEOUT },
  );
  // Files land as pills, never as inline images. ProseMirror's own separator
  // img after a trailing inline atom does not count.
  await expect(editor.locator("img:not(.ProseMirror-separator)")).toHaveCount(0);
  expect(await editor.innerHTML()).not.toContain("data:");
}

/** Saves the field with Mod-Enter and waits for the write. */
async function saveWithKeyboard(page: Page, editor: Locator): Promise<void> {
  await editor.focus();
  await expect(editor).toBeFocused();
  const saved = page.waitForResponse((response) => callsProcedure(response.url(), "task.update"));
  await page.keyboard.press("ControlOrMeta+Enter");
  expect((await saved).ok()).toBe(true);
}

function expectStoredUploads(markdown: string | undefined, count: number): void {
  expect(markdown ?? "").not.toContain("data:");
  expect((markdown ?? "").match(/upload:\/\/[0-9a-f-]{36}/g) ?? []).toHaveLength(count);
}

// Drops on the setup page must upload on the first rendered field and after
// the brief/details toggle remounts it. Each field gets one editor drop (the
// editor's own handler) and one wrapper drop outside ProseMirror (the
// field's `useFileDrop` target), and every file uploads once.
test.describe("ProseInput file drops", () => {
  test.describe.configure({ timeout: 120_000 });

  test("files dropped on a brief-only setup page upload as pills and save", async ({
    request,
    page,
  }) => {
    await ensureFixture(request, page);
    const created = await client.task.createQuick.mutate({
      projectId,
      workflowId,
      brief: "Brief that takes drops",
      deliverable: "answer",
      draftId: crypto.randomUUID(),
    });
    const uploads = captureUploads(page);
    await loginViaApi(page, { email: user().email, password: user().password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${created.id}`);
    const brief = page.getByRole("textbox", { name: "Brief" });
    await expect(brief).toContainText("Brief that takes drops", { timeout: UI_TIMEOUT });

    expect(await dropFiles(brief, [ZIP_FILE, PNG_FILE])).toBe(true);
    await expectUploadPills(brief, [ZIP_FILE.name, PNG_FILE.name]);
    const wrapper = page.getByTestId("task-setup-brief-drop");
    expect(await dropFiles(wrapper, [textFile("wrapper.txt")])).toBe(true);
    await expectUploadPills(brief, [ZIP_FILE.name, PNG_FILE.name, "wrapper.txt"]);
    await expect(page.getByText("Drop files to attach")).toHaveCount(0);
    expect(uploads.map((response) => response.ok())).toEqual([true, true, true]);

    await saveWithKeyboard(page, brief);
    const after = await client.task.get.query({ projectId, id: created.id });
    expect(after?.brief).toContain("Brief that takes drops");
    expectStoredUploads(after?.brief, 3);
  });

  test("files dropped after the brief/details toggle upload into each field", async ({
    request,
    page,
  }) => {
    await ensureFixture(request, page);
    const created = await client.task.createQuick.mutate({
      projectId,
      workflowId,
      brief: "Original brief",
      deliverable: "answer",
      draftId: crypto.randomUUID(),
    });
    await client.task.update.mutate({
      projectId,
      taskId: created.id,
      content: "Details that take drops",
    });
    const uploads = captureUploads(page);
    await loginViaApi(page, { email: user().email, password: user().password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${created.id}`);
    const content = page.getByRole("textbox", { name: "Content" });
    await expect(content).toContainText("Details that take drops", { timeout: UI_TIMEOUT });

    // Details → brief: the brief wrapper mounts only now.
    await page.getByRole("button", { name: "Show original brief" }).click();
    const brief = page.getByRole("textbox", { name: "Brief" });
    await expect(brief).toContainText("Original brief", { timeout: UI_TIMEOUT });
    expect(
      await dropFiles(page.getByTestId("task-setup-brief-drop"), [textFile("brief.txt")]),
    ).toBe(true);
    await expectUploadPills(brief, ["brief.txt"]);
    await saveWithKeyboard(page, brief);

    // Brief → details: the content wrapper remounts.
    await page.getByRole("button", { name: "Show details" }).click();
    await expect(content).toContainText("Details that take drops", { timeout: UI_TIMEOUT });
    expect(await dropFiles(content, [ZIP_FILE, PNG_FILE])).toBe(true);
    await expectUploadPills(content, [ZIP_FILE.name, PNG_FILE.name]);
    expect(
      await dropFiles(page.getByTestId("task-setup-content-drop"), [textFile("details.txt")]),
    ).toBe(true);
    await expectUploadPills(content, [ZIP_FILE.name, PNG_FILE.name, "details.txt"]);
    expect(uploads.map((response) => response.ok())).toEqual([true, true, true, true]);
    await saveWithKeyboard(page, content);

    const after = await client.task.get.query({ projectId, id: created.id });
    expect(after?.content).toContain("Details that take drops");
    expectStoredUploads(after?.content, 3);
    expectStoredUploads(after?.brief, 1);
  });

  /**
   * A setup draft with both fields, Details shown, and an upload into Details
   * held until `release()`.
   */
  async function openDetailsWithHeldUpload(page: Page, details: string) {
    const created = await client.task.createQuick.mutate({
      projectId,
      workflowId,
      brief: "Original brief",
      deliverable: "answer",
      draftId: crypto.randomUUID(),
    });
    await client.task.update.mutate({ projectId, taskId: created.id, content: details });
    await loginViaApi(page, { email: user().email, password: user().password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${created.id}`);
    const content = page.getByRole("textbox", { name: "Content" });
    await expect(content).toContainText("Details kept", { timeout: UI_TIMEOUT });
    const released = Promise.withResolvers<undefined>();
    const held = Promise.withResolvers<undefined>();
    await page.route("**/api/upload", async (route) => {
      held.resolve(undefined);
      await released.promise;
      await route.continue();
    });
    expect(
      await dropFiles(page.getByTestId("task-setup-content-drop"), [textFile("hidden.txt")]),
    ).toBe(true);
    await held.promise;
    return {
      id: created.id,
      content,
      /** Lets the upload through and waits for its response. */
      release: async () => {
        const uploaded = page.waitForResponse((response) => response.url().includes("/api/upload"));
        released.resolve(undefined);
        expect((await uploaded).ok()).toBe(true);
      },
    };
  }

  // Hiding Details drops its pending pill, so the ref lands through the
  // field's Markdown fallback, after the text in a paragraph of its own.
  for (const ending of [
    { name: "list", markdown: "- one\n- two", block: "li", text: ["one", "two"] },
    { name: "code fence", markdown: "```\ncode\n```", block: "pre", text: ["code"] },
    {
      name: "code fence left open",
      markdown: "```sh\necho hello",
      block: "pre",
      text: ["echo hello"],
    },
  ]) {
    test(`an upload landing while its field is hidden keeps text ending in a ${ending.name}`, async ({
      request,
      page,
    }) => {
      await ensureFixture(request, page);
      const draft = await openDetailsWithHeldUpload(page, `Details kept\n\n${ending.markdown}`);
      await page.getByRole("button", { name: "Show original brief" }).click();
      await expect(page.getByRole("textbox", { name: "Brief" })).toContainText("Original brief", {
        timeout: UI_TIMEOUT,
      });
      await draft.release();
      await page.getByRole("button", { name: "Show details" }).click();
      await expectUploadPills(draft.content, ["hidden.txt"]);
      await expect(draft.content).toContainText("Details kept");
      await expect(draft.content.locator(ending.block)).toHaveText(ending.text);

      await saveWithKeyboard(page, draft.content);
      const after = await client.task.get.query({ projectId, id: draft.id });
      expect(after?.content).toContain("Details kept");
      expect(after?.content).toContain(ending.text.at(-1));
      expectStoredUploads(after?.content, 1);
    });
  }

  test("an upload landing while its field is hidden keeps text typed just before", async ({
    request,
    page,
  }) => {
    await ensureFixture(request, page);
    await page.clock.install({ time: new Date() });
    const draft = await openDetailsWithHeldUpload(page, "Details kept");
    await draft.content.focus();
    await settleEditorFocus(page);
    await page.keyboard.press("ControlOrMeta+End");
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 60_000);
    await page.keyboard.type(" first");
    // Past the editor's 200 ms change flush: " first" is the draft.
    await page.clock.runFor(500);
    await page.keyboard.type(" second");
    // Hidden inside the next change window; the blur save carries both.
    const saved = page.waitForResponse((response) => callsProcedure(response.url(), "task.update"));
    await page.getByRole("button", { name: "Show original brief" }).click();
    // The unmounted editor has no flush left to run.
    await page.clock.resume();
    expect((await saved).ok()).toBe(true);
    await expect
      .poll(async () => (await client.task.get.query({ projectId, id: draft.id }))?.content)
      .toContain("first second");

    await draft.release();
    await page.getByRole("button", { name: "Show details" }).click();
    await expectUploadPills(draft.content, ["hidden.txt"]);
    await expect(draft.content).toContainText("Details kept first second");
    await saveWithKeyboard(page, draft.content);
    const after = await client.task.get.query({ projectId, id: draft.id });
    expect(after?.content).toContain("Details kept first second");
    expectStoredUploads(after?.content, 1);
  });

  test("list uploads stay inline while pending, after reload and through Backspace", async ({
    request,
    page,
  }) => {
    await ensureFixture(request, page);
    const created = await client.task.createQuick.mutate({
      projectId,
      workflowId,
      brief: "- before\n- before\n- before",
      deliverable: "answer",
      draftId: crypto.randomUUID(),
    });
    await loginViaApi(page, { email: user().email, password: user().password });
    await page.setViewportSize({ width: 390, height: 844 });
    await gotoResolved(page, `${baseURL()}/api/go/task/${created.id}`);
    const brief = page.getByRole("textbox", { name: "Brief" });
    const paragraphs = brief.locator("li > p");
    await expect(paragraphs).toHaveCount(3, { timeout: UI_TIMEOUT });
    const releases: (() => void)[] = [];
    await page.route("**/api/upload", async (route) => {
      await new Promise<void>((resolve) => releases.push(resolve));
      await route.continue();
    });
    const height = (paragraph: Locator) =>
      paragraph.evaluate((el) => el.getBoundingClientRect().height);
    const lineHeight = await height(paragraphs.first());
    for (const [index, offset] of [0, 3, 6].entries()) {
      const paragraph = paragraphs.nth(index);
      await brief.focus();
      await paragraph.evaluate((el, at) => {
        const text = el.firstChild;
        if (!text) throw new Error("missing list text");
        document.getSelection()?.setPosition(text, at);
      }, offset);
      // Flush the DOM selection through the editor key handler without moving it.
      await brief.press("Shift");
      await pasteFiles(brief, [textFile(`file${String(index)}.txt`)]);
      await expect(paragraph.getByTestId("prose-upload-pending")).toHaveCount(1);
      await expect.poll(() => height(paragraph)).toBe(lineHeight);
      await expect.poll(() => releases.length).toBe(1);
      releases.shift()?.();
      await expect(paragraph.locator('a.md-ref[data-ref-kind="upload"]')).toHaveCount(1);
      await expect(brief.getByTestId("prose-upload-pending")).toHaveCount(0);
      await expect.poll(() => height(paragraph)).toBe(lineHeight);
    }
    await saveWithKeyboard(page, brief);
    const saved = await client.task.get.query({ projectId, id: created.id });
    expectStoredUploads(saved?.brief, 3);
    await page.reload();
    await expect(brief).toHaveAttribute("contenteditable", "true", { timeout: UI_TIMEOUT });
    await expect(paragraphs).toHaveCount(3, { timeout: UI_TIMEOUT });
    for (const paragraph of await paragraphs.all()) {
      await expect(paragraph.locator("a.md-ref")).toHaveCount(1);
      await expect.poll(() => height(paragraph)).toBe(lineHeight);
    }
    // Reload strips trailing Markdown whitespace. Type a separator after the
    // last pill, then delete that space and the whole pill independently.
    const last = paragraphs.last();
    const pill = last.locator("a.md-ref");
    await brief.focus();
    await settleEditorFocus(page);
    await last.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await brief.press("Shift");
    await page.keyboard.insertText(" ");
    await brief.press("Backspace");
    await expect(pill).toHaveCount(1);
    await expect(last.locator("img.ProseMirror-separator")).toHaveCSS("display", "inline");
    await expect.poll(() => height(last)).toBe(lineHeight);
    await brief.press("Backspace");
    await expect(pill).toHaveCount(0);
    await expect(last).toHaveText("before");
    await expect(paragraphs).toHaveCount(3);
    await expect.poll(() => height(last)).toBe(lineHeight);
  });

  for (const width of [1280, 390]) {
    test(`caret crosses a trailing pill by pointer and ArrowUp at ${String(width)}px`, async ({
      request,
      page,
    }) => {
      await ensureFixture(request, page);
      const created = await client.task.createQuick.mutate({
        projectId,
        workflowId,
        brief: "[image.png](upload://caret-fixture)\n\nThis next line extends beyond the pill",
        deliverable: "answer",
        draftId: crypto.randomUUID(),
      });
      await loginViaApi(page, { email: user().email, password: user().password });
      await page.setViewportSize({ width, height: 844 });
      await gotoResolved(page, `${baseURL()}/api/go/task/${created.id}`);
      const brief = page.getByRole("textbox", { name: "Brief" });
      const first = brief.locator("p").first();
      const pill = first.locator("a.md-ref");
      await expect(pill).toBeVisible();
      const box = await pill.boundingBox();
      if (!box) throw new Error("missing pill");
      await page.mouse.click(box.x + box.width + 6, box.y + box.height / 2);
      await page.keyboard.insertText("POINTER");
      await expect(first).toHaveText("image.pngPOINTER");
      for (let i = 0; i < 7; i++) await page.keyboard.press("Backspace");
      const last = brief.locator("p").last();
      await last.click();
      await page.keyboard.press("End");
      await page.keyboard.press("ArrowUp");
      await page.keyboard.insertText("UP");
      await expect(first).toHaveText("image.pngUP");
    });
  }

  test("a file dropped or pasted on a field without an upload scope inserts nothing", async ({
    request,
    page,
  }) => {
    await ensureFixture(request, page);
    const uploads = captureUploads(page);
    await loginViaApi(page, { email: user().email, password: user().password });
    await page.goto(
      `${baseURL()}/${user().organizationHandle}/${projectSlug}/documents/doc_${String(hostDocumentSeq)}`,
    );
    await page.getByTestId("document-edit").click({ timeout: UI_TIMEOUT });
    const rationale = page.getByLabel("Save rationale");
    await expect(rationale).toHaveAttribute("contenteditable", "true", { timeout: UI_TIMEOUT });
    const before = await rationale.innerHTML();

    expect(await dropFiles(rationale, [ZIP_FILE, PNG_FILE])).toBe(true);
    // A file-only paste is refused too: the browser's fallback paste would
    // inline the file as a `data:` image.
    expect(await pasteFiles(rationale, [PNG_FILE])).toBe(true);
    await page.waitForTimeout(500);
    expect(await rationale.innerHTML()).toBe(before);
    await expect(rationale.locator('a.md-ref[data-ref-kind="upload"]')).toHaveCount(0);

    // A clipboard with text beside the file (an office document's copy)
    // still pastes its text.
    await rationale.focus();
    await rationale.press("ControlOrMeta+End");
    await pasteFiles(rationale, [PNG_FILE], " pasted words");
    await expect(rationale).toContainText("pasted words");
    await expect(rationale.locator("img:not(.ProseMirror-separator)")).toHaveCount(0);
    expect(uploads).toHaveLength(0);
  });
});

// Presses on the slash menu never reach the editor surface, and Upload file
// keeps the `/` insertion position across the file picker.
test.describe("ProseInput slash upload on touch", () => {
  test.describe.configure({ timeout: 120_000 });
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("Upload file inserts at the `/`, and a dismissed pick or another slash action leaves the caret in charge", async ({
    request,
    page,
  }) => {
    await ensureFixture(request, page);
    const task = await createQuestion("Slash upload position?");
    await loginViaApi(page, { email: user().email, password: user().password });
    await gotoResolved(page, `${baseURL()}/api/go/task/${task.id}`);
    const answer = page.getByRole("textbox", { name: "Your answer" });
    await expect(answer).toBeVisible({ timeout: UI_TIMEOUT });
    await answer.tap();
    await page.keyboard.insertText("before after");
    await page.keyboard.press("Home");
    for (let i = 0; i < "before ".length; i++) await page.keyboard.press("ArrowRight");

    // The task view hosts other editors; the menu sits next to its own field.
    const slashMenu = page.locator(".milkdown-wrap", { has: answer }).getByTestId("slash-menu");
    const openSlashMenu = async () => {
      await page.keyboard.type("/");
      await expect(slashMenu).toBeVisible({ timeout: UI_TIMEOUT });
    };
    const uploadItem = slashMenu.getByRole("menuitem", { name: "Upload file", exact: true });

    await openSlashMenu();
    const chooser = page.waitForEvent("filechooser");
    await uploadItem.tap();
    await (
      await chooser
    ).setFiles({ name: "slash.txt", mimeType: "text/plain", buffer: Buffer.from("slash body") });
    await expectUploadPills(answer, ["slash.txt"]);
    await expect(answer).toHaveText(/^before\s*slash\.txt\s+after$/);

    // A dismissed pick releases the `/` position: a later paste at the end
    // goes to the end, not back to the start.
    await answer.press("Home");
    await openSlashMenu();
    const dismissed = page.waitForEvent("filechooser");
    await uploadItem.tap();
    await (await dismissed).setFiles([]);
    await expect(slashMenu).toBeHidden();
    // Holding `selectionchange` back puts the paste ahead of it, the order a
    // busy page produces: the paste must still land at the caret End moved to.
    const releaseSelection = await holdSelectionChange(page);
    await answer.press("End");
    await pasteFiles(answer, [textFile("pasted.txt")]);
    await releaseSelection();
    await expectUploadPills(answer, ["slash.txt", "pasted.txt"]);
    await expect(answer).toHaveText(/^before\s*slash\.txt\s+after\s*pasted\.txt\s*$/);

    // Any other slash action reserves nothing: the next paste follows the caret.
    await answer.press("Home");
    await openSlashMenu();
    await slashMenu.getByRole("menuitem", { name: /^Heading 1\b/ }).tap();
    await expect(answer.locator("h1")).toHaveCount(1);
    // A marker typed at the caret, far from the `/`, is where the paste must go.
    await answer.press("Control+End");
    await page.keyboard.type("zz");
    await pasteFiles(answer, [textFile("last.txt")]);
    await expect(answer.getByTestId("prose-upload-pending")).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    await expect(answer).toHaveText(/^before\s*slash\.txt.*zz\s*last\.txt/);
  });
});
