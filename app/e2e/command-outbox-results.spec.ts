import { expect, test } from "@playwright/test";
import {
  commandRows,
  exerciseQueuedCommand,
  gateCommandFrames,
  gateCommandProcedure,
  REFUSAL_MESSAGE,
} from "./helpers/command-outbox";
import { fillCommandEditor, seedCommandFixture } from "./helpers/command-fixture";

import {
  expectNoCommandNotices,
  expectTranscriptTail,
  localCommandRow,
} from "./helpers/command-destinations";
import { blockCommandStorageWrites } from "./helpers/client-storage-block";

const FEEDBACK = "Please fix this exact Result";
const SHA = "a".repeat(40);

test.describe("Result and diff command recovery", () => {
  test.describe.configure({ timeout: 120_000 });
  let fixture: Awaited<ReturnType<typeof seedCommandFixture>>;
  test.beforeAll(async ({ browser, request }, info) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    fixture = await seedCommandFixture(browser, request, info.project.use.baseURL ?? "");
  });
  test.afterAll(async () => {
    await fixture.runtime.close();
  });

  for (const decision of ["accept", "changes"] as const) {
    test(`Result ${decision} retains exact owner through refusal, reload and offline`, async ({
      page,
    }) => {
      const frames = await gateCommandFrames(page);
      const { task, agentId } = await fixture.createTask();
      await fixture.client.e2e.submitItemlessResult.mutate({
        projectId: fixture.projectId,
        taskId: task.id,
        coordinatorAgentId: agentId,
        commandId: crypto.randomUUID(),
        summary: "Exact answer Result for review",
      });
      await fixture.openTask(page, task.id);
      await expect(page.getByTestId("result-accept-primary").first()).toBeEnabled({
        timeout: 20_000,
      });
      // An acceptance in flight has no row: the status line's Review result
      // button names it with a spinner. Requested changes keep their row.
      const pendingSelector =
        decision === "changes"
          ? '[data-testid="local-command-row"]'
          : '[data-testid="result-review-open-primary"] [role="status"]';
      await exerciseQueuedCommand({
        page,
        taskId: task.id,
        frames,
        procedure: `task.${decision === "changes" ? "submitReviewComments" : "reviewResult"}`,
        pendingSelector,
        source: () => page.locator('[data-testid="result-accept-primary"]:enabled'),
        destination: () =>
          decision === "changes"
            ? localCommandRow(page, "submitReviewComments")
            : page.locator(pendingSelector),
        confirmed: () =>
          page.getByTestId(
            `transcript-user-act-result-${decision === "changes" ? "changes-requested" : "accepted"}`,
          ),
        prepare: async () => {
          if (decision === "changes") {
            if (!(await page.getByRole("textbox", { name: "Requested changes" }).isVisible()))
              await page.getByTestId("result-request-changes-toggle").first().click();
            await fillCommandEditor(page, FEEDBACK, '[aria-label="Requested changes"]');
          }
        },
        submit: () =>
          decision === "changes"
            ? page.getByTestId("result-request-changes-submit").first().click()
            : page.getByTestId("result-accept-primary").first().click(),
        afterRefusal: async () => {
          if (decision === "changes")
            await expect(page.getByRole("textbox", { name: "Requested changes" })).toContainText(
              FEEDBACK,
            );
          await expectNoCommandNotices(page);
        },
        confirm: async () => {
          if (decision === "changes") {
            const row = localCommandRow(page, "submitReviewComments");
            await expectTranscriptTail(row);
            await expect(row.locator(".chat-bubble.unsent")).toHaveCount(1);
          } else {
            const status = page.getByTestId("result-review-open-primary");
            await expect(status).toHaveText("Accepting the Result");
            await expect(status).toHaveClass(/btn-attention/);
          }
          await expectNoCommandNotices(page);
        },
      });
      await expectNoCommandNotices(page);
      if (decision === "changes") {
        const confirmed = page.getByTestId("transcript-user-act-result-changes-requested");
        await expect(confirmed.locator(".chat-bubble")).toContainText(FEEDBACK);
      }
    });
  }

  test("Result drawer storage failure retains requested changes and sends nothing", async ({
    page,
  }) => {
    const { task, agentId } = await fixture.createTask();
    await fixture.client.e2e.submitItemlessResult.mutate({
      projectId: fixture.projectId,
      taskId: task.id,
      coordinatorAgentId: agentId,
      commandId: crypto.randomUUID(),
      summary: "Result drawer storage draft",
    });
    await fixture.openTask(page, task.id);
    await page
      .getByTestId("result-card")
      .getByRole("button", { name: "Open Result review" })
      .click();
    const panel = page.getByTestId("result-panel");
    await panel.getByTestId("result-request-changes-toggle").click();
    await fillCommandEditor(page, FEEDBACK, '[aria-label="Requested changes"]');
    const gate = await gateCommandProcedure(page, "task.submitReviewComments");
    const restore = await blockCommandStorageWrites(page);
    try {
      await panel.getByTestId("result-request-changes-submit").click();
      await expect(page.locator("[data-sonner-toast]")).toBeVisible();
      await expect(panel).toBeVisible();
      await expect(panel.getByRole("textbox", { name: "Requested changes" })).toContainText(
        FEEDBACK,
      );
      await expect(panel.getByTestId("result-request-changes-submit")).toBeEnabled();
      await expect(page.getByTestId("local-command-row")).toHaveCount(0);
      expect(await commandRows(page)).toEqual([]);
      expect(gate.calls).toHaveLength(0);
      await expectNoCommandNotices(page);
    } finally {
      await restore();
      await gate.dispose();
    }
  });

  test("Result drawer acceptance closes on persistence and reopens on refusal", async ({
    page,
  }) => {
    const { task, agentId } = await fixture.createTask();
    await fixture.client.e2e.submitItemlessResult.mutate({
      projectId: fixture.projectId,
      taskId: task.id,
      coordinatorAgentId: agentId,
      commandId: crypto.randomUUID(),
      summary: "Result drawer refusal",
    });
    await fixture.openTask(page, task.id);
    await page
      .getByTestId("result-card")
      .getByRole("button", { name: "Open Result review" })
      .click();
    const panel = page.getByTestId("result-panel");
    await expect(panel.getByTestId("result-accept-primary")).toBeEnabled();
    const gate = await gateCommandProcedure(page, "task.reviewResult");
    try {
      await panel.getByTestId("result-accept-primary").click();
      // The acceptance in flight names itself on the status line, not as a row.
      const pending = page
        .getByTestId("result-review-open-primary")
        .filter({ hasText: "Accepting the Result" });
      await expect(pending).toBeVisible();
      await expect(localCommandRow(page, "reviewResult")).toHaveCount(0);
      try {
        await expect(panel).toHaveCount(0);
      } catch (error) {
        console.error(
          "Result drawer persistence diagnostic",
          await page.locator("body").innerText(),
          await commandRows(page),
          gate.calls,
        );
        throw error;
      }
      gate.release("refuse");
      await expect(
        page.locator("[data-sonner-toast]").filter({ hasText: REFUSAL_MESSAGE }),
      ).toBeVisible();
      await expect(panel).toBeVisible();
      await expect(panel.getByTestId("result-accept-primary")).toBeEnabled();
      await expect(pending).toHaveCount(0);
      await expect(page.getByTestId("transcript-user-act-result-accepted")).toHaveCount(0);
      gate.hold();
      await panel.getByTestId("result-accept-primary").click();
      await expect(pending).toBeVisible();
      gate.release();
      await expect(pending).toHaveCount(0, { timeout: 20_000 });
      await expect(page.getByTestId("transcript-user-act-result-accepted")).toHaveCount(1);
      await expectNoCommandNotices(page);
    } finally {
      await gate.dispose();
    }
  });

  test("status line chevron accepts the Result on the same button", async ({ page }) => {
    const { task, agentId } = await fixture.createTask();
    await fixture.client.e2e.submitItemlessResult.mutate({
      projectId: fixture.projectId,
      taskId: task.id,
      coordinatorAgentId: agentId,
      commandId: crypto.randomUUID(),
      summary: "Status line acceptance",
    });
    await fixture.openTask(page, task.id);
    const status = page.getByTestId("result-review-open-primary");
    await expect(status).toHaveText("Review result", { timeout: 20_000 });
    await expect(status).toHaveClass(/btn-attention/);
    const gate = await gateCommandProcedure(page, "task.reviewResult");
    try {
      await page.getByTestId("result-review-open-chevron").click();
      await page.getByTestId("status-result-accept").click();
      // Same button, same amber, naming the decision; no row in the transcript.
      await expect(status).toHaveText("Accepting the Result");
      await expect(status).toHaveClass(/btn-attention/);
      await expect(status.getByRole("status", { name: "Loading" })).toHaveCount(1);
      await expect(page.getByTestId("result-review-open-chevron")).toHaveCount(0);
      await expect(localCommandRow(page, "reviewResult")).toHaveCount(0);
      gate.release();
      await expect(page.getByTestId("transcript-user-act-result-accepted")).toHaveCount(1, {
        timeout: 20_000,
      });
      await expect(status).toHaveCount(0);
      await expect(localCommandRow(page, "reviewResult")).toHaveCount(0);
      await expectNoCommandNotices(page);
    } finally {
      await gate.dispose();
    }
  });

  for (const outcome of ["merged", "abandoned"] as const) {
    test(`held Result merge settles as ${outcome} with one command-owned transcript row`, async ({
      page,
    }) => {
      const frames = await gateCommandFrames(page);
      const { task, agentId } = await fixture.createTask();
      let cleanupCommandId: string | undefined;
      // A settle that ran may have left provider work behind; abandoning it
      // would replace the settle's own error.
      let settleAttempted = false;
      await fixture.client.e2e.setResultMergeHold.mutate({
        projectId: fixture.projectId,
        taskId: task.id,
        hold: true,
      });
      try {
        await fixture.client.e2e.seedSubmittedRepositoryResult.mutate({
          projectId: fixture.projectId,
          taskId: task.id,
          coordinatorAgentId: agentId,
          summary: "Exact repository Result for held merge",
          branch: `result-${task.number}`,
          headSha: SHA,
          publicationState: "designated",
        });
        await fixture.openTask(page, task.id);
        await expect(page.getByTestId("result-accept-and-merge-primary")).toBeEnabled({
          timeout: 20_000,
        });
        const merging = page.getByTestId("transcript-user-act-result-merging");
        // A merge in flight has no transcript row: the status line's Review
        // result button names it, with a spinner, until the merge settles.
        const statusPending = '[data-testid="result-review-open-primary"] [role="status"]';
        const status = page.getByTestId("result-review-open-primary");
        await exerciseQueuedCommand({
          page,
          taskId: task.id,
          frames,
          procedure: "task.reviewResult",
          pendingSelector: statusPending,
          source: () => page.locator('[data-testid="result-accept-and-merge-primary"]:enabled'),
          destination: () => page.locator(statusPending),
          mergePending: true,
          submit: () => page.getByTestId("result-accept-and-merge-primary").click(),
          confirm: async () => {
            cleanupCommandId = (await commandRows(page))[0]?.commandId;
            await expect(status).toHaveText("Merging the Result");
            await expectNoCommandNotices(page);
          },
        });
        await expect(status).toHaveText("Merging the Result");
        await expect(status).toHaveClass(/btn-attention/);
        await expect(merging).toHaveCount(0);
        await expect(localCommandRow(page, "reviewResult")).toHaveCount(0);
        try {
          // The decisions stay mounted and inert, with the merge's progress on
          // the button that started it.
          await expect(page.getByTestId("result-decisions")).toBeVisible();
          await expect(page.getByTestId("result-accept-and-merge-primary")).toBeDisabled();
          await expect(
            page
              .getByTestId("result-accept-and-merge-primary")
              .getByRole("status", { name: "Loading" }),
          ).toHaveCount(1);
        } catch (error) {
          console.error(
            "Result merging diagnostic",
            await page.locator("body").innerText(),
            await fixture.client.task.resultSlice.query({
              projectId: fixture.projectId,
              taskId: task.id,
            }),
          );
          throw error;
        }
        const merged = (
          await fixture.client.task.resultSlice.query({
            projectId: fixture.projectId,
            taskId: task.id,
          })
        ).currentResult;
        const commandId = cleanupCommandId;
        const resultId = merged?.id;
        const attemptId = merged?.currentAttemptId;
        if (!commandId || !resultId || !attemptId)
          throw new Error("Merging Result identity missing");
        settleAttempted = true;
        const settled = await fixture.client.e2e.settleResultMergeCommand.mutate({
          projectId: fixture.projectId,
          taskId: task.id,
          commandId,
          outcome,
        });
        expect(settled.state).toBe(outcome === "merged" ? "committed" : "abandoned");
        const terminal = page.getByTestId(
          `transcript-user-act-result-${outcome === "merged" ? "merged" : "merge-failed"}`,
        );
        await expect(terminal).toHaveCount(1, { timeout: 20_000 });
        await expect(terminal).toHaveAttribute("data-command-id", commandId);
        await expect(terminal).toHaveAttribute("data-result-id", resultId);
        await expect(terminal).toHaveAttribute("data-attempt-id", attemptId);
        await expect(terminal.getByRole("status", { name: "Loading" })).toHaveCount(0);
        await expect(merging).toHaveCount(0);
        await expect(localCommandRow(page, "reviewResult")).toHaveCount(0);
        // Merged, the Result leaves review and the button goes; a failed merge
        // hands the decision back.
        if (outcome === "merged") await expect(status).toHaveCount(0);
        else await expect(status).toHaveText("Review result");
        await expect(
          page.locator(
            `[data-command-id="${commandId}"][data-testid^="transcript-user-act-result-"]`,
          ),
        ).toHaveCount(1);
        await expectNoCommandNotices(page);
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(terminal).toHaveCount(1, { timeout: 20_000 });
        await expect(merging).toHaveCount(0);
        await expect(
          page.locator(
            `[data-command-id="${commandId}"][data-testid^="transcript-user-act-result-"]`,
          ),
        ).toHaveCount(1);
      } finally {
        try {
          if (cleanupCommandId && !settleAttempted)
            await fixture.client.e2e.settleResultMergeCommand.mutate({
              projectId: fixture.projectId,
              taskId: task.id,
              commandId: cleanupCommandId,
              outcome: "abandoned",
            });
        } finally {
          await fixture.client.e2e.setResultMergeHold.mutate({
            projectId: fixture.projectId,
            taskId: task.id,
            hold: false,
          });
        }
      }
    });
  }
});

