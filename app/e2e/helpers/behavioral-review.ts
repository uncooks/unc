import { rejectPlanWithComment } from "./plan-region-comment";
import { errors, expect, type Page, type Request, type Response } from "@playwright/test";
import { z } from "zod";
import { isJsonObject, jsonValueSchema } from "@/lib/json-value";

import { renderedTaskActionCredentials } from "./task-action";
import type { BehavioralRuntime } from "./behavioral-runtime";

interface ExpectedPlanApproval {
  projectId: string;
  taskId: string;
  planId: string;
}

const approvalInputSchema = z.object({
  projectId: z.string(),
  taskId: z.string(),
  action: z.object({
    kind: z.literal("approve_plan"),
    ownerKind: z.literal("plan"),
    ownerId: z.string(),
  }),
  commandId: z.string().min(1),
});
const approvalResponseSchema = z.object({
  result: z.object({
    data: z.object({
      json: z.object({
        ok: z.literal(true),
        commandOutcome: z.object({
          kind: z.literal("approvePlan"),
          commandId: z.string(),
          state: z.literal("accepted"),
          committedVersion: z.number().int().positive(),
        }),
      }),
    }),
  }),
});

function approvalRequest(request: Request, expected: ExpectedPlanApproval) {
  const url = new URL(request.url());
  const prefix = "/api/trpc/";
  if (request.method() !== "POST" || !url.pathname.startsWith(prefix)) return null;
  try {
    const paths = decodeURIComponent(url.pathname.slice(prefix.length)).split(",");
    const batch = url.searchParams.get("batch") === "1";
    if (!batch && paths.length !== 1) return null;
    const body = jsonValueSchema.parse(request.postDataJSON());
    if (!isJsonObject(body)) return null;
    for (const [index, path] of paths.entries()) {
      if (path !== "task.approvePlan") continue;
      const envelope = batch ? body[String(index)] : body;
      if (envelope === undefined || !isJsonObject(envelope)) continue;
      const input = approvalInputSchema.safeParse(envelope.json);
      if (
        input.success &&
        input.data.projectId === expected.projectId &&
        input.data.taskId === expected.taskId &&
        input.data.action.ownerId === expected.planId
      ) {
        return { batch, index, commandId: input.data.commandId };
      }
    }
  } catch {
    // Unrelated or malformed requests cannot witness this approval.
  }
  return null;
}

async function assertApprovalPersisted(response: Response, expected: ExpectedPlanApproval) {
  const request = approvalRequest(response.request(), expected);
  if (!request) throw new Error("Approval response has no matching Plan request");
  expect(response.ok(), "Plan approval HTTP response").toBe(true);
  const body = jsonValueSchema.parse(await response.json());
  if (request.batch !== Array.isArray(body)) {
    throw new Error("Approval response does not match the request batch shape");
  }
  const item = Array.isArray(body) ? body[request.index] : body;
  const decoded = approvalResponseSchema.safeParse(item);
  if (!decoded.success) {
    throw new Error("Plan approval was not persisted", { cause: decoded.error });
  }
  const outcome = decoded.data.result.data.json.commandOutcome;
  expect(outcome.commandId, "Persisted Plan approval command").toBe(request.commandId);
}

function planOwner(page: Page, planId?: string) {
  return planId === undefined
    ? page
    : page.locator(`[data-plan-owner-id=${JSON.stringify(planId)}]:visible`);
}

