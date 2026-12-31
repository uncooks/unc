import { expect, test, type Locator, type Page } from "@playwright/test";
import { connectFakeRuntime, diffSnapshotFixture, type FakeRuntime } from "./helpers/fake-runtime";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { gateCommandProcedure, REFUSAL_MESSAGE } from "./helpers/command-outbox";
import { actionReadFailure, rewriteQuery } from "./helpers/trpc-request-capture";

import {
  expectNoCommandNotices,
  expectTranscriptTail,
  localCommandRow,
} from "./helpers/command-destinations";
import { unroute } from "./helpers/routes";

const UI_TIMEOUT = 20_000;

function baseURL(): string {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Playwright baseURL is not set");
  return value;
}

async function openTask(
  page: Page,
  credentials: { email: string; password: string },
  taskId: string,
) {
  await loginViaApi(page, credentials);
  await gotoResolved(page, `${baseURL()}/api/go/task/${taskId}`);
}

type JsonPayload =
  | null
  | boolean
  | number
  | string
  | JsonPayload[]
  | { [key: string]: JsonPayload };

function findCommandId(value: JsonPayload): string | null {
  if (!value || typeof value !== "object") return null;
  if ("commandId" in value && typeof value.commandId === "string") return value.commandId;
  for (const child of Object.values(value)) {
    const found = findCommandId(child);
    if (found) return found;
  }
  return null;
}