// Its own project: the merge tests above seed a repository Result, which gives the shared
// project a repoUrl, and a repo-backed diff read asks the fake runtime for compareCommits.
test.describe("Diff comment command recovery", () => {
  test.describe.configure({ timeout: 120_000 });
  let fixture: Awaited<ReturnType<typeof seedCommandFixture>>;
  test.beforeAll(async ({ browser, request }, info) => {
    test.setTimeout(120_000);
    fixture = await seedCommandFixture(browser, request, info.project.use.baseURL ?? "");
  });
  test.afterAll(async () => {
    await fixture.runtime.close();
  });

  test("diff comments preserve feedback and command identity across retries", async ({ page }) => {
    const frames = await gateCommandFrames(page);
    const { task } = await fixture.createTask();
    await fixture.client.e2e.injectCommitArtifact.mutate({
      projectId: fixture.projectId,
      taskId: task.id,
      sha: SHA,
      branch: "command-recovery",
      message: "Command recovery diff",
      changedFiles: [{ path: "src/recovery.ts", kind: "modified", additions: 1, deletions: 1 }],
    });
    await fixture.openTask(page, task.id);
    const openReview = async () => {
      if (!(await page.getByTestId("diff-review-root").isVisible())) {
        await page.getByText("Command recovery diff", { exact: false }).first().click();
        await page.getByRole("button", { name: "Expand drawer" }).click();
      }
      await expect(page.getByTestId("diff-review-root")).toBeVisible();
    };
    await openReview();
    await exerciseQueuedCommand({
      page,
      taskId: task.id,
      frames,
      procedure: "task.submitReviewComments",
      pendingSelector: 'div[role="status"].text-13',
      pendingTiming: "click",
      remount: openReview,
      prepare: async () => {
        // The comment bar always carries the shared feedback field. This task
        // has no diff snapshot, so it is the only input the review offers;
        // wait for it to mount after the drawer opens or remounts.
        await expect(page.getByRole("textbox", { name: "General comment" })).toBeVisible();
        await fillCommandEditor(page, "Exact diff feedback", '[aria-label="General comment"]');
      },
      submit: () => page.getByTestId("diff-review-submit").click(),
    });
  });
});