export async function openPlanReview(page: Page, planId?: string): Promise<void> {
  const controls = planOwner(page, planId)
    .locator(
      '[data-testid="plan-approve-full-primary"], [data-testid="plan-approve-full-decide"], [data-testid="plan-validate"], [data-testid="plan-cancel-validation"], [data-testid="plan-validate-again"], [data-testid="plan-validation-retry"]',
    )
    .first();
  const reopen = page.getByTestId("plan-review-open-primary");
  await expect(controls.or(reopen).first()).toBeVisible({ timeout: 20_000 });
  // Visibility alone can be an automatic panel that yields to coordinator work.
  // Collapse and reopen through the user action to persist review intent.
  await expect(async () => {
    if (await controls.isVisible()) {
      try {
        await page.getByRole("button", { name: "Collapse", exact: true }).click({ timeout: 2_000 });
      } catch (error) {
        if (!(error instanceof errors.TimeoutError) || !(await reopen.isVisible())) throw error;
      }
    }
    await reopen.click({ timeout: 2_000 });
    await expect(controls).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
}
export async function approvePlan(page: Page, expected?: ExpectedPlanApproval): Promise<void> {
  const approve = planOwner(page, expected?.planId).getByTestId("plan-approve-full-primary");
  const click = async () => {
    // The automatic panel can yield after readiness, including just before the click.
    await expect(async () => {
      await openPlanReview(page, expected?.planId);
      await expect(approve).toBeEnabled({ timeout: 1_000 });
      await approve.click({ timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
  };
  if (!expected) {
    await click();
    return;
  }
  const persisted = page.waitForResponse(
    (response) => approvalRequest(response.request(), expected) !== null,
    { timeout: 20_000 },
  );
  const [, response] = await Promise.all([click(), persisted]);
  // Persistence is outside the click retry: a committed click must never be repeated.
  await assertApprovalPersisted(response, expected);
}
export async function validatePlan(page: Page): Promise<void> {
  await openPlanReview(page);
  const validate = page
    .locator(
      '[data-testid="plan-validate"], [data-testid="plan-validate-again"], [data-testid="plan-validation-retry"]',
    )
    .first();
  await expect(validate).toBeEnabled({ timeout: 20_000 });
  await validate.click();
  await expect(page.getByText("Validation requested", { exact: true })).toBeVisible({
    timeout: 20_000,
  });
}
export async function cancelValidation(page: Page): Promise<void> {
  await openPlanReview(page);
  const cancel = page.getByRole("button", { name: "Cancel validation", exact: true });
  await expect(cancel).toBeEnabled({ timeout: 20_000 });
  await cancel.click();
  await expect(page.getByText("Validation cancelled", { exact: true })).toBeVisible({
    timeout: 20_000,
  });
}
export async function rejectPlan(page: Page, feedback: string): Promise<void> {
  await openPlanReview(page);
  await rejectPlanWithComment(page, feedback);
  await expect(page.getByTestId("plan-approve-full-primary")).toBeHidden({ timeout: 20_000 });
}
export async function mentionValidator(
  page: Page,
  roleId: string,
  instructions: string,
): Promise<void> {
  const collapse = page.getByRole("button", { name: "Collapse", exact: true });
  if (await collapse.isVisible()) await collapse.click();
  const composer = page.locator(
    '[contenteditable="true"][data-placeholder="Message to coordinator..."]',
  );
  await expect(composer).toBeVisible({ timeout: 20_000 });
  await composer.click();
  await page.keyboard.type("@Rev");
  // An open Result or Plan keeps its own comment field's mention list mounted: take the composer's.
  const menu = page.getByTestId("chat-composer");
  const join = menu.getByTestId(`mention-join-role-${roleId}`);
  const existing = menu.getByTestId("mention-agent-reviewer");
  await expect(join.or(existing)).toBeVisible();
  if (await join.isVisible()) await join.click();
  else await existing.click();
  await page.keyboard.type(instructions);
  await page.getByTestId("task-chat-send").click();
}
interface ExpectedResultAttempt {
  ref: string;
  summary: string;
}

export async function waitForSyncedResultTranscript(page: Page): Promise<void> {
  // Cached cards can render before the task visit sync finishes. Appended rows
  // scroll the bottom-pinned transcript under the pointer. Wait for sync and
  // the pin to the latest review controls before clicking a card above them.
  const primary = page.getByTestId("result-review-open-primary");
  await expect(primary).toBeVisible();
  await expect(page.getByTestId("task-sync-status")).toHaveCount(0);
  await expect(primary).toBeInViewport({ ratio: 1 });
}

export async function openResultReview(
  page: Page,
  expected?: ExpectedResultAttempt,
): Promise<void> {
  const panel = page.getByTestId("result-panel");
  const drawer = page.getByRole("dialog").filter({ has: panel });
  if (expected) {
    // A visible panel can name history, and the sidebar can hydrate an older Result.
    // Open the exact submission card only after its live attempt has arrived.
    if (
      (await panel.isVisible()) &&
      !(await drawer.getByText(expected.ref, { exact: true }).isVisible())
    ) {
      await page.keyboard.press("Escape");
      await expect(panel).not.toBeVisible();
    }
    if (!(await panel.isVisible())) {
      const card = page.getByTestId("result-card").filter({ hasText: expected.summary });
      await expect(card).toHaveAttribute("data-result-state", "submitted");
      await card.getByRole("button", { name: "Open Result review", exact: true }).click();
    }
    await expect(drawer.getByText(expected.ref, { exact: true })).toBeVisible();
  } else if (!(await panel.isVisible())) {
    await page.getByTestId("sidebar-result-open").click({ timeout: 20_000 });
  }
  await expect(panel).toBeVisible({ timeout: 20_000 });
}
/** Waits until the Result's acceptance primary — Accept, or Accept and merge
 * once a pull request is designated — takes a click. */
export async function expectResultAcceptable(page: Page): Promise<void> {
  const panel = page.getByTestId("result-panel");
  await expect(
    panel
      .getByRole("button", { name: "Accept", exact: true })
      .or(panel.getByTestId("result-accept-and-merge-primary")),
  ).toBeEnabled({ timeout: 20_000 });
}

export async function acceptResult(page: Page, expected?: ExpectedResultAttempt): Promise<void> {
  await openResultReview(page, expected);
  const panel = page.getByTestId("result-panel");
  // Plain Accept is the primary, or a menu item under Publish ("skip Canvas")
  // or under Accept and merge, which leads wherever a merge is offered.
  const accept = panel.getByRole("button", { name: "Accept", exact: true });
  const publishMenu = panel.getByTestId("result-publish-chevron");
  const mergeMenu = panel.getByTestId("result-accept-and-merge-chevron");
  await expect(accept.or(publishMenu).or(mergeMenu)).toBeEnabled({ timeout: 20_000 });
  if (await accept.isVisible()) {
    await accept.click();
  } else if (await publishMenu.isVisible()) {
    await publishMenu.click();
    await page.getByTestId("result-accept-skip-canvas").click();
  } else {
    await mergeMenu.click();
    await page
      .getByTestId("result-accept")
      .or(page.getByTestId("result-accept-skip-canvas"))
      .click();
  }
}

export async function acceptAndMergeResult(page: Page): Promise<void> {
  await openResultReview(page);
  const panel = page.getByTestId("result-panel");
  // Accept and merge is the primary wherever a merge is offered.
  const primary = panel.getByTestId("result-accept-and-merge-primary");
  await expect(primary).toBeEnabled({ timeout: 20_000 });
  await primary.click();
}

/** Exact rendered witnesses for production commands used alongside UI review. */
export function behavioralReview(fixture: Pick<BehavioralRuntime, "seeded" | "task">) {
  const { client, projectId } = fixture.seeded;
  const taskId = fixture.task.id;
  const owner = { projectId, taskId };
  const credentials = (kind: Parameters<typeof renderedTaskActionCredentials>[3]) =>
    renderedTaskActionCredentials(client, projectId, taskId, kind);
  const verdictCredentials = async (kind: "approve_plan" | "reject_plan") => {
    const planGate = (await client.task.validationSlice.query(owner)).browserValidationGates.plan;
    const cancellation = planGate?.gate.postCancellation;
    if (cancellation) {
      const action = cancellation.availableActions.find((candidate) => candidate.kind === kind);
      if (!action) throw new Error(`Rendered post-cancellation action ${kind} is not available`);
      return { action, commandId: crypto.randomUUID(), validationRoundId: cancellation.roundId };
    }
    return { ...(await credentials(kind)), validationRoundId: null };
  };
  return {
    commentOnPlan: async (comments: { quote: string; body: string }[]) => {
      const planId = (await client.task.planSlice.query(owner)).pendingPlan?.id;
      if (!planId) throw new Error("No pending Plan to comment on");
      return client.task.commentOnPlan.mutate({
        ...owner,
        planId,
        comments,
        commandId: crypto.randomUUID(),
      });
    },
    rejectPlan: async (feedback: string, comments: { quote: string; body: string }[] = []) =>
      client.task.rejectPlan.mutate({
        ...owner,
        feedback,
        comments,
        ...(await verdictCredentials("reject_plan")),
      }),
    approvePlan: async () =>
      client.task.approvePlan.mutate({ ...owner, ...(await verdictCredentials("approve_plan")) }),
    requestReplanning: async (instructions: string) => {
      const state = await client.task.snapshot.query(owner);
      const actions = await client.task.actions.query(owner);
      const action = actions?.availableActions.find(
        (a) => a.kind === "request_replanning" || a.kind === "request_followup_planning",
      );
      if (!action || !state) throw new Error("Replanning action unavailable");
      return client.task.requestReplanning.mutate({
        ...owner,
        instructions,
        action,
        expectedCycle: state.taskState.cycle,
        commandId: crypto.randomUUID(),
      });
    },
    requestResultChanges: async (
      feedback: string,
      comments: { file: string; line: number; side: "new"; body: string }[] = [],
    ) => {
      const result = (await client.task.resultSlice.query(owner)).currentResult;
      if (!result?.currentAttemptId) throw new Error("No current Result attempt");
      const { action, commandId } = await credentials("reject_deliverable");
      return client.task.submitReviewComments.mutate({
        ...owner,
        commandId,
        feedback,
        comments,
        scope: "task",
        resultReview: { resultId: result.id, attemptId: result.currentAttemptId, action },
      });
    },
    answerFinding: async (findingId: string, answer: string, note?: string) =>
      client.task.answerValidationFinding.mutate({
        ...owner,
        findingId,
        answer,
        note,
        commandId: crypto.randomUUID(),
      }),
    chooseFindingOption: async (findingId: string, option: number, note?: string) =>
      client.task.answerValidationFinding.mutate({
        ...owner,
        findingId,
        option,
        note,
        commandId: crypto.randomUUID(),
      }),
    actOnFinding: async (findingRef: string, action: "comment" | "reject", text: string) =>
      client.task.actOnValidationFinding.mutate({
        ...owner,
        findingRef,
        action,
        text,
        commandId: crypto.randomUUID(),
      }),
  };
}

/**
 * Select a rendered finding card by its title. Keys, not clicks: a transcript row arriving above
 * the card moves its layout until the transcript follows, and a click aimed in between misses.
 */
export async function answerFindingOption(
  page: Page,
  title: string,
  option: number,
  note?: string,
): Promise<void> {
  const card = page
    .getByTestId("finding-decision-pending_decision")
    .filter({ hasText: title })
    .first();
  await expect(card).toBeVisible({ timeout: 20_000 });
  const expand = card.locator("button[aria-expanded]").first();
  if ((await expand.getAttribute("aria-expanded")) === "false") await expand.press("Enter");
  const choice = card.getByTestId("finding-decision-option").nth(option - 1);
  await expect(choice).toBeEnabled();
  await choice.press("Enter");
  if (note) await card.getByRole("textbox").fill(note);
  const send = card.getByTestId("finding-decision-send");
  await expect(send).toBeEnabled();
  await send.press("Enter");
}
export async function actOnFinding(
  page: Page,
  title: string,
  action: "comment" | "reject",
  text: string,
): Promise<void> {
  const trigger = page
    .getByRole("button", {
      name: new RegExp(
        `^Comment on or reject finding .*: ${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
      ),
    })
    .first();
  await expect(trigger).toBeEnabled({ timeout: 20_000 });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Comment or reject" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("textbox").fill(text);
  await dialog.getByTestId(`finding-owner-action-${action}`).click();
  await expect(dialog).not.toBeVisible({ timeout: 20_000 });
}
export async function requestResultChanges(page: Page, feedback: string): Promise<void> {
  await openResultReview(page);
  const panel = page.getByTestId("result-panel");
  await panel.getByRole("textbox", { name: "Requested changes" }).fill(feedback);
  const submit = panel.getByTestId("result-request-changes-submit");
  await expect(submit).toBeEnabled({ timeout: 20_000 });
  await submit.click();
}