test.describe("Result review", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  let runtime: FakeRuntime | undefined;
  let client: ReturnType<typeof createTrpcClient>;
  let credentials: { email: string; password: string };
  let projectId = "";
  let taskId = "";
  let windowTaskId = "";
  let archiveOnlyTaskId = "";
  /** Seeds a running task with a coordinator; Reopen tests make their own sources. */
  let createReopenSource: (label: string, content?: string) => Promise<string> = () =>
    Promise.reject(new Error("beforeAll has not run"));
  let codeCommentsTaskId = "";
  let acceptedCodeTaskId = "";
  let acceptedCodeAgentId = 0;
  let invalidatedTaskId = "";
  let directRejectTaskId = "";
  let designationPendingTaskId = "";
  let designationFailedTaskId = "";
  let designationDesignatedTaskId = "";
  let designationDesignatedBranch = "";
  let mergeRejectedTaskId = "";
  let mergeUnresolvedTaskId = "";
  let invalidatedCoordinatorAgentId = 0;
  let coordinatorAgentId = 0;
  /** The branch the invalidated fixture's Result freezes, and the sha it froze.
   *  The signal below has to name this exact branch, or it contradicts nothing. */
  const invalidatedBranch = "result-invalidated-proof";
  const invalidatedFrozenHead = "d".repeat(40);

  async function taskSnapshotWithResults(selectedTaskId: string) {
    const snapshot = await client.task.snapshot.query({ projectId, taskId: selectedTaskId });
    if (!snapshot) return null;
    const input = {
      projectId,
      taskId: selectedTaskId,
    };
    const [results, actions] = await Promise.all([
      client.task.resultSlice.query(input),
      client.task.actions.query(input),
    ]);
    if (!actions) throw new Error("Task actions are missing");
    return {
      ...snapshot,
      ...results,
      taskState: { ...snapshot.taskState, availableActions: actions.availableActions },
    };
  }

  test.beforeAll(async ({ browser, request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const seed = await seedAuthUserAndOrg(request, {
      email: `pw-result-${unique}@example.com`,
      password: "password12345",
      handle: `pwresult${unique.slice(0, 7)}`,
      organizationHandle: `result-org-${unique}`,
    });
    credentials = { email: seed.email, password: seed.password };
    const context = await browser.newContext();
    const page = await context.newPage();
    await loginViaApi(page, credentials);
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: baseURL() },
    });
    const cookies = await context.cookies();
    client = createTrpcClient(
      baseURL(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `result-${unique}`,
    });
    projectId = project.id;
    const role = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Result coordinator",
      systemPrompt: "Complete the task",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Role creation failed");
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Workflow creation failed");
    runtime = await connectFakeRuntime(client, baseURL(), {
      name: `result-review-${unique}`,
      ackCommands: true,
    });
    const createRunningTask = async (input: {
      slug: string;
      title: string;
      content?: string;
      submitSummary?: string;
    }) => {
      const task = await client.task.create.mutate({
        projectId,
        workflowId: workflow.id,
        slug: input.slug,
        title: input.title,
        content: input.content ?? "Exercise the complete Result review loop.",
        deliverable: "answer",
      });
      const turnIncarnationId = crypto.randomUUID();
      const coordinator = await client.e2e.injectAgent.mutate({
        projectId,
        taskId: task.id,
        roleId: role.id,
        wireName: "coordinator",
        state: "idle",
        runtimeId: runtime?.runtimeId,
        pid: 4242,
        turnIncarnationId,
        seedLifecycle: true,
      });
      await client.e2e.setTaskStatePreset.mutate({
        projectId,
        taskId: task.id,
        preset: "executing",
      });
      runtime?.rememberAgentIdentity(String(coordinator.agentId), {
        executionGeneration: 0,
        spawnIncarnationId: turnIncarnationId,
        turnEpoch: 0,
      });
      await runtime?.sendSignal({
        type: "AgentStateChanged",
        agentId: String(coordinator.agentId),
        state: { newState: "working" },
      });
      if (input.submitSummary) {
        await client.e2e.submitItemlessResult.mutate({
          projectId,
          taskId: task.id,
          coordinatorAgentId: coordinator.agentId,
          commandId: `submit-${input.slug}`,
          summary: input.submitSummary,
        });
      }
      return { taskId: task.id, coordinatorAgentId: coordinator.agentId, turnIncarnationId };
    };
    const primary = await createRunningTask({
      slug: `result-review-${unique.slice(0, 12)}`,
      title: "Review a submitted Result",
      submitSummary: "The first submitted answer is ready for member review.",
    });
    taskId = primary.taskId;
    coordinatorAgentId = primary.coordinatorAgentId;
    const windowTask = await createRunningTask({
      slug: `result-window-${unique.slice(0, 12)}`,
      title: "Windowed inline Result",
      submitSummary: "Windowed Result ready for review.",
    });
    windowTaskId = windowTask.taskId;
    await client.e2e.seedLargeTranscript.mutate({
      projectId,
      taskId: windowTaskId,
      agentId: windowTask.coordinatorAgentId,
      count: 1000,
    });

    directRejectTaskId = (
      await createRunningTask({
        slug: `result-reject-${unique.slice(0, 12)}`,
        title: "Reject a validator-free Result",
        submitSummary: "This validator-free Result can be accepted or rejected directly.",
      })
    ).taskId;
    const createRepositoryPublicationTask = async (
      state: "pending" | "failed" | "designated",
      variant = "",
    ) => {
      const branch = `result-${state}${variant}-${unique.slice(0, 8)}`;
      const seeded = await createRunningTask({
        slug: `result-des-${state.slice(0, 3)}${variant}-${unique.slice(0, 12)}`,
        title: `Designation ${state}`,
      });
      await client.e2e.setTaskAxes.mutate({
        projectId,
        taskId: seeded.taskId,
        deliverable: "code",
      });
      await client.e2e.seedSubmittedRepositoryResult.mutate({
        projectId,
        taskId: seeded.taskId,
        coordinatorAgentId: seeded.coordinatorAgentId,
        summary: `This Result has a ${state} provider designation.`,
        branch,
        headSha:
          state === "pending"
            ? "1".repeat(40)
            : state === "failed"
              ? "2".repeat(40)
              : "3".repeat(40),
        publicationState: state,
      });
      if (state === "designated" && !variant) designationDesignatedBranch = branch;
      return seeded.taskId;
    };
    designationPendingTaskId = await createRepositoryPublicationTask("pending");
    designationFailedTaskId = await createRepositoryPublicationTask("failed");
    designationDesignatedTaskId = await createRepositoryPublicationTask("designated");
    mergeRejectedTaskId = await createRepositoryPublicationTask("designated", "-rej");
    await client.e2e.seedMemberMergeOutcome.mutate({
      projectId,
      taskId: mergeRejectedTaskId,
      outcome: "rejected",
      message: "GitHub refused the merge: the pull request has conflicts with `main`",
    });
    mergeUnresolvedTaskId = await createRepositoryPublicationTask("designated", "-amb");
    await client.e2e.seedMemberMergeOutcome.mutate({
      projectId,
      taskId: mergeUnresolvedTaskId,
      outcome: "ambiguous",
    });
    const direct = await createRunningTask({
      slug: `result-archive-${unique.slice(0, 12)}`,
      title: "Archive without an agent Result",
    });
    archiveOnlyTaskId = direct.taskId;
    createReopenSource = async (label, content) =>
      (
        await createRunningTask({
          slug: `reopen-${label}-${unique.slice(0, 8)}`,
          title: `Reopen ${label}`,
          content,
        })
      ).taskId;
    const acceptedCode = await createRunningTask({
      slug: `result-later-head-${unique.slice(0, 12)}`,
      title: "Accepted later-head Code Result",
    });
    acceptedCodeTaskId = acceptedCode.taskId;
    acceptedCodeAgentId = acceptedCode.coordinatorAgentId;
    await client.e2e.seedAcceptedLaterHeadCodeResult.mutate({
      projectId,
      taskId: acceptedCode.taskId,
      coordinatorAgentId: acceptedCode.coordinatorAgentId,
      summary: "The goal child Code Result merged from a verified later head.",
      branch: "goal-child-result",
      submittedHeadSha: "a".repeat(40),
      acceptedHeadSha: "b".repeat(40),
      mergeSha: "c".repeat(40),
      prNumber: 74,
    });
    const invalidated = await createRunningTask({
      slug: `result-invalidated-${unique.slice(0, 12)}`,
      title: "Invalidated Result TaskViews proof",
    });
    invalidatedTaskId = invalidated.taskId;
    invalidatedCoordinatorAgentId = invalidated.coordinatorAgentId;
    await client.e2e.setTaskAxes.mutate({
      projectId,
      taskId: invalidated.taskId,
      deliverable: "code",
    });
    await client.e2e.seedSubmittedRepositoryResult.mutate({
      projectId,
      taskId: invalidated.taskId,
      coordinatorAgentId: invalidated.coordinatorAgentId,
      summary: "This repository Result is invalidated by a newer worktree fact.",
      branch: invalidatedBranch,
      headSha: invalidatedFrozenHead,
    });
    const codeComments = await createRunningTask({
      slug: `result-diff-${unique.slice(0, 12)}`,
      title: "Code Result comments",
    });
    codeCommentsTaskId = codeComments.taskId;
    const reviewSha = "7".repeat(40);
    await client.e2e.setTaskAxes.mutate({
      projectId,
      taskId: codeComments.taskId,
      deliverable: "code",
    });
    await client.e2e.seedSubmittedRepositoryResult.mutate({
      projectId,
      taskId: codeComments.taskId,
      coordinatorAgentId: codeComments.coordinatorAgentId,
      summary: "Review this Code Result through inline diff comments.",
      branch: "result-comments",
      headSha: reviewSha,
      publicationState: "pending",
    });
    const reviewFiles = [
      {
        path: "result.ts",
        kind: "modified" as const,
        additions: 1,
        deletions: 1,
        diff: "@@ -1 +1 @@\n-const result = 1;\n+const result = 2;\n",
      },
    ];
    await runtime.uploadDiffSnapshot({
      agentId: String(codeComments.coordinatorAgentId),
      generation: 0,
      incarnation: codeComments.turnIncarnationId,
      seq: 1,
      ...diffSnapshotFixture("commit", reviewFiles, reviewSha),
    });
    await client.e2e.injectCommitArtifact.mutate({
      projectId,
      taskId: codeComments.taskId,
      sha: reviewSha,
      branch: "result-comments",
      message: "feat: Code Result comment review",
      changedFiles: reviewFiles,
    });
    await context.close();
  });

  test.afterAll(async () => {
    await runtime?.close();
  });

  test("keeps the Result transcript header separate from status at 390px", async ({
    page,
  }, testInfo) => {
    await openTask(page, credentials, taskId);
    await page.setViewportSize({ width: 390, height: 844 });
    const card = page.getByTestId("result-card").first();
    const header = card.getByRole("button", { name: "Open Result review" });
    const status = card.getByText("Ready for review", { exact: true });
    await expect(header).toBeVisible();
    await expect(status).toBeVisible();
    const [headerBox, statusBox] = await Promise.all([header.boundingBox(), status.boundingBox()]);
    if (!headerBox || !statusBox) throw new Error("Result transcript header boxes missing");
    expect(headerBox.x + headerBox.width).toBeLessThanOrEqual(statusBox.x);
    expect(statusBox.x + statusBox.width).toBeLessThanOrEqual(390);
    await page.screenshot({ path: testInfo.outputPath("result-header-390.png"), fullPage: true });
  });

  test("the Request changes tray sits flat on the Result card, on the summary's edge", async ({
    page,
  }, testInfo) => {
    await openTask(page, credentials, taskId);
    const card = page.getByTestId("result-card").first();
    const tray = card.getByTestId("comment-bar");
    const summary = card.getByText("The first submitted answer is ready for member review.", {
      exact: true,
    });
    const field = card.locator(".comment-surface-note-field");
    await expect(tray).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(summary).toBeVisible();
    const chrome = await tray.evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        background: style.backgroundColor,
        borderTop: style.borderTopWidth,
        padding: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft],
      };
    });
    expect(chrome).toEqual({
      background: "rgba(0, 0, 0, 0)",
      borderTop: "0px",
      padding: ["0px", "0px", "0px", "0px"],
    });
    const [summaryBox, fieldBox] = await Promise.all([summary.boundingBox(), field.boundingBox()]);
    if (!summaryBox || !fieldBox) throw new Error("Result card summary or tray field box missing");
    expect(Math.abs(fieldBox.x - summaryBox.x)).toBeLessThanOrEqual(1);
    await card.screenshot({ path: testInfo.outputPath("result-card-tray.png") });
  });

  test("status line Review result opens the Result drawer", async ({ page }, testInfo) => {
    await openTask(page, credentials, taskId);
    const review = page.getByTestId("result-review-open-primary");
    await expect(review).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(review).toHaveText("Review result");
    await page.screenshot({ path: testInfo.outputPath("status-review-result.png") });
    await review.click();
    const panel = page.getByTestId("result-panel");
    await expect(panel).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(panel.getByTestId("result-decisions")).toBeVisible();
  });

  test("Result action reads recover beside the verdicts and below a Request changes draft", async ({
    page,
  }) => {
    let refuse = true;
    await page.route("**/api/trpc/**", (route) =>
      refuse
        ? rewriteQuery(route, "task.actions", actionReadFailure, { name: "taskId", value: taskId })
        : route.fallback(),
    );

    await openTask(page, credentials, taskId);
    await page.getByTestId("sidebar-result-open").click();
    const panel = page.getByTestId("result-panel");
    const copy = "Result actions could not be loaded.";
    const notice = panel.getByTestId("result-actions-error");
    const retry = notice.getByRole("button", { name: "Retry", exact: true });
    const accept = panel.getByRole("button", { name: "Accept", exact: true });
    const summary = panel.getByRole("region", { name: "Submission" });
    await expect(notice).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByText(copy, { exact: true })).toHaveCount(1);
    await expect(summary).toContainText("The first submitted answer is ready for member review.");
    await expect(accept.and(panel.locator(":enabled"))).toHaveCount(0);
    const [submissionBox, noticeBox] = await Promise.all([
      summary.boundingBox(),
      notice.boundingBox(),
    ]);
    if (!submissionBox || !noticeBox) throw new Error("Missing submission or decision notice");
    expect(noticeBox.y).toBeGreaterThanOrEqual(submissionBox.y + submissionBox.height);

    refuse = false;
    await retry.click();
    await expect(notice).toHaveCount(0);
    await expect(accept).toBeEnabled({ timeout: UI_TIMEOUT });

    const tray = panel.getByTestId("comment-bar");
    const draft = tray.getByRole("textbox", { name: "Requested changes" });
    await draft.click();
    await page.keyboard.insertText("Keep the first line.");
    await draft.press("Shift+Enter");
    await page.keyboard.insertText("Keep the second line, too.");
    await expect(draft.locator("br:not(.ProseMirror-trailingBreak)")).toHaveCount(1);
    await expect(tray.getByTestId("result-request-changes-submit")).toBeEnabled();

    refuse = true;
    await client.e2e.touchTaskActionSources.mutate({
      projectId,
      taskId,
      source: "result_attempt_publications",
    });
    const decisions = tray.locator(".comment-bar-decisions");
    const refreshNotice = decisions.getByTestId("result-actions-error");
    await expect(refreshNotice).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByText(copy, { exact: true })).toHaveCount(1);
    const [draftBox, refreshBox] = await Promise.all([
      draft.boundingBox(),
      refreshNotice.boundingBox(),
    ]);
    if (!draftBox || !refreshBox) throw new Error("Missing Result draft or decision notice");
    expect(refreshBox.y).toBeGreaterThanOrEqual(draftBox.y + draftBox.height);

    refuse = false;
    await decisions.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(notice).toHaveCount(0);
    await expect(accept).toBeEnabled({ timeout: UI_TIMEOUT });
    await expect(draft).toContainText("Keep the first line.");
    await expect(draft).toContainText("Keep the second line, too.");
  });

  test("a waiting merge has its own disabled decision beside usable Accept", async ({ page }) => {
    const current = (await taskSnapshotWithResults(taskId))?.currentResult;
    if (!current) throw new Error("Missing current Result");
    const issue = "Document application did not start — retry acceptance.";
    // Keep the real Accept action. Only the read model's merge/publication and
    // document-application notices vary in this presentation test.
    await page.route("**/api/trpc/**", (route) =>
      rewriteQuery(
        route,
        "project.getResultView",
        (entry) => {
          const result = entry.result as { data: { json: typeof current } };
          const view = result.data.json;
          return {
            ...entry,
            result: {
              ...result,
              data: {
                ...result.data,
                json: {
                  ...view,
                  memberMergeAwaitsPublication: "pending",
                  attempts: view.attempts.map((attempt) =>
                    attempt.id === view.currentAttemptId
                      ? { ...attempt, documentApplicationIssue: issue }
                      : attempt,
                  ),
                },
              },
            },
          };
        },
        { name: "resultId", value: current.id },
      ),
    );
    await openTask(page, credentials, taskId);
    await page.getByTestId("sidebar-result-open").click();
    const panel = page.getByTestId("result-panel");
    const row = panel.locator(".comment-bar-decisions");
    const accept = row.getByRole("button", { name: "Accept", exact: true });
    const waiting = row.getByTestId("result-accept-and-merge-blocked");
    const hint = row.getByRole("group", { name: "Accept and merge", exact: true });
    const reason =
      "Accept and merge becomes available once this Result's pull request is published.";
    await expect(waiting).toBeDisabled({ timeout: UI_TIMEOUT });
    await expect(accept).toBeEnabled();
    await expect(hint).toHaveAccessibleDescription(reason);
    const [waitingBox, acceptBox] = await Promise.all([
      waiting.boundingBox(),
      accept.boundingBox(),
    ]);
    if (!waitingBox || !acceptBox) throw new Error("Missing waiting or usable Result decision");
    expect(waitingBox.x + waitingBox.width).toBeLessThanOrEqual(acceptBox.x);
    await expect(page.getByText(reason, { exact: true })).toHaveCount(1);
    await expect(row.getByTestId("result-document-application-issue")).toHaveText(issue);
    await expect(page.getByText(issue, { exact: true })).toHaveCount(1);
    await hint.hover();
    await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(reason);
  });

  test("status line Review result shares the status label's axis below the last transcript row", async ({
    page,
  }) => {
    // A transcript that fills the viewport, read at its tail: with a short one
    // `mt-auto` parks the status line far below the last row and hides any
    // overlap with it.
    await openTask(page, credentials, windowTaskId);
    await expect(page.getByRole("heading", { name: "Step 998", exact: true })).toBeVisible();
    await expect(page.getByTestId("task-sync-status")).toHaveCount(0);
    const review = page.getByTestId("result-review-open-primary");
    await expect(review).toBeVisible({ timeout: UI_TIMEOUT });
    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    await viewport.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const read = () =>
      page.evaluate(() => {
        const firstRow = document.querySelector(
          '[data-testid="agent-status-line"]',
        )?.firstElementChild;
        const split = document
          .querySelector('[data-testid="result-review-open-primary"]')
          ?.closest('[role="group"]');
        const rows = document.querySelectorAll('.chat-transcript-scroll [role="listitem"]');
        const last = rows.item(rows.length - 1);
        if (!firstRow || !split || rows.length === 0) throw new Error("Status row parts missing");
        const row = firstRow.getBoundingClientRect();
        const group = split.getBoundingClientRect();
        // The row wrapper's `pb-3` is the list's item gap, not the row's content.
        const lastContentBottom =
          last.getBoundingClientRect().bottom - parseFloat(getComputedStyle(last).paddingBottom);
        return {
          rowMid: (row.top + row.bottom) / 2,
          splitMid: (group.top + group.bottom) / 2,
          gap: group.top - lastContentBottom,
        };
      });
    await expect
      .poll(async () => {
        const geometry = await read();
        return Math.abs(geometry.splitMid - geometry.rowMid);
      })
      .toBeLessThanOrEqual(1);
    expect((await read()).gap).toBeGreaterThanOrEqual(8 - 0.5);
  });

  test("windowed inline feedback retains its draft and pending upload while offscreen", async ({
    page,
  }) => {
    await openTask(page, credentials, windowTaskId);
    // The Result projects before the seeded WS backlog finishes moving its row.
    await expect(page.getByRole("heading", { name: "Step 998", exact: true })).toBeVisible();
    await expect(page.getByTestId("task-sync-status")).toHaveCount(0);
    const card = page
      .getByTestId("result-card")
      .filter({ hasText: "Windowed Result ready for review." });
    const feedback = card.getByRole("textbox", { name: "Requested changes" });
    await expect(card.locator(".comment-surface-note")).toHaveCount(1);
    await expect(feedback).toHaveAttribute("contenteditable", "true");
    await feedback.click();
    await page.keyboard.insertText("Keep this inline feedback draft.");
    await expect(card.getByTestId("result-request-changes-submit")).toBeEnabled();
    let release: () => void = () => undefined;
    let started: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const uploading = new Promise<void>((resolve) => {
      started = resolve;
    });
    await page.route("**/api/upload", async (route) => {
      started();
      await gate;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "9bad2715-779e-4146-a19c-54051f0b1111",
          filename: "window-evidence.txt",
        }),
      });
    });
    try {
      const [picker] = await Promise.all([
        page.waitForEvent("filechooser"),
        card.getByRole("button", { name: "Attach files", exact: true }).click(),
      ]);
      await picker.setFiles({
        name: "window-evidence.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Evidence"),
      });
      await uploading;
      const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
      await viewport.focus();
      await viewport.evaluate((element) => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000, bubbles: true }));
        element.scrollTop = 0;
      });
      await expect(feedback).toBeAttached();
      await expect(feedback).toContainText("Keep this inline feedback draft.");
      release();
      await expect(card).toHaveCount(0);
      await viewport.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await expect(feedback).toBeVisible();
      await expect(feedback).toContainText("Keep this inline feedback draft.");
      await expect(feedback).toContainText("window-evidence.txt");
      await viewport.focus();
      await viewport.evaluate((element) => {
        element.scrollTop = 0;
      });
      await expect(card).toHaveCount(0);
    } finally {
      release();
    }
  });

  test("windowed supporting evidence keeps its viewer open across scrolling", async ({ page }) => {
    await client.e2e.seedLargeTranscript.mutate({
      projectId,
      taskId: acceptedCodeTaskId,
      agentId: acceptedCodeAgentId,
      count: 1000,
    });
    await openTask(page, credentials, acceptedCodeTaskId);
    await expect(page.getByRole("heading", { name: "Step 998", exact: true })).toBeVisible();
    await expect(page.getByTestId("task-sync-status")).toHaveCount(0);
    const card = page.getByTestId("result-card").filter({
      hasText: "The goal child Code Result merged from a verified later head.",
    });
    await card.getByTestId("result-items-more").click();
    await card
      .getByTestId("result-item-artifact")
      .filter({ hasText: "Supporting validation notes" })
      .click();
    const viewer = page.getByRole("dialog", { name: "Supporting validation notes" });
    await expect(viewer).toContainText("This artifact is a file.");
    const viewport = page.locator('.chat-transcript-scroll [data-slot="scroll-area-viewport"]');
    await viewport.evaluate((element) => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000, bubbles: true }));
      element.scrollTop = 0;
    });
    await expect(viewer).toBeVisible();
    await expect(card).toBeAttached();
    await viewer.getByRole("button", { name: "Close" }).click();
    await viewport.focus();
    await expect(card).toHaveCount(0);
    await viewport.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(card.getByText("Supporting validation notes").first()).toBeVisible();
  });

  test("requests changes once, rejects a stale action, accepts the resubmission, and renders at narrow width", async ({
    page,
  }, testInfo) => {
    const activeRuntime = runtime;
    if (!activeRuntime) throw new Error("Fake runtime missing");
    await openTask(page, credentials, taskId);
    const openReview = page.getByRole("button", { name: "Open Result review" });
    const drawer = page.getByRole("dialog", { name: "Result" });
    await openReview.click();
    const panel = page.getByTestId("result-panel");
    await expect(panel).toBeVisible({ timeout: UI_TIMEOUT });
    // The drawer is the review surface now: Escape closes it, and the
    // submission card's own header reopens it.
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await openReview.click();
    await expect(
      panel.getByText("The first submitted answer is ready for member review."),
    ).toBeVisible();
    await expect(panel.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
    // Accept in the review surface is the only way to decide the Result: neither
    // the sidebar footer nor the panel offers a Complete control. Counted off the
    // testid because the open drawer is modal — it `aria-hidden`s the page behind
    // it, so a role query finds nothing out there at all.
    await expect(page.getByTestId("sidebar-complete-task")).toHaveCount(0);
    await expect(panel.getByRole("button", { name: /Complete/ })).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath("result-review-current-attempt-accept-desktop.png"),
      fullPage: true,
    });

    const firstSnapshot = await taskSnapshotWithResults(taskId);
    const firstResult = firstSnapshot?.currentResult;
    const firstAttempt = firstResult?.attempts.at(-1);
    const firstAction = firstSnapshot?.taskState.availableActions.find(
      (action) => action.kind === "accept_deliverable",
    );
    if (!firstResult || !firstAttempt || !firstAction) throw new Error("Review identity missing");

    const commandBaseline = activeRuntime.commands().length;
    const feedback = panel.getByRole("textbox", { name: "Requested changes" });
    await expect(feedback).not.toBeFocused();
    await expect(feedback).toHaveAttribute("aria-required", "true");
    await expect(
      feedback.locator("xpath=ancestor::*[contains(@class, 'comment-surface-note')]").first(),
    ).toBeVisible();
    await expect(feedback).toHaveCSS("min-height", "22px");
    await expect(feedback).toHaveCSS("max-height", "176px");
    const singleRow = await feedback.boundingBox();
    if (!singleRow) throw new Error("Requested changes field missing");
    await expect(panel.getByTestId("result-request-changes-submit")).toBeDisabled();
    await feedback.fill(
      Array.from({ length: 12 }, (_, index) => `Change ${String(index + 1)}`).join("\n"),
    );
    await expect
      .poll(async () => (await feedback.boundingBox())?.height ?? 0)
      .toBeGreaterThan(singleRow.height);
    const expandedFeedback = await feedback.boundingBox();
    if (!expandedFeedback) throw new Error("Expanded Requested changes field missing");
    expect(expandedFeedback.height).toBeLessThanOrEqual(176);
    let ambiguousCommandId: string | null = null;
    await page.route("**/api/trpc/**", async (route) => {
      const request = route.request();
      if (request.method() === "POST" && request.url().includes("task.submitReviewComments")) {
        ambiguousCommandId = findCommandId(request.postDataJSON() as JsonPayload);
        await route.abort("connectionfailed");
        return;
      }
      await route.continue();
    });
    await feedback.fill("Please tighten the answer and resubmit.");
    await feedback.press("ControlOrMeta+Enter");
    // A request that dies on the wire has an unknown outcome. The command outbox
    // keeps it, shows it as pending with a way to stop retrying, and retries it
    // on its own with the same command id. Nothing raises an error toast.
    const pending = localCommandRow(page, "submitReviewComments");
    await expect(pending).toContainText("Please tighten the answer and resubmit.", {
      timeout: UI_TIMEOUT,
    });
    await expect(pending.getByRole("button", { name: "Stop retrying this message" })).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(drawer).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    await expectTranscriptTail(pending);
    await expectNoCommandNotices(page);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
    expect(ambiguousCommandId).not.toBeNull();
    const retryRequest = page.waitForRequest(
      (request) =>
        request.method() === "POST" && request.url().includes("task.submitReviewComments"),
      { timeout: UI_TIMEOUT },
    );
    await unroute(page, "**/api/trpc/**");
    const retriedCommandId = findCommandId((await retryRequest).postDataJSON() as JsonPayload);
    expect(retriedCommandId).toBe(ambiguousCommandId);
    // Confirmed evidence replaces the local row once.
    await expect(drawer).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect
      .poll(
        async () => (await taskSnapshotWithResults(taskId))?.currentResult?.attempts.at(-1)?.state,
        {
          timeout: UI_TIMEOUT,
        },
      )
      .toBe("changes_requested");
    await expect(pending).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect(page.getByTestId("transcript-user-act-result-changes-requested")).toHaveCount(1);
    await expectNoCommandNotices(page);
    await expect(page.getByText("Failed to fetch", { exact: true })).toBeHidden({
      timeout: UI_TIMEOUT,
    });
    await expect(page.locator(".cn-toast")).toHaveCount(0, { timeout: UI_TIMEOUT });
    await page.screenshot({
      path: testInfo.outputPath("result-review-changes-requested-desktop.png"),
      fullPage: true,
    });
    const delivered = await activeRuntime.waitForCommand(
      (command): command is Extract<typeof command, { type: "SendInput" }> =>
        command.type === "SendInput" && command.agentId === String(coordinatorAgentId),
      { after: commandBaseline, timeoutMs: UI_TIMEOUT },
    );
    expect(delivered.text).toContain("Please tighten the answer and resubmit.");
    expect(
      activeRuntime
        .commands()
        .slice(commandBaseline)
        .filter(
          ({ command }) =>
            command.type === "SendInput" && command.agentId === String(coordinatorAgentId),
        ),
    ).toHaveLength(1);

    const afterChanges = await taskSnapshotWithResults(taskId);
    await client.e2e.submitItemlessResult.mutate({
      projectId,
      taskId,
      coordinatorAgentId,
      commandId: "browser-result-attempt-2",
      summary: "The revised answer addresses the requested changes.",
    });
    const secondSnapshot = await taskSnapshotWithResults(taskId);
    const secondResult = secondSnapshot?.currentResult;
    const secondAttempt = secondResult?.attempts.at(-1);
    if (!secondResult || !secondAttempt) throw new Error("Resubmitted Result missing");
    expect(secondAttempt.number).toBe(2);
    // Attempt 1's submission card still opens the drawer on attempt 1. The
    // resubmission is its own card in the transcript, and opening THAT is what
    // brings the drawer forward.
    await page
      .getByTestId("result-card")
      .filter({ hasText: "The first submitted answer is ready for member review." })
      .getByRole("button", { name: "Open Result review" })
      .click();
    await expect(
      panel.getByText("The first submitted answer is ready for member review."),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await page
      .getByTestId("result-card")
      .filter({ hasText: "The revised answer addresses the requested changes." })
      .getByRole("button", { name: "Open Result review" })
      .click();
    await expect(panel).toContainText("The revised answer addresses the requested changes.", {
      timeout: UI_TIMEOUT,
    });

    await expect(
      client.task.reviewResult.mutate({
        projectId,
        taskId,
        resultId: firstResult.id,
        attemptId: firstAttempt.id,
        commandId: "stale-browser-result-review",
        decision: "accept",
        action: firstAction,
      }),
    ).rejects.toThrow(/stale|rendered task state/i);

    // The attempt switcher belongs to the top Result surface across viewport changes.
    const switcher = page.getByTestId("result-attempt-switcher");
    await expect(switcher).toHaveText(/Attempt 2 of 2/);
    await switcher.click();
    await page.getByTestId("result-attempt-1").click();
    await expect(switcher).toHaveText(/Attempt 1 of 2/);
    await expect(drawer.getByText("Changes requested", { exact: true }).first()).toBeVisible();
    await expect(panel.getByText("Please tighten the answer and resubmit.")).toBeVisible();
    await expect(panel.getByTestId("result-code-review")).toHaveCount(0);
    const history = panel.getByRole("region", { name: "Result review history" });
    const historyGap = await history.evaluate((element) => {
      const previous = element.previousElementSibling;
      if (!previous) throw new Error("Result history has no preceding content");
      return element.getBoundingClientRect().top - previous.getBoundingClientRect().bottom;
    });
    expect(historyGap).toBeLessThanOrEqual(44);
    const reviewEntry = panel.getByTestId("result-review-entry");
    await expect(reviewEntry).toContainText("requested changes");
    // A browser decision names no ingress: the app is where decisions come from.
    await expect(reviewEntry).not.toContainText("via");

    // Narrow rendering: the drawer holds its own at 390 and the page grows no
    // sideways scrollbar under it. Narrowing closes the docked task panel, so
    // the open review drawer stays the top surface.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(drawer).toBeVisible();
    await expect(page.locator('[data-slot="mobile-drawer"]')).toHaveCount(0);
    await expect(page.getByTestId("result-panel")).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    await page.screenshot({
      path: testInfo.outputPath("result-review-itemless-mobile.png"),
      fullPage: true,
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    await switcher.click();
    await page.getByTestId("result-attempt-2").click();
    await expect(switcher).toHaveText(/Attempt 2 of 2/);
    const reviewRequest = page.waitForRequest(
      (request) => request.method() === "POST" && request.url().includes("task.reviewResult"),
    );
    await expect(panel.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("result-review-current-attempt-accept-desktop-2.png"),
      fullPage: true,
    });
    await panel.getByRole("button", { name: "Accept", exact: true }).click();
    const committedRequest = await reviewRequest;
    await expect
      .poll(async () => (await client.task.snapshot.query({ projectId, taskId }))?.taskState.phase)
      .toBe("closed");
    const closed = await taskSnapshotWithResults(taskId);
    expect(closed?.taskState.phase).toBe("closed");
    expect(closed?.winningAcceptedResult?.id).toBe(secondResult.id);
    expect(afterChanges?.currentResult?.attempts.at(-1)?.state).toBe("changes_requested");
    const committedBody = committedRequest.postDataJSON() as JsonPayload;
    // The browser accepted the RESUBMISSION, not the attempt it was reading
    // before that landed.
    expect(JSON.stringify(committedBody)).toContain(secondAttempt.id);
    expect(findCommandId(committedBody)).not.toBeNull();
    // The acceptance is recorded once, by this user, through the browser.
    const accepted = closed?.winningAcceptedResult?.attempts.at(-1);
    expect(
      accepted?.reviews
        .filter((entry) => entry.ingress === "browser")
        .map((entry) => entry.decision).length,
    ).toBe(1);
  });

  test("renders direct reject and designation states at both widths", async ({
    page,
  }, testInfo) => {
    const failures: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") failures.push(`console: ${message.text()}`);
    });
    page.on("pageerror", (error) => failures.push(`pageerror: ${error.message}`));
    page.on("requestfailed", (request) => {
      if (request.failure()?.errorText === "net::ERR_ABORTED") return;
      failures.push(`requestfailed: ${request.method()} ${request.url()}`);
    });
    page.on("response", (response) => {
      if (response.status() >= 400) {
        failures.push(`response: ${String(response.status())} ${response.url()}`);
      }
    });

    const openResult = async (targetTaskId: string) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await openTask(page, credentials, targetTaskId);
      const trigger = page
        .getByTestId("sidebar-result-open")
        .or(page.getByRole("button", { name: "Open Result review" }));
      await trigger.first().click();
      await expect(page.getByTestId("result-panel")).toBeVisible({ timeout: UI_TIMEOUT });
      return page.getByTestId("result-panel");
    };
    const captureBoth = async (name: string) => {
      await page.screenshot({
        path: testInfo.outputPath(`${name}-desktop.png`),
        fullPage: true,
      });
      await page.setViewportSize({ width: 390, height: 844 });
      // The result drawer rides above the task panel at phone width; both
      // stay open, and the page must not grow a sideways scrollbar under
      // either surface.
      await expect(page.getByRole("dialog", { name: "Result" })).toBeVisible();
      await expect(page.getByTestId("result-panel")).toBeVisible();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      await page.screenshot({
        path: testInfo.outputPath(`${name}-narrow.png`),
        fullPage: true,
      });
    };

    const resultDrawer = page.getByRole("dialog", { name: "Result" });
    const publicationPending = "Pull request creation is in progress.";
    const expectPublicationHint = async (panel: Locator, reason: string) => {
      const card = page.getByTestId("task-chat-view").getByTestId("result-card");
      for (const surface of [panel, card]) {
        await expect(surface.getByText(reason, { exact: true })).toHaveCount(1);
        const hint = surface.getByRole("group", {
          name: "Accept",
          exact: true,
          includeHidden: true,
        });
        await expect(
          hint.getByRole("button", { name: "Accept", exact: true, includeHidden: true }),
        ).toBeDisabled();
        const copy = hint.getByTestId("result-accept-awaits-publication");
        await expect(copy).toHaveText(reason);
        const descriptionId = await copy.getAttribute("id");
        expect(descriptionId).toBeTruthy();
        await expect(hint).toHaveAttribute("aria-describedby", descriptionId ?? "");
        await expect(copy).toHaveClass(/\bsr-only\b/);
      }
      await expect(page.getByText(reason, { exact: true })).toHaveCount(2);
      const trigger = panel.getByRole("group", { name: "Accept", exact: true });
      await expect(trigger).toHaveAccessibleDescription(reason);
      await trigger.hover();
      const tooltip = page.locator('[data-slot="tooltip-content"][data-open]');
      await expect(tooltip).toBeVisible();
      await expect(tooltip).toHaveText(reason);
      await page.mouse.move(0, 0);
    };

    // A task that does not publish says nothing about publication: there is no
    // "Designation: not applicable" line to find, and its absence IS the
    // assertion.
    let panel = await openResult(directRejectTaskId);
    await expect(panel).not.toContainText("Pull request");
    await expect(panel.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
    await expect(panel.getByTestId("result-request-changes-submit")).toBeVisible();
    await captureBoth("result-review-direct-reject");
    // At phone width the tray's longest verb keeps its label: it wraps under
    // the Requested changes field rather than hiding or clipping.
    const requestChanges = panel.getByTestId("result-request-changes-submit");
    await expect(requestChanges).toHaveText(/^Request changes/);
    for (const control of [requestChanges, panel.getByLabel("Requested changes")]) {
      await expect
        .poll(async () => {
          const [box, frame] = await Promise.all([
            control.boundingBox(),
            resultDrawer.boundingBox(),
          ]);
          return (
            box !== null &&
            frame !== null &&
            box.x >= frame.x &&
            box.x + box.width <= frame.x + frame.width + 1
          );
        })
        .toBe(true);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await panel.getByLabel("Requested changes").fill("Reject this exact attempt.");
    await panel.getByTestId("result-request-changes-submit").click();
    await expect(resultDrawer).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect
      .poll(
        async () =>
          (await taskSnapshotWithResults(directRejectTaskId))?.currentResult?.attempts.at(-1)
            ?.state,
        { timeout: UI_TIMEOUT },
      )
      .toBe("changes_requested");

    // Designating the pull request unlocks Accept.
    panel = await openResult(designationPendingTaskId);
    await expect(panel.getByText(publicationPending)).toBeVisible();
    const pendingReason = "Accept becomes available once this Result's pull request is published.";
    await expectPublicationHint(panel, pendingReason);
    await expect(panel.getByTestId("result-accept-chevron")).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Retry publication" })).toHaveCount(0);
    await captureBoth("result-review-designation-pending");

    panel = await openResult(designationFailedTaskId);
    await expect(panel.getByText("Pull request failed")).toBeVisible();
    await expect(panel.getByText("The provider rejected this designation.")).toBeVisible();
    const failedReason =
      "Accept needs this Result's pull request; it becomes available once publication succeeds.";
    await expectPublicationHint(panel, failedReason);
    await expect(panel.getByTestId("result-accept-chevron")).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Retry publication" })).toBeVisible();
    await captureBoth("result-review-designation-failed");
    await page.setViewportSize({ width: 1280, height: 900 });
    await panel.getByRole("button", { name: "Retry publication" }).click();
    await expect(page.locator("[data-sonner-toast]")).toContainText("Publication retry queued");
    try {
      await expect(panel.getByText(publicationPending)).toBeVisible({ timeout: UI_TIMEOUT });
    } catch (error) {
      const slice = await client.task.resultSlice.query({
        projectId,
        taskId: designationFailedTaskId,
      });
      const current = slice.currentResult;
      console.error(
        "Publication retry diagnostic",
        await panel.innerText(),
        JSON.stringify(slice),
        JSON.stringify(
          current
            ? await client.project.getResultView.query({ projectId, resultId: current.id })
            : null,
        ),
      );
      throw error;
    }

    panel = await openResult(designationDesignatedTaskId);
    await expect(panel.getByTestId("result-accept-awaits-publication")).toHaveCount(0);
    await expect(panel.getByTestId("result-accept-blocked")).toHaveCount(0);
    // The designated pull request is the code item's own link and number; no
    // second block restates the branch and head beside it.
    const codeItem = panel.getByTestId("result-item-repository_snapshot");
    await expect(codeItem).toHaveAttribute("href", /\/pull\/75$/);
    await expect(codeItem).toContainText(`${"3".repeat(9)} · PR #75`);
    await expect(
      panel.getByText(`${designationDesignatedBranch} at ${"3".repeat(40)}`),
    ).toHaveCount(0);
    await expect(panel.getByTestId("result-accept-and-merge-primary")).toBeVisible();
    await expect(panel.getByRole("button", { name: "Retry publication" })).toHaveCount(0);
    // Accept and merge is the default once the pull request is designated;
    // plain Accept is its variant, behind the chevron.
    await panel.getByTestId("result-accept-and-merge-chevron").click();
    await expect(page.getByTestId("result-accept")).toBeVisible();
    // Off the split first: hovering it deepens both segments' fill. The menu
    // is painted with the segments' resting fill (`--cover-rest`, under its
    // cut outline), the same fill the primary wears.
    await page.mouse.move(0, 0);
    const fills = await page.evaluate(() => {
      const element = (selector: string) => {
        const found = document.querySelector<HTMLElement>(selector);
        if (!found) throw new Error(`${selector} missing`);
        return found;
      };
      return {
        button: getComputedStyle(element('[data-testid="result-accept-and-merge-primary"]'))
          .backgroundColor,
        menu: element('[data-slot="dropdown-menu-content"]').style.getPropertyValue("--cover-rest"),
      };
    });
    expect(fills.menu).toBe(fills.button);
    await panel.getByTestId("result-accept-and-merge-chevron").click();
    await expect(page.getByTestId("result-accept")).toHaveCount(0);
    // Opening by mouse leaves the native highlight empty. Once the keyboard
    // highlights a row, moving within the chevron must not mask that row.
    const chevron = panel.getByTestId("result-accept-and-merge-chevron");
    await chevron.click();
    const menu = page.locator('[data-slot="dropdown-menu-content"]');
    await expect(page.getByTestId("result-accept")).toBeVisible();
    await expect(menu.locator("[data-highlighted]")).toHaveCount(0);
    await page.keyboard.press("ArrowDown");
    const firstItem = menu.locator('[data-slot="dropdown-menu-item"]').first();
    const itemFill = () =>
      firstItem.evaluate((element) => ({
        highlighted: element.hasAttribute("data-highlighted"),
        fill: getComputedStyle(element).backgroundColor,
      }));
    await expect.poll(itemFill).toEqual({
      highlighted: true,
      fill: expect.not.stringMatching(/^(transparent|rgba\(0, 0, 0, 0\))$/),
    });
    const chevronBox = await chevron.boundingBox();
    if (!chevronBox) throw new Error("chevron has no box");
    await page.mouse.move(
      chevronBox.x + chevronBox.width / 2 + 2,
      chevronBox.y + chevronBox.height / 2 + 2,
    );
    await expect.poll(itemFill).toEqual({
      highlighted: true,
      fill: expect.not.stringMatching(/^(transparent|rgba\(0, 0, 0, 0\))$/),
    });
    await page.keyboard.press("Escape");
    await expect(firstItem).toHaveCount(0);
    await expect(chevron).toBeFocused();
    // A keyboard-opened highlight also survives a pointer move onto the
    // chevron.
    await page.mouse.move(0, 0);
    await page.keyboard.press("Enter");
    const highlighted = menu.locator("[data-highlighted]");
    await expect(highlighted).toHaveCount(1);
    const highlightFill = () =>
      highlighted.evaluate((element) => getComputedStyle(element).backgroundColor);
    await expect.poll(highlightFill).not.toMatch(/^(transparent|rgba\(0, 0, 0, 0\))$/);
    await page.mouse.move(
      chevronBox.x + chevronBox.width / 2,
      chevronBox.y + chevronBox.height / 2,
    );
    await expect.poll(highlightFill).not.toMatch(/^(transparent|rgba\(0, 0, 0, 0\))$/);
    await page.keyboard.press("Escape");
    await expect(firstItem).toHaveCount(0);
    await expect(chevron).toBeFocused();
    await captureBoth("result-review-designation-designated");

    expect(failures).toEqual([]);
  });

  test("shows a refused merge with its reason and an unconfirmed merge as unknown", async ({
    page,
  }) => {
    const openResult = async (targetTaskId: string) => {
      await openTask(page, credentials, targetTaskId);
      const trigger = page
        .getByTestId("sidebar-result-open")
        .or(page.getByRole("button", { name: "Open Result review" }));
      await trigger.first().click();
      await expect(page.getByTestId("result-panel")).toBeVisible({ timeout: UI_TIMEOUT });
      return page.getByTestId("result-panel");
    };

    let panel = await openResult(mergeRejectedTaskId);
    const rejected = panel.getByTestId("result-merge-rejected");
    await expect(rejected).toHaveText(
      "GitHub refused the merge: the pull request has conflicts with main",
    );
    await expect(rejected.locator("code")).toHaveText("main");
    await expectNoCommandNotices(page);
    // The refusal leaves the attempt open: Accept and merge can run again.
    const merge = panel.getByTestId("result-accept-and-merge-primary");
    await expect(merge).toBeEnabled();
    await expect(
      panel.locator(".comment-bar-decisions").getByTestId("result-merge-rejected"),
    ).toBeVisible();
    await expect(panel.getByTestId("result-merge-rejected")).toHaveCount(1);
    const [alertBox, mergeBox] = await Promise.all([rejected.boundingBox(), merge.boundingBox()]);
    if (!alertBox || !mergeBox) throw new Error("Missing merge decision row");
    expect(alertBox.x).toBeLessThan(mergeBox.x);

    panel = await openResult(mergeUnresolvedTaskId);
    // The merge's outcome is still open: the decisions stay mounted and inert.
    await expect(panel.getByTestId("result-decisions")).toBeVisible();
    await expect(panel.getByTestId("result-accept-and-merge-primary")).toBeDisabled();
    await expect(
      panel.getByTestId("result-accept-and-merge-primary").getByRole("status", { name: "Loading" }),
    ).toHaveCount(1);
    await expectNoCommandNotices(page);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    const resultSlice = await client.task.resultSlice.query({
      projectId,
      taskId: mergeUnresolvedTaskId,
    });
    const commandId = resultSlice.currentResult?.mergeIssue?.commandId;
    if (!commandId) throw new Error("Unresolved Result command identity missing");
    const merging = page.getByTestId("transcript-user-act-result-merging");
    await expect(merging).toHaveCount(1, { timeout: UI_TIMEOUT });
    await expect(merging).toHaveAttribute("data-command-id", commandId);
    await expect(merging).toContainText("outcome unknown");
    await expectNoCommandNotices(page);
  });

  test("applies one entity frame and retires the attempt without console errors", async ({
    page,
  }, testInfo) => {
    const activeRuntime = runtime;
    if (!activeRuntime) throw new Error("Fake runtime missing");
    const failures: string[] = [];
    const entityFrames: {
      fromVersion: number | null;
      toVersion: number;
      entity: Record<string, JsonPayload> | null;
      lazySlices: string[];
      actions: string[];
    }[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") failures.push(`console: ${message.text()}`);
    });
    page.on("pageerror", (error) => failures.push(`pageerror: ${error.message}`));
    page.on("response", (response) => {
      if (response.status() >= 400) {
        failures.push(`response: ${String(response.status())} ${response.url()}`);
      }
    });
    page.on("websocket", (socket) => {
      if (!/\/ws\/user(?:\?|$)/.test(socket.url())) return;
      socket.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string") return;
        try {
          const frame = JSON.parse(payload) as {
            type?: string;
            taskId?: string;
            fromVersion?: number | null;
            toVersion?: number;
            entity?: Record<string, JsonPayload> | null;
            lazySlices?: string[];
            actions?: string[];
          };
          if (
            frame.type !== "TaskEntityChanged" ||
            frame.taskId !== invalidatedTaskId ||
            typeof frame.toVersion !== "number" ||
            !Array.isArray(frame.lazySlices) ||
            !Array.isArray(frame.actions)
          ) {
            return;
          }
          entityFrames.push({
            fromVersion: frame.fromVersion ?? null,
            toVersion: frame.toVersion,
            entity: frame.entity ?? null,
            lazySlices: frame.lazySlices,
            actions: frame.actions,
          });
        } catch {
          return;
        }
      });
    });

    await openTask(page, credentials, invalidatedTaskId);
    // Clicks the row at its icon: the whole Result row opens the Result.
    const resultRow = page.getByTestId("sidebar-result-row");
    const rowBox = await resultRow.boundingBox({ timeout: UI_TIMEOUT });
    if (!rowBox) throw new Error("Result row geometry missing");
    await resultRow.click({ position: { x: 16, y: rowBox.height / 2 } });
    const panel = page.getByTestId("result-panel");
    const drawer = page.getByRole("dialog", { name: "Result" });
    await expect(panel).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(drawer.getByText("Ready for review", { exact: true })).toBeVisible();
    const baseline = await client.task.entity.query({ projectId, id: invalidatedTaskId });
    if (!baseline) throw new Error("Invalidation fixture snapshot missing");
    const baselineVersion = baseline.version;
    if (baselineVersion === null) throw new Error("Invalidation fixture has no entity version");
    page.on("requestfailed", (request) => {
      if (request.failure()?.errorText === "net::ERR_ABORTED") return;
      failures.push(`requestfailed: ${request.method()} ${request.url()}`);
    });

    // What contradicts a frozen Result is the BRANCH REF, not a dirty
    // worktree: `dirty` is deliberately not consulted, because uncommitted
    // work does not change the sha the attempt froze. So the signal names the
    // attempt's own branch at a sha it never submitted.
    await activeRuntime.sendSignal({
      type: "WorktreeChanged",
      agentId: String(invalidatedCoordinatorAgentId),
      dirty: true,
      changedFiles: [{ path: "src/newer.ts", kind: "modified", additions: 1, deletions: 1 }],
      uncommittedOnly: true,
      assignedBranch: invalidatedBranch,
      assignedBranchHead: "e".repeat(40),
    });

    await expect
      .poll(async () => {
        const snapshot = await taskSnapshotWithResults(invalidatedTaskId);
        return snapshot?.currentResult?.attempts.at(-1)?.state;
      })
      .toBe("invalidated");

    // An invalidated attempt reads as "Retired" in the chip both surfaces
    // share: the reader is told it is out of play, not which of the two ways
    // it left.
    await expect(drawer.getByText("Retired", { exact: true })).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    // The invalidation is one frame. Its notice to the coordinator is a later,
    // separate write that only flips `agentInputPending`, and may or may not
    // have landed by now; any other frame is a stray.
    const afterBaseline = () => entityFrames.filter((frame) => frame.toVersion > baselineVersion);
    const isAgentInputOnly = (frame: (typeof entityFrames)[number]) =>
      frame.lazySlices.length === 0 &&
      frame.actions.length === 0 &&
      Object.keys(frame.entity ?? {}).every((key) => key === "agentInputPending");
    await expect
      .poll(() => afterBaseline().filter((frame) => !isAgentInputOnly(frame)))
      .toHaveLength(1);
    const change = afterBaseline().find((frame) => !isAgentInputOnly(frame));
    expect(change).toMatchObject({
      fromVersion: baselineVersion,
      entity: {
        phase: "execute",
        assessMode: "none",
        reviewTargetId: null,
      },
    });
    expect(change?.lazySlices).toContain("results");
    expect(change?.actions).toContain("task.actions");
    const afterEntity = await client.task.entity.query({ projectId, id: invalidatedTaskId });
    expect(change?.entity?.phaseChangedAt).toBe(afterEntity?.phaseChangedAt.toISOString());
    const after = await taskSnapshotWithResults(invalidatedTaskId);
    expect(after?.currentResult?.attempts.at(-1)?.state).toBe("invalidated");
    await page.screenshot({
      path: testInfo.outputPath("result-review-invalidated-entity-frame.png"),
      fullPage: true,
    });
    expect(failures).toEqual([]);
  });

  test("finite work without a submitted attempt can only be archived", async ({
    page,
  }, testInfo) => {
    await openTask(page, credentials, archiveOnlyTaskId);
    const footerArchive = page.getByRole("button", { name: "Archive", exact: true });
    await expect(footerArchive).toBeEnabled();
    await expect(page.getByTestId("sidebar-complete-task")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^(Complete|Resume|Retry)/ })).toHaveCount(0);
    expect(
      (
        await client.task.actions.query({ projectId, taskId: archiveOnlyTaskId })
      )?.availableActions.map((action) => action.kind),
    ).not.toContain("close_conversation");
    await page.setViewportSize({ width: 390, height: 844 });
    // Narrowing closes the docked panel; at phone width it is opened on demand.
    await page.getByRole("button", { name: "Open task panel" }).click();
    const taskPanel = page.getByRole("dialog", { name: "Task panel" });
    await expect(taskPanel).toBeVisible();
    await expect(taskPanel.getByTestId("sidebar-complete-task")).toHaveCount(0);
    await taskPanel.getByRole("button", { name: "Archive", exact: true }).click();
    const dialog = page.getByRole("alertdialog", { name: "Archive task?" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("sidebar-archive-close")).toHaveCount(0);
    await expect(dialog.getByTestId("sidebar-archive-cancel")).toHaveText("Archive task");
    await page.screenshot({
      path: testInfo.outputPath("result-review-archive-only-narrow.png"),
      fullPage: true,
    });
    await dialog.getByTestId("sidebar-archive-cancel").click();
    await expect
      .poll(
        async () =>
          (await client.task.snapshot.query({ projectId, taskId: archiveOnlyTaskId }))?.taskState,
      )
      .toMatchObject({ phase: "closed", outcome: "abandoned" });
    expect((await taskSnapshotWithResults(archiveOnlyTaskId))?.winningAcceptedResult).toBeNull();
  });

  test("shows submitted and accepted heads for accepted goal-child Code evidence", async ({
    page,
  }, testInfo) => {
    await openTask(page, credentials, acceptedCodeTaskId);
    await page.getByTestId("sidebar-result-open").click();
    const panel = page.getByTestId("result-panel");
    // The submitted head, on the item row that names it. The designation block
    // prints the same branch and sha, so this is scoped to the row.
    // SHAs read 9 characters, the full one on hover; the branch is left out
    // where it is already the row's title.
    const codeRow = panel.getByTestId("result-item-goal_child_snapshot");
    await expect(codeRow).toContainText("goal-child-result");
    await expect(codeRow.locator(`[title="${"a".repeat(40)}"]`)).toHaveText("a".repeat(9));
    const reviewEntry = panel.getByTestId("result-review-entry");
    await expect(reviewEntry).toContainText(`accepted ${"b".repeat(9)}`);
    await expect(reviewEntry.locator(`[title="${"b".repeat(40)}"]`)).toBeVisible();
    await expect(reviewEntry).toContainText(`merge ${"c".repeat(9)}`);
    await expect(reviewEntry.locator(`[title="${"c".repeat(40)}"]`)).toBeVisible();
    await expect(panel.getByText("Supporting validation notes")).toBeHidden();
    const supportingDisclosure = panel.getByTestId("result-items-more");
    await supportingDisclosure.click();
    await expect(panel.getByText("Supporting validation notes").first()).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("result-review-accepted-long-evidence-desktop.png"),
      fullPage: true,
    });
    // The ROW is the trigger — there is no "Open evidence" link beside it — and
    // an artifact row opens the artifact dialog, whatever its type.
    await panel
      .getByTestId("result-item-artifact")
      .filter({ hasText: "Supporting validation notes" })
      .click();
    const evidenceDialog = page.getByRole("dialog", { name: "Supporting validation notes" });
    await expect(evidenceDialog).toContainText("This artifact is a file.");
    await page.keyboard.press("Escape");
    await expect(evidenceDialog).toBeHidden();
    await expect(page.getByRole("dialog", { name: "Result" })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    const resultDrawer = page.getByRole("dialog", { name: "Result" });
    // The drawer's corner control (expand) floats over the header that carries
    // the attempt's ref and its accepted chip. Nothing reserves the corner for
    // it, so this pins that the two boxes never intersect at phone width.
    const expandButton = resultDrawer.getByRole("button", { name: "Expand drawer" });
    const acceptedChip = resultDrawer.getByText("Accepted", { exact: true }).first();
    await expect(resultDrawer).toBeVisible();
    await expect(expandButton).toBeVisible();
    await expect(acceptedChip).toBeVisible();
    await expect
      .poll(async () => {
        const [expandBox, chipBox] = await Promise.all([
          expandButton.boundingBox(),
          acceptedChip.boundingBox(),
        ]);
        return expandBox !== null && chipBox !== null;
      })
      .toBe(true);
    const [expandBox, chipBox] = await Promise.all([
      expandButton.boundingBox(),
      acceptedChip.boundingBox(),
    ]);
    if (!expandBox || !chipBox) throw new Error("Accepted drawer layout boxes missing");
    const intersects =
      expandBox.x < chipBox.x + chipBox.width &&
      chipBox.x < expandBox.x + expandBox.width &&
      expandBox.y < chipBox.y + chipBox.height &&
      chipBox.y < expandBox.y + expandBox.height;
    expect(intersects).toBe(false);
    if ((await supportingDisclosure.getAttribute("aria-expanded")) !== "true") {
      await supportingDisclosure.click();
    }
    await expect(supportingDisclosure).toHaveAttribute("aria-expanded", "true");
    await page.screenshot({
      path: testInfo.outputPath("result-review-accepted-long-evidence-narrow.png"),
      fullPage: true,
    });
  });

  test("opens an accepted Result permalink and clears only its query key on close", async ({
    page,
  }, testInfo) => {
    await openTask(page, credentials, acceptedCodeTaskId);
    const linkedUrl = new URL(page.url());
    linkedUrl.searchParams.set("view", "history");
    linkedUrl.searchParams.set("result", "1");
    await page.goto(linkedUrl.toString());

    const panel = page.getByTestId("result-panel");
    await expect(panel).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(
      panel.getByText("The goal child Code Result merged from a verified later head."),
    ).toBeVisible();
    const desktopDrawer = page.getByRole("dialog", { name: "Result" });
    const desktopViewport = page.viewportSize();
    if (!desktopViewport) throw new Error("Result desktop geometry missing");
    // Visibility includes the opening transform; measure after its finite animation.
    await desktopDrawer.evaluate(async (drawer) => {
      const assertOpen = () => {
        if (!drawer.isConnected || drawer.getAttribute("data-state") !== "open") {
          throw new Error("Result drawer closed during its opening animation");
        }
      };
      assertOpen();
      const opening = drawer
        .getAnimations()
        .filter(
          (animation) =>
            animation instanceof CSSAnimation && animation.animationName === "slideFromRight",
        );
      await Promise.all(opening.map((animation) => animation.finished));
      assertOpen();
    });
    const desktopBox = await desktopDrawer.boundingBox();
    if (!desktopBox) throw new Error("Result desktop geometry missing");
    expect(desktopBox.x).toBeGreaterThanOrEqual(0);
    expect(desktopBox.y).toBeGreaterThanOrEqual(0);
    expect(desktopBox.x + desktopBox.width).toBeLessThanOrEqual(desktopViewport.width);
    expect(desktopBox.y + desktopBox.height).toBeLessThanOrEqual(desktopViewport.height);
    await page.screenshot({
      path: testInfo.outputPath("result-permalink-desktop.png"),
      fullPage: true,
    });

    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect.poll(() => new URL(page.url()).searchParams.get("result")).toBeNull();
    expect(new URL(page.url()).searchParams.get("view")).toBe("history");

    const narrowUrl = new URL(page.url());
    narrowUrl.searchParams.set("result", "1");
    const mobilePage = await page.context().newPage();
    await mobilePage.setViewportSize({ width: 390, height: 844 });
    await mobilePage.goto(narrowUrl.toString());
    const resultDrawer = mobilePage.getByRole("dialog", { name: "Result" });
    const taskDrawerLayer = mobilePage.locator('[data-slot="mobile-drawer"]:visible');
    const taskDrawer = taskDrawerLayer.locator('[data-slot="mobile-drawer-content"]');
    const resultOverlay = mobilePage.locator('[data-slot="drawer-overlay"]:visible').last();
    await expect(resultDrawer).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(taskDrawer).toBeVisible();
    await expect(resultOverlay).toBeVisible();
    // Settled, not merely visible: the drawer is "visible" from the first
    // frame of its slide-in, where a point taken off its rect is still
    // outside the window and hits nothing at all.
    await expect
      .poll(async () => {
        const box = await resultDrawer.boundingBox();
        const vp = mobilePage.viewportSize();
        if (!box || !vp) return null;
        return (
          Math.round(box.x) >= 0 &&
          Math.round(box.y) >= 0 &&
          Math.round(box.x + box.width) <= vp.width &&
          Math.round(box.y + box.height) <= vp.height
        );
      })
      .toBe(true);
    // Paint order, not z-index. Every ref surface is `z-50` and stacking comes
    // from portal order, so the drawer and the task panel under it sit on the
    // same layer by design — what has to hold is that the drawer and its
    // overlay are what a tap at those points actually reaches.
    const [drawerOnTop, overlayOnTop] = await Promise.all([
      resultDrawer.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const left = Math.max(rect.left, 0);
        const right = Math.min(rect.right, window.innerWidth);
        const top = Math.max(rect.top, 0);
        const bottom = Math.min(rect.bottom, window.innerHeight);
        if (bottom <= top || right <= left) return false;
        const hit = document.elementFromPoint(
          (left + right) / 2,
          top + Math.min(8, bottom - top - 1),
        );
        return hit !== null && element.contains(hit);
      }),
      mobilePage.evaluate(() => {
        const drawer = document.querySelector('[data-slot="mobile-drawer-content"]');
        if (!drawer) return false;
        const rect = drawer.getBoundingClientRect();
        // A point on the task panel: whatever answers there must not be the
        // panel itself. At phone width the drawer runs the full width and is
        // its own cover; narrower, the overlay is. Either way the panel
        // underneath is out of reach, which is the whole claim.
        const hit = document.elementFromPoint(rect.left + 4, rect.top + 4);
        return hit !== null && !drawer.contains(hit);
      }),
    ]);
    expect(drawerOnTop).toBe(true);
    expect(overlayOnTop).toBe(true);

    const viewport = mobilePage.viewportSize();
    if (!viewport) throw new Error("Result mobile viewport missing");
    // The drawer slides in. Measure once it has come to rest inside the window.
    await expect
      .poll(
        async () => {
          const box = await resultDrawer.boundingBox();
          return box ? box.x + box.width : Number.POSITIVE_INFINITY;
        },
        { timeout: UI_TIMEOUT },
      )
      .toBeLessThanOrEqual(viewport.width);
    const drawerBox = await resultDrawer.boundingBox();
    if (!drawerBox) throw new Error("Result mobile geometry missing");
    expect(drawerBox.x).toBeGreaterThanOrEqual(0);
    expect(drawerBox.y).toBeGreaterThanOrEqual(0);
    expect(drawerBox.x + drawerBox.width).toBeLessThanOrEqual(viewport.width);
    expect(drawerBox.y + drawerBox.height).toBeLessThanOrEqual(viewport.height);

    // The scroller is the ScrollArea's VIEWPORT; its root is the positioned
    // wrapper that holds the scrollbar and never scrolls itself.
    const scrollRegion = mobilePage
      .getByTestId("result-drawer-scroll")
      .locator('[data-slot="scroll-area-viewport"]');
    const scrollRange = await scrollRegion.evaluate(
      (element) => element.scrollHeight - element.clientHeight,
    );
    // `scroll` or `auto` — what matters is that overflow is reachable here and
    // not clipped. The ScrollArea keeps its viewport on `scroll` and hides the
    // native bar, drawing its own.
    await expect
      .poll(() => scrollRegion.evaluate((element) => getComputedStyle(element).overflowY))
      .toMatch(/^(auto|scroll)$/);
    if (scrollRange > 0) {
      await scrollRegion.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await expect
        .poll(() => scrollRegion.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(0);
    }
    await mobilePage.screenshot({
      path: testInfo.outputPath("result-permalink-narrow.png"),
      fullPage: true,
    });
    await mobilePage.keyboard.press("Escape");
    await expect(resultDrawer).toBeHidden();
    await expect(taskDrawer).toBeVisible();
    await expect(taskDrawer).toBeFocused();
    await expect.poll(() => mobilePage.evaluate(() => document.body.style.overflow)).toBe("hidden");
    await expect.poll(() => new URL(mobilePage.url()).searchParams.get("result")).toBeNull();
    expect(new URL(mobilePage.url()).searchParams.get("view")).toBe("history");
    await mobilePage.close();
  });
  test("submits anchored code comments with the current Result review target", async ({ page }) => {
    await openTask(page, credentials, codeCommentsTaskId);
    const snapshot = await taskSnapshotWithResults(codeCommentsTaskId);
    const result = snapshot?.currentResult;
    const attemptId = result?.currentAttemptId;
    const action = snapshot?.taskState.availableActions.find(
      (candidate) =>
        candidate.kind === "reject_deliverable" &&
        candidate.ownerKind === "result" &&
        candidate.ownerId === attemptId,
    );
    if (!result || !attemptId || !action) throw new Error("Code Result review target missing");
    const target = { resultId: result.id, attemptId, action };
    await page.getByText("feat: Code Result comment review", { exact: false }).first().click();
    await page.getByRole("button", { name: "Expand drawer" }).click();
    const root = page.getByTestId("diff-review-root");
    await expect(root).toBeVisible({ timeout: UI_TIMEOUT });
    await root.locator('[data-diff-side="new"][data-diff-line="1"]').click();
    const editor = root.getByRole("textbox", { name: "What should change?" });
    await editor.fill("Make this Result change explicit.");
    await editor.press("Escape");
    await root
      .getByTestId("comment-bar")
      .getByRole("button", { name: "1 comment", exact: true })
      .click();
    await page.locator(".comment-navigator-item").click();
    await expect(editor).not.toBeFocused();
    const sent = page.waitForRequest(
      (request) =>
        request.method() === "POST" && request.url().includes("task.submitReviewComments"),
    );
    await root.getByTestId("diff-review-submit").click();
    const payload = JSON.parse((await sent).postData() ?? "{}") as Record<
      string,
      { json?: { resultReview?: object; comments?: { body: string }[] } }
    >;
    expect(Object.values(payload)[0]?.json?.resultReview).toEqual({
      resultId: target.resultId,
      attemptId: target.attemptId,
      action: target.action,
    });
    expect(Object.values(payload)[0]?.json?.comments?.[0]?.body).toContain(
      "Make this Result change explicit.",
    );
    await expect(root).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect
      .poll(
        async () =>
          (await taskSnapshotWithResults(codeCommentsTaskId))?.currentResult?.attempts.at(-1)
            ?.state,
      )
      .toBe("changes_requested");
  });

  // Last in the serial describe: a red run here skips nothing.
  test("Result feedback and its upload survive drawer close and transfer to the inline editor", async ({
    page,
  }) => {
    await openTask(page, credentials, designationPendingTaskId);
    const card = page.getByTestId("result-card").last();
    const open = card.getByRole("button", { name: "Open Result review" });
    const panel = page.getByTestId("result-panel");
    const drawerField = panel.getByRole("textbox", { name: "Requested changes" });
    const inlineField = card.getByRole("textbox", { name: "Requested changes" });
    await open.click();
    await expect(drawerField).toBeVisible();
    await expect(drawerField).not.toBeFocused();
    await drawerField.fill("Feedback from the drawer.");
    await page.keyboard.press("Escape");
    await expect(panel).not.toBeVisible();
    await inlineField.focus();
    await expect(inlineField).toContainText("Feedback from the drawer.");
    await inlineField.fill("Feedback from the transcript.");
    await open.click();
    await drawerField.focus();
    await expect(drawerField).toContainText("Feedback from the transcript.");

    let release: () => void = () => undefined;
    let start: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/upload", async (route) => {
      start();
      await pending;
      await route.fulfill({
        json: { id: "c480217b-a015-4e6a-9bd6-c60a901ee1fd", filename: "result-evidence.txt" },
      });
    });
    try {
      const [picker] = await Promise.all([
        page.waitForEvent("filechooser"),
        panel.getByRole("button", { name: "Attach files", exact: true }).click(),
      ]);
      await picker.setFiles({
        name: "result-evidence.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Evidence"),
      });
      await started;
      await page.keyboard.press("Escape");
      await expect(panel).not.toBeVisible();
      await open.click();
      const send = panel.getByTestId("result-request-changes-submit");
      await expect(send).toBeDisabled();
      release();
      await expect(drawerField).toContainText("result-evidence.txt");
      await expect(send).toBeEnabled();

      await drawerField.fill("x".repeat(8193));
      await expect(panel.getByText("Feedback must be 8,192 characters or fewer.")).toBeVisible();
      await expect(send).toBeDisabled();
    } finally {
      release();
    }
  });

  test("a blank Requested changes field sends nothing, by Mod-Enter or the tray action", async ({
    page,
  }) => {
    const sent: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().includes("task.submitReviewComments")) {
        sent.push(request.postData() ?? "");
      }
    });
    await openTask(page, credentials, designationPendingTaskId);
    await page.getByRole("button", { name: "Open Result review" }).first().click();
    const drawer = page.getByRole("dialog", { name: "Result" });
    const panel = drawer.getByTestId("result-panel");
    await expect(panel).toBeVisible({ timeout: UI_TIMEOUT });
    const feedback = panel.getByRole("textbox", { name: "Requested changes" });
    await expect(feedback).not.toBeFocused();

    await feedback.press("ControlOrMeta+Enter");
    // Spaces are blank too, though the editor serializes them as entities.
    await feedback.pressSequentially("   ", { delay: 5 });
    await feedback.press("ControlOrMeta+Enter");
    await feedback.press("Enter");
    await feedback.press("ControlOrMeta+Enter");
    await expect(panel.getByTestId("result-request-changes-submit")).toBeDisabled();
    await page.waitForTimeout(500);
    expect(sent).toHaveLength(0);
    await expect(drawer).toBeVisible();
  });
  // Reopen as new task: clone, then archive the source, then follow the clone.
  const relatedTasks = (sourceId: string) =>
    client.task.list.query({ projectId, relatedTaskId: sourceId, includeArchived: true });
  const taskStateOf = async (id: string) =>
    (await client.task.snapshot.query({ projectId, taskId: id }))?.taskState;
  const openDuplicateDialog = async (page: Page) => {
    await page.getByRole("button", { name: "Duplicate as new", exact: true }).click();
    const dialog = page.locator('[role="alertdialog"][data-open]');
    await expect(dialog).toBeVisible();
    return dialog;
  };
  const expectOnTask = async (page: Page, number: number) => {
    await expect(page).toHaveURL(new RegExp(`/${String(number)}(?:[?#]|$)`), {
      timeout: UI_TIMEOUT,
    });
  };
  /** Exactly one clone exists for `sourceId`; the page follows it. */
  const expectOnlyClone = async (page: Page, sourceId: string) => {
    await expect.poll(async () => (await relatedTasks(sourceId)).length).toBe(1);
    const [clone] = await relatedTasks(sourceId);
    if (!clone) throw new Error("clone is missing");
    await expectOnTask(page, clone.number);
  };
  const openTaskInApp = async (page: Page, id: string) => {
    await page.getByTestId(`sidebar-task-link-${id}`).filter({ visible: true }).first().click();
  };
  const commandIds = (calls: { input: JsonPayload }[]) =>
    calls.map((call) => findCommandId(call.input));

  test("Reopen as new task clones the task, archives it and opens the clone", async ({
    page,
  }, testInfo) => {
    const source = await createReopenSource("happy");
    await openTask(page, credentials, source);
    const dialog = await openDuplicateDialog(page);
    await expect(dialog.getByRole("heading", { name: "Duplicate as new task?" })).toBeVisible();
    // Three actions on one row; the description wraps at the popup's width.
    const buttons = dialog.locator('[data-slot="alert-dialog-footer"] button');
    await expect(buttons).toHaveCount(3);
    const tops = await buttons.evaluateAll((nodes) =>
      nodes.map((node) => Math.round(node.getBoundingClientRect().top)),
    );
    expect(new Set(tops).size).toBe(1);
    const popupRight = await dialog.evaluate((node) => node.getBoundingClientRect().right);
    const buttonsRight = await buttons.evaluateAll((nodes) =>
      Math.max(...nodes.map((node) => node.getBoundingClientRect().right)),
    );
    expect(buttonsRight).toBeLessThanOrEqual(popupRight);
    const description = await dialog
      .locator('[data-slot="alert-dialog-description"]')
      .evaluate((node) => ({
        width: node.getBoundingClientRect().width,
        headerWidth: node.parentElement?.getBoundingClientRect().width ?? 0,
        // Balanced or pretty wrapping shortens lines inside a full-width box.
        wrapStyle: getComputedStyle(node).getPropertyValue("text-wrap-style"),
      }));
    expect(description.width).toBeGreaterThan(description.headerWidth - 2);
    expect(description.wrapStyle).toBe("auto");
    await page.screenshot({ path: testInfo.outputPath("reopen-dialog.png") });

    await dialog.getByTestId("sidebar-reopen-as-new").click();
    await expect
      .poll(() => taskStateOf(source))
      .toMatchObject({ phase: "closed", outcome: "abandoned" });
    await expectOnlyClone(page, source);
  });

  test("a clone refused after it committed is recovered, not cloned again, on retry", async ({
    page,
  }) => {
    const source = await createReopenSource("clone-err");
    await openTask(page, credentials, source);
    const gate = await gateCommandProcedure(page, "task.duplicate");
    try {
      const dialog = await openDuplicateDialog(page);
      await dialog.getByTestId("sidebar-reopen-as-new").click();
      await expect.poll(() => gate.calls.length).toBe(1);
      gate.release("commit-refuse");
      await expect(page.getByText("The new task wasn't confirmed")).toBeVisible();
      await expect(dialog).toBeVisible();
      expect((await taskStateOf(source))?.phase).not.toBe("closed");
      expect(await relatedTasks(source)).toHaveLength(1);

      gate.release("pass");
      await dialog.getByTestId("sidebar-reopen-as-new").click();
      await expect.poll(() => taskStateOf(source)).toMatchObject({ phase: "closed" });
      expect(gate.calls).toHaveLength(2);
      expect(new Set(commandIds(gate.calls)).size).toBe(1);
      await expectOnlyClone(page, source);
    } finally {
      await gate.dispose();
    }
  });

  test("a delayed archive locks the dialog; a lost archive response continues to the same clone", async ({
    page,
  }) => {
    const source = await createReopenSource("archive-lost");
    await openTask(page, credentials, source);
    const gate = await gateCommandProcedure(page, "task.updateStatus");
    try {
      const dialog = await openDuplicateDialog(page);
      await dialog.getByTestId("sidebar-reopen-as-new").click();
      await expect.poll(() => gate.calls.length).toBe(1);
      await expect(dialog.getByRole("button", { name: "Create new task" })).toBeDisabled();
      await expect(dialog.getByRole("button", { name: "Nevermind" })).toBeDisabled();
      await page.mouse.click(5, 5);
      await expect(dialog).toBeVisible();

      gate.release("commit-abort");
      await expect(page.getByText("this task's archive wasn't confirmed")).toBeVisible();
      await expect.poll(() => taskStateOf(source)).toMatchObject({ phase: "closed" });
      await expect(dialog.getByTestId("sidebar-reopen-as-new")).toHaveCount(0);
      expect(await relatedTasks(source)).toHaveLength(1);

      await dialog.getByRole("button", { name: "Create new task" }).click();
      await expectOnlyClone(page, source);
    } finally {
      await gate.dispose();
    }
  });

  test("an archive refused after it committed continues to the same clone", async ({ page }) => {
    const source = await createReopenSource("archive-err");
    await openTask(page, credentials, source);
    const gate = await gateCommandProcedure(page, "task.updateStatus");
    try {
      const dialog = await openDuplicateDialog(page);
      await dialog.getByTestId("sidebar-reopen-as-new").click();
      await expect.poll(() => gate.calls.length).toBe(1);
      gate.release("commit-refuse");
      await expect(page.getByText("this task's archive wasn't confirmed")).toBeVisible();
      await expect(dialog).toBeVisible();
      await expect.poll(() => taskStateOf(source)).toMatchObject({ phase: "closed" });
      gate.release("pass");
      await dialog.getByRole("button", { name: "Create new task" }).click();
      await expectOnlyClone(page, source);
      // The unconfirmed archive may have landed, so the copy stays neutral.
      await expect(page.getByText("New task created", { exact: true })).toBeVisible();
    } finally {
      await gate.dispose();
    }
  });

  test("an archive refused without committing is retried with the same identity", async ({
    page,
  }) => {
    const source = await createReopenSource("archive-retry");
    await openTask(page, credentials, source);
    const gate = await gateCommandProcedure(page, "task.updateStatus");
    try {
      const dialog = await openDuplicateDialog(page);
      await dialog.getByTestId("sidebar-reopen-as-new").click();
      await expect.poll(() => gate.calls.length).toBe(1);
      gate.release("refuse");
      await expect(page.getByText("this task's archive wasn't confirmed")).toBeVisible();
      expect((await taskStateOf(source))?.phase).not.toBe("closed");

      gate.release("pass");
      await dialog.getByTestId("sidebar-reopen-as-new").click();
      await expect
        .poll(() => taskStateOf(source))
        .toMatchObject({ phase: "closed", outcome: "abandoned" });
      expect(gate.calls).toHaveLength(2);
      expect(new Set(commandIds(gate.calls)).size).toBe(1);
      await expectOnlyClone(page, source);
    } finally {
      await gate.dispose();
    }
  });

  test("Reopen leaves a task the clone refuses untouched", async ({ page }) => {
    // The server refuses to clone a task whose text references an upload it
    // doesn't have. The clone runs first, so the archive is never sent.
    const source = await createReopenSource(
      "refused",
      `Exercise a missing upload: upload://${crypto.randomUUID()}`,
    );
    await openTask(page, credentials, source);
    const clone = await gateCommandProcedure(page, "task.duplicate");
    const archive = await gateCommandProcedure(page, "task.updateStatus");
    try {
      clone.release("pass");
      const dialog = await openDuplicateDialog(page);
      await dialog.getByTestId("sidebar-reopen-as-new").click();
      await expect(page.getByText("The new task wasn't confirmed")).toBeVisible();
      await expect(page.getByText("referenced upload rows are missing")).toBeVisible();
      await expect(dialog).toBeVisible();
      expect(clone.calls).toHaveLength(1);
      expect(archive.calls).toHaveLength(0);
      expect((await taskStateOf(source))?.phase).toBe("execute");
      expect(await relatedTasks(source)).toHaveLength(0);
    } finally {
      await clone.dispose();
      await archive.dispose();
    }
  });

  test("a retained Reopen identity belongs to its own source task", async ({ page }) => {
    const first = await createReopenSource("ident-a");
    const second = await createReopenSource("ident-b");
    await openTask(page, credentials, first);
    const gate = await gateCommandProcedure(page, "task.duplicate");
    try {
      let dialog = await openDuplicateDialog(page);
      await dialog.getByTestId("sidebar-reopen-as-new").click();
      await expect.poll(() => gate.calls.length).toBe(1);
      gate.release("abort");
      await expect(page.getByText("The new task wasn't confirmed")).toBeVisible();
      const [firstId] = commandIds(gate.calls);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);

      gate.release("pass");
      // In-app navigation: the sidebar, and its retained identities, stay mounted.
      await openTaskInApp(page, second);
      dialog = await openDuplicateDialog(page);
      await dialog.getByTestId("sidebar-reopen-as-new").click();
      await expect.poll(() => taskStateOf(second)).toMatchObject({ phase: "closed" });
      expect(await relatedTasks(second)).toHaveLength(1);
      expect((await taskStateOf(first))?.phase).not.toBe("closed");
      expect(await relatedTasks(first)).toHaveLength(0);
      expect(commandIds(gate.calls)[1]).not.toBe(firstId);

      await openTaskInApp(page, first);
      dialog = await openDuplicateDialog(page);
      await dialog.getByTestId("sidebar-reopen-as-new").click();
      await expect.poll(() => taskStateOf(first)).toMatchObject({ phase: "closed" });
      expect(commandIds(gate.calls).at(-1)).toBe(firstId);
      expect(await relatedTasks(first)).toHaveLength(1);
    } finally {
      await gate.dispose();
    }
  });

  test("a pending Reopen doesn't hide another task's Archive failure", async ({ page }) => {
    const other = await createReopenSource("toast-b");
    const reopening = await createReopenSource("toast-a");
    await openTask(page, credentials, other);
    const otherUrl = page.url();
    await openTaskInApp(page, reopening);
    const clone = await gateCommandProcedure(page, "task.duplicate");
    const archive = await gateCommandProcedure(page, "task.updateStatus");
    try {
      const dialog = await openDuplicateDialog(page);
      await dialog.getByTestId("sidebar-reopen-as-new").click();
      await expect.poll(() => clone.calls.length).toBe(1);

      // Back keeps the sidebar, and the held Reopen, mounted.
      await page.goBack();
      await expect(page).toHaveURL(otherUrl);
      archive.release("refuse");
      await page.getByRole("button", { name: "Archive", exact: true }).click();
      await page
        .locator('[role="alertdialog"][data-open]')
        .getByTestId("sidebar-archive-cancel")
        .click();
      await expect(page.getByText(REFUSAL_MESSAGE)).toBeVisible();
      expect(archive.calls.map((call) => call.input.id)).toEqual([other]);
    } finally {
      clone.release("refuse");
      await clone.dispose();
      await archive.dispose();
    }
  });
});
