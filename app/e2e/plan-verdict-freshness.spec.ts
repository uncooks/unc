import { addPlanRegionComment } from "./helpers/plan-region-comment";
/**
 * Plan verdicts bind the last-known action owner and validation round, and the
 * server refuses a stale one. So a frame that only revalidates `task.actions`
 * must not disable them, a stale click must come back refused with a readable
 * toast, and Reject must ignore the findings gate that only Approve obeys.
 */
import { expect, type Page, test } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { actionReadFailure, rewriteQuery } from "./helpers/trpc-request-capture";
import { gateCommandFrames } from "./helpers/command-outbox";

const UI_TIMEOUT = 20_000;
const APPROVE = "plan-approve-full-primary";
const DECISION_REFUSAL = "Resolve the pending finding decisions before you can approve this plan.";

function baseURL(): string {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Playwright baseURL is not set");
  return value;
}

function suffix(): string {
  return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

/** Counts reads of one task query procedure, batched or not. */
function countReads(page: Page, procedure: string) {
  let reads = 0;
  page.on("request", (request) => {
    if (request.method() !== "GET") return;
    const path = new URL(request.url()).pathname;
    if (!path.includes("/api/trpc/")) return;
    const procedures = decodeURIComponent(path.split("/api/trpc/")[1] ?? "").split(",");
    if (procedures.includes(procedure)) reads += 1;
  });
  return () => reads;
}

/**
 * Samples one control on every animation frame: rendered, and whether it was
 * disabled. `text` picks the match whose label is exactly that text.
 */
async function sampleControl(page: Page, selector: string, text?: string) {
  const handle = await page.evaluateHandle(
    ({ target, label }) => {
      const state = { frames: 0, disabled: 0, missing: 0 };
      let animation = 0;
      const find = () =>
        [...document.querySelectorAll<HTMLButtonElement>(target)].find(
          (element) => label === undefined || element.textContent.trim() === label,
        );
      const tick = () => {
        state.frames += 1;
        const element = find();
        if (!element) state.missing += 1;
        else if (element.disabled) state.disabled += 1;
        animation = requestAnimationFrame(tick);
      };
      animation = requestAnimationFrame(tick);
      return {
        state,
        stop: () => {
          cancelAnimationFrame(animation);
        },
      };
    },
    { target: selector, label: text },
  );
  return async () => {
    const state = await handle.evaluate((probe) => {
      probe.stop();
      return { ...probe.state };
    });
    await handle.dispose();
    return state;
  };
}

test.describe("plan verdict freshness", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let workflowId = "";

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    const unique = `${String(testInfo.workerIndex)}${suffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-plan-fresh-${unique}@example.com`,
      password: "password12345",
      handle: `pwplanfresh-${unique}`,
      organizationHandle: `plan-fresh-${unique}`,
    });
  });

  async function login(page: Page) {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    if (projectId) return;
    await page.request.post("/api/account/ensure-active", { headers: { Origin: baseURL() } });
    const cookies = await page.context().cookies();
    client = createTrpcClient(baseURL(), cookies.map((c) => `${c.name}=${c.value}`).join("; "));
    const unique = suffix();
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `plan-fresh-${unique}`,
    });
    projectId = project.id;
    const role = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Coordinates plan freshness fixtures",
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
    workflowId = workflow.id;
  }

  async function pendingPlan(slug: string) {
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `${slug}-${suffix()}`,
      title: `Plan ${slug}`,
      content: "Plan content",
      requirePlanApproval: true,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "plan_authoring",
    });
    const plan = await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId: task.id,
      content: "# Plan\n\nShip it in one step.",
      approvalStatus: "pending",
    });
    return { taskId: task.id, planId: plan.planId };
  }

  async function openPlan(page: Page, taskId: string) {
    await gotoResolved(page, `${baseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await expect(page.getByTestId(APPROVE)).toBeVisible({ timeout: UI_TIMEOUT });
  }

  test("Approve and Send stay enabled while action-only frames revalidate", async ({ page }) => {
    await login(page);
    const { taskId } = await pendingPlan("frames");
    const actionReads = countReads(page, "task.actions");
    await openPlan(page, taskId);
    await expect(page.getByTestId(APPROVE)).toBeEnabled({ timeout: UI_TIMEOUT });

    const touch = async () => {
      const before = actionReads();
      const stop = await sampleControl(page, `[data-testid="${APPROVE}"]`);
      await client.e2e.touchTaskActionSources.mutate({ projectId, taskId, count: 8 });
      // The frames really revalidated the actions envelope.
      await expect.poll(actionReads, { timeout: UI_TIMEOUT }).toBeGreaterThan(before);
      await page.waitForTimeout(500);
      return stop();
    };

    const approve = await touch();
    expect(approve.frames).toBeGreaterThan(0);
    expect(approve, JSON.stringify(approve)).toMatchObject({ disabled: 0, missing: 0 });

    await page.getByRole("button", { name: "Discuss", exact: true }).click();
    const composer = page.locator(".ProseMirror[contenteditable='true']").last();
    await composer.click();
    await composer.pressSequentially("Hold on", { delay: 5 });
    const send = page.getByRole("button", { name: "Send message" });
    await expect(send).toBeEnabled({ timeout: UI_TIMEOUT });
    const before = actionReads();
    const stopSend = await sampleControl(page, 'button[aria-label="Send message"]');
    await client.e2e.touchTaskActionSources.mutate({ projectId, taskId, count: 8 });
    await expect.poll(actionReads, { timeout: UI_TIMEOUT }).toBeGreaterThan(before);
    await page.waitForTimeout(500);
    const sendState = await stopSend();
    expect(sendState.frames).toBeGreaterThan(0);
    expect(sendState, JSON.stringify(sendState)).toMatchObject({ disabled: 0, missing: 0 });
  });

  test("a stale Approve is refused with a readable toast and the view recovers", async ({
    page,
  }) => {
    await login(page);
    const gated = await pendingPlan("stale-gate");
    const validation = await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId: gated.taskId,
      planId: gated.planId,
      result: "Looks good.",
    });
    const rejected = await pendingPlan("stale-rejected");
    const frames = await gateCommandFrames(page);

    // A finding decision arrives while the open view cannot hear about it.
    await openPlan(page, gated.taskId);
    await expect(page.getByTestId(APPROVE)).toBeEnabled({ timeout: UI_TIMEOUT });
    frames.hold();
    await client.e2e.injectPendingDecisionFinding.mutate({
      projectId,
      taskId: gated.taskId,
      validationId: validation.validationId,
      title: "Pick the storage contract",
      proposal: "Use contract A.",
    });
    await page.getByTestId(APPROVE).click();
    await expect(
      page.locator("[data-sonner-toast]").getByText(DECISION_REFUSAL, { exact: true }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    // The refusal re-reads the gate: Approve closes, Reject stays open, and the
    // raw gate code is never shown.
    await expect(page.getByTestId(APPROVE)).toBeDisabled({ timeout: UI_TIMEOUT });
    await expect(page.getByRole("button", { name: "Reject", exact: true })).toBeEnabled();
    await expect(page.getByText("pending_decisions")).toHaveCount(0);
    frames.release();

    // The plan is rejected underneath the open view.
    await openPlan(page, rejected.taskId);
    await expect(page.getByTestId(APPROVE)).toBeEnabled({ timeout: UI_TIMEOUT });
    frames.hold();
    await client.task.rejectPlan.mutate({
      projectId,
      taskId: rejected.taskId,
      feedback: "Rejected elsewhere.",
      action: { kind: "reject_plan", ownerKind: "plan", ownerId: rejected.planId },
      commandId: crypto.randomUUID(),
      validationRoundId: null,
    });
    await expect(page.getByTestId(APPROVE)).toBeEnabled();
    await page.getByTestId(APPROVE).click();
    await expect(
      page
        .locator("[data-sonner-toast]")
        .getByText("current plan is not pending approval", { exact: true }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    // Without any frame, the refusal heal reads the rejected plan and the
    // verdict row goes away.
    await expect(page.getByTestId(APPROVE)).toHaveCount(0, { timeout: UI_TIMEOUT });
    frames.release();
  });

  test("Reject stays enabled while a finding decision is pending", async ({ page }) => {
    await login(page);
    const plan = await pendingPlan("decision");
    const validation = await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId: plan.taskId,
      planId: plan.planId,
      result: "One choice needs the owner.",
    });
    await client.e2e.injectPendingDecisionFinding.mutate({
      projectId,
      taskId: plan.taskId,
      validationId: validation.validationId,
      title: "Pick the storage contract",
      proposal: "Use contract A.",
    });

    await openPlan(page, plan.taskId);
    await expect(page.getByTestId(APPROVE)).toBeDisabled({ timeout: UI_TIMEOUT });
    const tray = page.getByTestId("comment-bar");
    const hint = tray.getByRole("group", { name: "Approve", exact: true });
    await expect(hint).toHaveAccessibleDescription(DECISION_REFUSAL);
    await expect(page.getByText(DECISION_REFUSAL, { exact: true })).toHaveCount(1);
    await hint.hover();
    await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(
      DECISION_REFUSAL,
    );
    const reject = page.getByRole("button", { name: "Reject", exact: true });
    // A rejection has no findings gate: Reject is open before and after the comment.
    await expect(reject).toBeEnabled();
    await addPlanRegionComment(page, "Ship it in one step.", "Settle the contract first.");
    await expect(reject).toBeEnabled();
    await reject.click();
    await expect(page.getByTestId("transcript-user-act-plan-rejected")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
  });

  test("Plan action reads recover beside the verdicts without obscuring a note", async ({
    page,
  }) => {
    await login(page);
    const { taskId } = await pendingPlan("read-error");
    let refuse = true;
    await page.route("**/api/trpc/**", (route) =>
      refuse
        ? rewriteQuery(route, "task.actions", actionReadFailure, { name: "taskId", value: taskId })
        : route.fallback(),
    );

    await gotoResolved(page, `${baseURL()}/api/go/task/${taskId}`);
    await page.getByTestId("plan-review-open-primary").click();
    const plan = page.locator("[data-plan-owner-id]").filter({ hasText: "Ship it in one step." });
    const copy = "Plan actions could not be loaded.";
    const notice = plan.getByTestId("plan-actions-error");
    const retry = notice.getByRole("button", { name: "Retry", exact: true });
    const approve = plan.getByTestId("plan-approve-full-primary");
    await expect(notice).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByText(copy, { exact: true })).toHaveCount(1);
    const body = plan.getByText("Ship it in one step.", { exact: true });
    await expect(body).toBeVisible();
    const [bodyBox, coldBox] = await Promise.all([body.boundingBox(), notice.boundingBox()]);
    if (!bodyBox || !coldBox) throw new Error("Missing Plan body or action notice");
    expect(coldBox.y).toBeGreaterThanOrEqual(bodyBox.y + bodyBox.height);
    await expect(approve.and(plan.locator(":enabled"))).toHaveCount(0);

    refuse = false;
    await retry.click();
    await expect(approve).toBeEnabled({ timeout: UI_TIMEOUT });
    await expect(notice).toHaveCount(0);

    const tray = plan.getByTestId("comment-bar");
    const draft = tray.getByLabel("General comment", { exact: true });
    await draft.click();
    await page.keyboard.insertText("The first line.");
    await draft.press("Shift+Enter");
    await page.keyboard.insertText("The second line.");
    await expect(draft.locator("br:not(.ProseMirror-trailingBreak)")).toHaveCount(1);
    await expect(tray.getByRole("button", { name: "Send", exact: true })).toBeEnabled();

    refuse = true;
    await client.e2e.touchTaskActionSources.mutate({ projectId, taskId });
    const decisions = tray.locator(".comment-bar-decisions");
    const refreshNotice = decisions.getByTestId("plan-actions-error");
    await expect(refreshNotice).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByText(copy, { exact: true })).toHaveCount(1);
    const [noteBox, noticeBox] = await Promise.all([
      draft.boundingBox(),
      refreshNotice.boundingBox(),
    ]);
    if (!noteBox || !noticeBox) throw new Error("Missing Plan note or action notice");
    expect(noticeBox.y).toBeGreaterThanOrEqual(noteBox.y + noteBox.height);

    refuse = false;
    await decisions.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(notice).toHaveCount(0);
    await expect(decisions.getByRole("button", { name: "Reject", exact: true })).toBeEnabled({
      timeout: UI_TIMEOUT,
    });
    await expect(approve).toBeDisabled();
    await expect(draft).toContainText("The first line.");
    await expect(draft).toContainText("The second line.");
    await draft.press("ControlOrMeta+a");
    await draft.press("Backspace");
    await expect(approve).toBeEnabled({ timeout: UI_TIMEOUT });
  });

  test("Answer options stay enabled while validation frames revalidate", async ({ page }) => {
    await login(page);
    const plan = await pendingPlan("answer");
    const validation = await client.e2e.injectCompletedValidation.mutate({
      projectId,
      taskId: plan.taskId,
      planId: plan.planId,
      result: "One choice needs the owner.",
    });
    await client.e2e.injectPendingDecisionFinding.mutate({
      projectId,
      taskId: plan.taskId,
      validationId: validation.validationId,
      title: "Pick the storage contract",
      proposal: "Use contract A.",
    });
    const validationReads = countReads(page, "task.validationSlice");
    await openPlan(page, plan.taskId);
    await page.getByTestId("plan-approve-full-decide").click();
    const card = page.getByTestId("finding-decision-pending_decision");
    const own = card.getByTestId("finding-decision-own");
    await expect(own).toBeEnabled({ timeout: UI_TIMEOUT });

    const before = validationReads();
    const stop = await sampleControl(
      page,
      '[data-testid="finding-decision-pending_decision"] [data-testid="finding-decision-own"]',
    );
    await client.e2e.touchTaskActionSources.mutate({
      projectId,
      taskId: plan.taskId,
      count: 8,
      source: "validations",
    });
    await expect.poll(validationReads, { timeout: UI_TIMEOUT }).toBeGreaterThan(before);
    await page.waitForTimeout(500);
    const state = await stop();
    expect(state.frames).toBeGreaterThan(0);
    expect(state, JSON.stringify(state)).toMatchObject({ disabled: 0, missing: 0 });
  });
});
