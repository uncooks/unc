import { createElement } from "react";
import { PublicationRetryControl } from "@/components/result-publication-retry";
import type { ResultPublicationView } from "@/server/engine/results/types";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ResultItems, resultDocumentRevisionDiff } from "@/components/result-items";
import { ResultValidationRetry, validationRetryAllowed } from "@/components/result-panel";
import { itemTypeLabel, resultItemOpenTarget } from "@/lib/result-item-presentation";
import { derivePrStatus, type PrStatus } from "@/lib/pr-status";
import {
  acceptedResultChip,
  resultAttemptChip,
  resultAttemptStatusLabel,
} from "@/lib/result-status";
import {
  type ResultTaskAttemptView,
  type ResultTaskItemView,
} from "@/server/engine/results/task-view";
import { readFileSync } from "node:fs";
import path from "node:path";
import { renderedTaskAction, resolveTaskActionAttempt } from "@/lib/task-state/client-actions";
import { taskStateDtoSchema } from "@/lib/task-state/dto";
import { planState } from "../lib/task-state/fixtures/state";
import { replanningInstructionsSchema } from "@/lib/lifecycle-events";
import { deriveTaskAvailableActions } from "@/lib/task-state/action-policy";

describe("result-panel", () => {
  it("captures only feedback when requesting changes, and no draft fields on acceptance", () => {
    const source = readFileSync(path.resolve("src/hooks/use-result-review.ts"), "utf8");
    const [accept, requestChanges] = source.split("const submitChanges =");
    expect(accept).toMatch(/"reviewResult",[\s\S]*?\{ draftFields: \[\] \}/);
    expect(requestChanges).toMatch(
      /"submitReviewComments",[\s\S]*?feedback: trimmed,[\s\S]*?\{ draftFields: \["feedback"\] \}/,
    );
  });

  describe("publication recovery controls", () => {
    const failed: ResultPublicationView = {
      attemptId: "attempt",
      state: "failed",
      retryable: true,
      failure: "Publication retry exhausted",
      designation: null,
    };
    const render = (
      publication: ResultPublicationView,
      options: { pending?: boolean; disabled?: boolean; readOnly?: boolean } = {},
    ) =>
      renderToStaticMarkup(
        createElement(PublicationRetryControl, {
          publication,
          pending: options.pending ?? false,
          disabled: options.disabled ?? false,
          readOnly: options.readOnly,
          onRetry: () => undefined,
        }),
      );

    it("offers the same enabled retry for an eligible exhausted publication", () => {
      const html = render(failed);
      expect(html).toContain("Retry publication");
      expect(html).not.toMatch(/<button[^>]* disabled[ =>]/);
      const panel = readFileSync(path.resolve("src/components/result-panel.tsx"), "utf8");
      const transcript = readFileSync(path.resolve("src/components/chat/result-row.tsx"), "utf8");
      expect(panel).toContain("<ResultPublicationRetry");
      expect(transcript).toContain("<ResultPublicationRetry");
    });
    it("shows the publication failure in the danger color", () => {
      expect(render(failed)).toMatch(
        /<p class="[^"]*text-danger[^"]*"[^>]*>Publication retry exhausted<\/p>/,
      );
    });
    it("explains a blocked cause and keeps its retry disabled", () => {
      const reason = "Repository access blocked; update credentials";
      const html = render({
        ...failed,
        retryable: false,
        failure: reason,
        retryBlockedReason: reason,
      });
      expect(html).toContain(reason);
      expect(html).toContain("Retry publication");
      expect(html).toMatch(/<button[^>]* disabled[ =>]/);
    });
    it("keeps retries inert while pending, unconfirmed, or read-only", () => {
      expect(render(failed, { pending: true })).toMatch(/<button[^>]* disabled[ =>]/);
      expect(render(failed, { disabled: true })).toMatch(/<button[^>]* disabled[ =>]/);
      expect(render(failed, { readOnly: true })).not.toContain("Retry publication");
      expect(render({ ...failed, retryable: false })).not.toContain("Retry publication");
    });
  });

  function item(overrides: Partial<ResultTaskItemView>): ResultTaskItemView {
    return {
      id: "item-id",
      ref: "unc://proj/result/1-1/1",
      position: 0,
      type: "action_receipt",
      role: "supporting",
      title: "Evidence",
      displayMetadata: {},
      documentId: null,
      documentRevisionId: null,
      documentRef: null,
      documentRevisionRef: null,
      baseDocumentRevisionRef: null,
      documentProposalId: null,
      documentProposalRef: null,
      providerObservationId: null,
      providerRevision: null,
      artifactId: null,
      artifactTaskId: null,
      directTaskId: null,
      acceptedResultId: null,
      acceptedResultTaskId: null,
      actionReceiptId: null,
      snapshot: null,
      publishStatus: null,
      publishFailureReason: null,
      publicationRetry: null,
      ...overrides,
    };
  }

  describe("Result evidence open targets", () => {
    it("derives a native revision diff from its frozen base, including an empty base", () => {
      const revision = item({
        type: "document_revision",
        documentId: "doc",
        documentRevisionId: "revision-3",
        documentRef: "unc://proj/document/7",
        documentRevisionRef: "unc://proj/document/7-3",
        baseDocumentRevisionRef: "unc://proj/document/7-1",
        // Stored at submission under the project's previous slug; navigation ignores it.
        displayMetadata: { document: "unc://old-proj/document/7-3" },
      });
      expect(resultDocumentRevisionDiff(revision)).toEqual({
        documentRef: "unc://proj/document/7",
        fromRef: "unc://proj/document/7-1",
        toRef: "unc://proj/document/7-3",
      });
      expect(
        resultDocumentRevisionDiff({ ...revision, baseDocumentRevisionRef: null })?.fromRef,
      ).toBeNull();
      const invalidItems: ResultTaskItemView[] = [
        { ...revision, source: "source unavailable" as const },
        { ...revision, documentRef: null },
        { ...revision, documentRevisionRef: null },
        { ...revision, type: "provider_observation" as const },
      ];
      for (const invalid of invalidItems) expect(resultDocumentRevisionDiff(invalid)).toBeNull();
    });

    it("uses provider URLs for pull request evidence", () => {
      expect(
        resultItemOpenTarget(
          item({
            type: "repository_snapshot",
            snapshot: {
              sourceTaskId: "task-code",
              branch: "result-branch",
              headSha: "a".repeat(40),
              provider: "github",
              prNumber: 42,
              prUrl: "https://github.com/acme/repo/pull/42",
              mergeCommitSha: null,
            },
          }),
        ),
      ).toMatchObject({ href: "https://github.com/acme/repo/pull/42" });
    });

    it("routes direct tasks and related Results through their durable task ids", () => {
      expect(resultItemOpenTarget(item({ type: "task", directTaskId: "task-child" })).href).toBe(
        "/api/go/task/task-child",
      );
      expect(
        resultItemOpenTarget(
          item({
            type: "related_result",
            acceptedResultId: "result-child",
            acceptedResultTaskId: "task-related",
          }),
        ).href,
      ).toBe("/api/go/task/task-related");
    });

    it("keeps receipt identity for the detail dialog", () => {
      expect(
        resultItemOpenTarget(item({ type: "action_receipt", actionReceiptId: "receipt-durable" })),
      ).toEqual({
        href: null,
        dialogArtifact: null,
        commitArtifact: null,
        durableId: "receipt-durable",
      });
    });

    it("sends a diff artifact to the rendered dialog instead of the raw file route", () => {
      // The route serves a diff as pinned text/plain, so a tab shows patch text
      // where the dialog renders the diff. The raw bytes stay reachable through
      // the dialog's own download link.
      expect(
        resultItemOpenTarget(
          item({
            type: "artifact",
            artifactId: "artifact-diff",
            title: "Item title",
            displayMetadata: {
              artifactSnapshot: { type: "diff", title: "changes.diff", seq: 7, refData: {} },
            },
          }),
        ),
      ).toEqual({
        href: null,
        dialogArtifact: { id: "artifact-diff", type: "diff", title: "changes.diff", seq: 7 },
        commitArtifact: null,
        durableId: "artifact-diff",
      });
    });

    it("falls back to the item title and a null seq when the diff snapshot is thin", () => {
      expect(
        resultItemOpenTarget(
          item({
            type: "artifact",
            artifactId: "artifact-diff-thin",
            title: "Item title",
            displayMetadata: { artifactSnapshot: { type: "diff", refData: {} } },
          }),
        ).dialogArtifact,
      ).toEqual({ id: "artifact-diff-thin", type: "diff", title: "Item title", seq: null });
    });

    it("opens reference artifacts where every other row opens them, never in the file dialog", () => {
      const artifact = (type: string, refData: Record<string, string | number>) =>
        resultItemOpenTarget(
          item({
            type: "artifact",
            artifactId: `artifact-${type}`,
            displayMetadata: { artifactSnapshot: { type, taskId: "task-owner", refData } },
          }),
        );
      expect(artifact("commit", { sha: "a".repeat(40) })).toMatchObject({
        href: null,
        dialogArtifact: null,
        commitArtifact: { artifactId: "artifact-commit", taskId: "task-owner" },
      });
      expect(artifact("task", { child_task_id: "task-child" })).toMatchObject({
        href: "/api/go/task/task-child",
        dialogArtifact: null,
      });

      expect(
        resultItemOpenTarget(
          item({
            type: "artifact",
            artifactId: "artifact-pr",
            displayMetadata: {
              artifactSnapshot: { type: "pr", prUrl: "https://github.com/acme/repo/pull/7" },
            },
          }),
        ).href,
      ).toBe("https://github.com/acme/repo/pull/7");
    });

    it("names an artifact row by its kind, not as an artifact", () => {
      const artifact = (type: string) =>
        itemTypeLabel(
          item({ type: "artifact", displayMetadata: { artifactSnapshot: { type, refData: {} } } }),
        );
      expect(artifact("commit")).toBe("commit");
      expect(artifact("pr")).toBe("pull request");
      expect(artifact("html-snippet")).toBe("snippet");
      expect(artifact("memory-updated")).toBe("memory");
      expect(artifact("unknown-kind")).toBe("artifact");
      expect(itemTypeLabel(item({ type: "repository_snapshot" }))).toBe("code");
    });

    it("sends every stored-file artifact type to the dialog, which has a body for each", () => {
      for (const type of ["screenshot", "html-snippet", "file", "markdown"]) {
        expect(
          resultItemOpenTarget(
            item({
              type: "artifact",
              title: "Item title",
              artifactId: `artifact-${type}`,
              displayMetadata: { artifactSnapshot: { type, refData: {} } },
            }),
          ),
        ).toMatchObject({
          href: null,
          dialogArtifact: { id: `artifact-${type}`, type, title: "Item title", seq: null },
        });
      }
    });

    it("opens a frozen Markdown artifact snapshot", () => {
      expect(
        resultItemOpenTarget(
          item({
            type: "artifact",
            artifactId: "markdown",
            displayMetadata: {
              artifactSnapshot: { type: "markdown", refData: { filename: "plan.MD" } },
            },
          }),
        ).dialogArtifact?.type,
      ).toBe("markdown");
    });

    it("falls back to the file body for an artifact whose snapshot names no known type", () => {
      expect(
        resultItemOpenTarget(
          item({
            type: "artifact",
            artifactId: "artifact-unknown",
            displayMetadata: { artifactSnapshot: { refData: {} } },
          }),
        ).dialogArtifact?.type,
      ).toBe("file");
    });

    it("rejects unsafe evidence URLs and prefers trusted local artifact routes", () => {
      expect(
        resultItemOpenTarget(
          item({
            type: "repository_snapshot",
            snapshot: {
              sourceTaskId: "task-code",
              branch: "result-branch",
              headSha: "a".repeat(40),
              provider: "gitlab",
              prNumber: null,
              prUrl: null,
              mergeCommitSha: null,
            },
          }),
          {
            provider: "gitlab",
            number: 1,
            url: "https://127.0.0.1:40000/fixture/repository/-/merge_requests/1",
          },
        ).href,
      ).toBe("/api/go/task/task-code");
      expect(
        resultItemOpenTarget(
          item({
            type: "repository_snapshot",
            snapshot: {
              sourceTaskId: null,
              branch: "result-branch",
              headSha: "a".repeat(40),
              provider: "github",
              prNumber: 42,
              prUrl: "javascript:alert(document.domain)",
              mergeCommitSha: null,
            },
          }),
        ).href,
      ).toBeNull();
      // An artifact never follows a url its own snapshot carries: it has a local
      // id, so it opens in the dialog and the foreign url is never a target.
      expect(
        resultItemOpenTarget(
          item({
            type: "artifact",
            artifactId: "artifact-safe-route",
            displayMetadata: {
              artifactSnapshot: {
                type: "file",
                refData: { url: "https://attacker.example/evidence" },
              },
            },
          }),
        ),
      ).toMatchObject({ href: null, dialogArtifact: { id: "artifact-safe-route", type: "file" } });
      expect(
        resultItemOpenTarget(
          item({
            type: "action_receipt",
            displayMetadata: {
              artifactSnapshot: { type: "receipt", refData: { href: "ftp://example.test/file" } },
            },
          }),
        ).href,
      ).toBeNull();
    });
  });

  describe("Result attempt status labels", () => {
    const attempt = (state: ResultTaskAttemptView["state"]): ResultTaskAttemptView => ({
      id: "attempt-id",
      ref: "unc://proj/result/1-1",
      number: 1,
      state,
      documentApplicationPending: false,
      summary: "Result summary",
      submittedAt: new Date(),
      slackCardWarnings: [],
      items: [],
      validation: {
        id: null,
        roundId: null,
        ref: null,
        required: false,
        status: "not_required",
        reason: null,
        cancelledByMember: false,
      },
      publication: {
        attemptId: "attempt-id",
        state: "not_applicable",
        retryable: false,
        failure: null,
        designation: null,
      },
      reviews: [],
    });

    it.each([
      ["invalidated", "Invalidated"],
      ["changes_requested", "Changes requested"],
    ] as const)("labels %s attempts truthfully", (state, expected) => {
      expect(resultAttemptStatusLabel(attempt(state))).toBe(expected);
    });

    it("keeps member approval separate from acceptance and retired attempts", () => {
      const approved = {
        ...attempt("submitted"),
        memberApproval: { actorUserId: "member", createdAt: new Date() },
      };
      expect(resultAttemptChip(approved)).toMatchObject({
        label: "Approved — awaiting goal integration",
        tone: "attention",
      });
      expect(resultAttemptStatusLabel({ ...approved, state: "accepted" })).toBe("Accepted");
      expect(resultAttemptStatusLabel({ ...approved, state: "invalidated" })).toBe("Invalidated");
    });

    it("labels an unavailable validator without fabricating a failed verdict", () => {
      const unavailable = attempt("submitted");
      unavailable.validation = {
        id: null,
        roundId: null,
        ref: null,
        required: true,
        status: "unavailable",
        reason: "No eligible validator is available for this Result.",
        cancelledByMember: false,
      };
      expect(resultAttemptStatusLabel(unavailable)).toBe("Validation unavailable");
      expect(resultAttemptChip(unavailable)).toMatchObject({ tone: "error" });
    });

    it("reads a member-cancelled validation as awaiting review, amber, not as an error", () => {
      const cancelled = attempt("submitted");
      cancelled.validation = {
        id: null,
        roundId: "round-1",
        ref: null,
        required: true,
        status: "unavailable",
        reason: "Validation cancelled by a project member.",
        cancelledByMember: true,
      };
      expect(resultAttemptChip(cancelled)).toEqual({
        label: "Ready for review",
        className: "chip attention",
        tone: "attention",
      });
    });

    it("offers the drawer's Retry and reason only when validation could not run", () => {
      const unavailable = (cancelledByMember: boolean): ResultTaskAttemptView => ({
        ...attempt("submitted"),
        validation: {
          id: null,
          roundId: "round-1",
          ref: null,
          required: true,
          status: "unavailable",
          reason: cancelledByMember
            ? "Validation cancelled by a project member."
            : "No eligible validator is available for this Result.",
          cancelledByMember,
        },
      });
      const render = (view: ResultTaskAttemptView, retryAllowed = true) =>
        renderToStaticMarkup(
          createElement(ResultValidationRetry, {
            attempt: view,
            retryAllowed,
            disabled: false,
            pending: false,
            onRetry: () => undefined,
          }),
        );
      // A member's cancel: nothing failed, so nothing to retry or explain.
      expect(render(unavailable(true))).toBe("");
      // A validator that could not run keeps both.
      const lost = render(unavailable(false));
      expect(lost).toContain("Retry validation");
      expect(lost).toContain("No eligible validator is available for this Result.");
      // A surface that may not act keeps the reason without the control.
      const readOnly = render(unavailable(false), false);
      expect(readOnly).not.toContain("Retry validation");
      expect(readOnly).toContain("No eligible validator is available for this Result.");
    });

    it("never offers a validation Retry on a Manager task", () => {
      const live = { readOnly: false, managerTask: false, currentAttempt: true, reviewLive: true };
      expect(validationRetryAllowed(live)).toBe(true);
      expect(validationRetryAllowed({ ...live, managerTask: true })).toBe(false);
      expect(validationRetryAllowed({ ...live, readOnly: true })).toBe(false);
      expect(validationRetryAllowed({ ...live, currentAttempt: false })).toBe(false);
      expect(validationRetryAllowed({ ...live, reviewLive: false })).toBe(false);
    });

    it("gives an accepted attempt outside the Result views the accepted chip", () => {
      expect(acceptedResultChip()).toEqual(
        resultAttemptChip({ ...attempt("accepted"), state: "accepted" }),
      );
    });

    it("says the documents are applying, amber, until the apply effect settles", () => {
      const applying = { ...attempt("submitted"), documentApplicationPending: true };
      expect(resultAttemptChip(applying)).toEqual({
        label: "Applying changes",
        className: "chip attention",
        tone: "attention",
      });
      expect(resultAttemptStatusLabel({ ...applying, state: "accepted" })).toBe("Applying changes");
      expect(resultAttemptStatusLabel({ ...applying, state: "invalidated" })).toBe("Invalidated");
      expect(resultAttemptChip(attempt("submitted")).label).toBe("Ready for review");
    });
  });
});

describe("plan-approval-view", () => {
  function approvalState(planId: string, revision: number) {
    return taskStateDtoSchema.parse({
      ...planState({
        revision,
        planGate: "awaiting_user",
        currentPlanId: planId,
        attention: [],
      }),
      availableActions: [
        {
          kind: "approve_plan",
          expectedRevision: revision,
          ownerKind: "plan",
          ownerId: planId,
        },
        {
          kind: "reject_plan",
          expectedRevision: revision,
          ownerKind: "plan",
          ownerId: planId,
        },
      ],
    });
  }

  describe("PlanApprovalView exact action binding", () => {
    const source = readFileSync(
      path.resolve(process.cwd(), "src/components/plan-approval-view.tsx"),
      "utf8",
    );
    const validationRequest = readFileSync(
      path.resolve(process.cwd(), "src/hooks/use-plan-validation-request.ts"),
      "utf8",
    );
    const cancelHook = readFileSync(
      path.resolve(process.cwd(), "src/hooks/use-cancel-validation.ts"),
      "utf8",
    );

    it("looks up both buttons with the rendered plan id", () => {
      expect(source).toContain('renderedTaskAction(snapshot?.taskState, "approve_plan", plan.id)');
      expect(source).toContain('renderedTaskAction(snapshot?.taskState, "reject_plan", plan.id)');
    });

    it("offers a way to start another pass in every non-running validation state", () => {
      // The click sends the plan kind on a witness built from the same snapshot
      // the footer was rendered from, through the hook the status line shares.
      expect(source).toContain("usePlanValidationRequest({");
      expect(validationRequest).toContain('kind: "plan"');
      expect(validationRequest).toContain("validationRequestFromSnapshot({");
      // Three reachable states, three ways out: a first pass, a re-run beside the
      // findings of a completed one, and a re-run of an errored one. Only a pass
      // in flight has none.
      expect(source).toContain('data-testid="plan-validate"');
      expect(source).toContain('data-testid="plan-validate-again"');
      expect(source).toContain('data-testid="plan-validation-unavailable"');
      expect(source).toContain('data-testid="plan-validation-retry"');
      expect(source).toContain("Validation unavailable");
      expect(source).toContain('variant={validationErrored ? "destructive" : "outline"}');
      // Nothing in the control consults the effort dial beyond the attempt hint,
      // which is what makes it work at `off` and past the budget.
      expect(source).toContain("validationAttemptHint(planAttempts + 1, validationEffort)");
    });

    it("rejects a stale body paired with replacement actions", () => {
      const state = approvalState("plan-new", 13);
      expect(renderedTaskAction(state, "approve_plan", "plan-old")).toBeNull();
      expect(renderedTaskAction(state, "reject_plan", "plan-old")).toBeNull();
      expect(renderedTaskAction(state, "approve_plan", "plan-new")).toMatchObject({
        expectedRevision: 13,
        ownerId: "plan-new",
      });
    });

    it("binds cancellation and all verdict decisions to the exact active round", () => {
      expect(source).toContain(
        "const activeValidationRoundId = approvalGate?.postCancellation?.roundId ?? null",
      );
      expect(source).toContain("const roundId = approvalGate?.postCancellation?.roundId");
      expect(source).toContain('cancelRound(roundId, { targetKind: "plan", planId: plan.id })');
      expect(cancelHook).toMatch(
        /mutate\(\{ projectId, taskId, roundId, target, commandId: attemptRef\.current\.commandId \}\)/,
      );
      for (const [handler, kind, action] of [
        ["const rejectPlan =", "rejectPlan", "rejectAction"],
        ["const onApprove =", "approvePlan", "approveAction"],
      ] as const) {
        const submit = source.split(handler)[1]?.split("\n  };")[0] ?? "";
        expect(submit).toContain("validationRoundId: activeValidationRoundId");
        expect(submit).toContain(`action: ${action}`);
        expect(submit).toContain(`kind: "${kind}"`);
        expect(submit).toContain("input: { ...input, commandId }");
      }
      expect(source).not.toContain("approveAndQueue");
      expect(source).not.toContain("generalQueues");
      // Sending comments moves no owner and binds to the Plan rather than the round.
      const send = source.split("submit: async ({ comments }) => {")[1]?.split("\n  });")[0] ?? "";
      expect(send).toContain("const input = { projectId, taskId, planId: plan.id, comments }");
      expect(send).toContain('kind: "commentOnPlan"');
      expect(send).toContain("input: { ...input, commandId }");
      expect(send).not.toContain("validationRoundId");
    });

    it("uses the post-cancellation gate for enablement and keeps outside refusals disabled", () => {
      expect(source).toContain(
        "const decisionGate = approvalGate?.postCancellation ?? approvalGate",
      );
      expect(source).toContain(
        'renderedTaskAction(approvalGate.postCancellation, "approve_plan", plan.id)',
      );
      expect(source).toContain(
        'renderedTaskAction(approvalGate.postCancellation, "reject_plan", plan.id)',
      );
      expect(source).toContain("validationSlice === undefined ||");
      expect(source).toContain("approvalGate === undefined ||");
      expect(source).toContain("decisionGate?.open === false");
      expect(source).toContain(
        "const approveBlocked = !readiness.canDecidePlan || gateBlocked || approveAction === null",
      );
      expect(source).not.toMatch(/queues=\{/);
      expect(source).toMatch(
        /disabled=\{\s*approveBlocked\s*\|\|\s*sending\s*\|\|\s*cancelValidation\.isPending\s*\|\|\s*anchors\.length > 0\s*\|\|\s*!note\.empty\s*\|\|\s*note\.uploading\s*\}/,
      );
    });

    it("gates Reject only on what the server's rejection checks, never on the findings gate", () => {
      const rejectBlocked = /const rejectBlocked =([^;]*);/.exec(source)?.[1] ?? "";
      expect(rejectBlocked).toContain("!readiness.canDecidePlan");
      expect(rejectBlocked).toContain("approvalGate === undefined");
      expect(rejectBlocked).toContain("rejectAction === null");
      expect(rejectBlocked).not.toContain("gateBlocked");
      expect(rejectBlocked).not.toContain("decisionGate");
    });

    it("keeps plan controls on the confirmed-once gate and captures rejection drafts", () => {
      expect(source).not.toContain("readiness.actionsConfirmed");
      expect(source).not.toContain("outbox.onRefused");
      expect(source).not.toContain("commandOverlay.onSettled");
      const controller = readFileSync(path.resolve("src/lib/plan-approval-controller.ts"), "utf8");
      const command = source.split("const rejectPlan =")[1]?.split("const dialogNote =")[0] ?? "";
      const reject = source.split("const onReject =")[1]?.split("const onApprove =")[0] ?? "";
      const filled =
        source.split("function filledComments(")[1]?.split("function planCommentLimits(")[0] ?? "";

      // Both hosts read the Plan's draft before creating the exact outbox payload.
      expect(source).toContain("draftStore.planApproval(plan.id)");
      expect(controller).toContain("this.owner = `plan:${planId}`");
      expect(controller).toContain("this.store.get(this.owner).comments");
      expect(filled).toMatch(/\.filter\(\(\{ body \}\) => !isBlankMarkdown\(body\)\)/);
      expect(filled).toContain(".map(({ quote, body }) => ({ quote, body }))");
      expect(reject).toContain("const comments = filledComments(controller.comments())");
      expect(reject).toContain("const markdown = note.commit()");
      expect(reject).toContain("const feedback = isBlankMarkdown(markdown) ? undefined : markdown");
      expect(reject).toContain("if (!feedback && comments.length === 0)");
      expect(reject).toContain("controller.setRejectHost(host)");
      expect(source).toContain("const rejectOpen = rejectHost === host");
      expect(controller).toContain('this.store.set(this.owner, "rejectDialog", host ?? "")');
      expect(reject).toMatch(
        /if \(bodyView !== "new" && comments.length\) \{\s*switchToNew\(\);\s*return;/,
      );
      expect(source).toContain(
        'if (!draftStore.trayNotes.holdSwitch(controller.owner)) onBodyModeChange?.("new")',
      );

      expect(reject).toContain("if (rejectProcessBlocked || controller.isBlocked()) return");
      expect(command).toContain("if (!rejectAction || rejectProcessBlocked) return");
      expect(source).toContain(
        "!canComment || rejectBlocked || sending || cancelValidation.isPending",
      );
      expect(controller).toContain("this.store.trayNotes.isUploading(this.owner)");
      expect(command).toContain("ownerRef: plan.id");
      expect(command).toContain('surface: "plan"');
      expect(command).toContain("...(feedback ? { feedback } : {})");
      expect(command).toContain("...(comments.length ? { comments } : {})");
      expect(command).toContain('[feedback, ...comments.map(({ body }) => body)].join("\\n\\n")');
      expect(source).toContain("uploadOwnership.track(text, enqueue, controller.heldText)");
      expect(command).toMatch(
        /draftFields: dialog\s*\? \["comments", "rejectFeedback", "rejectDialog"\]\s*:\s*\["comments", "note"\]/,
      );
      expect(command).not.toContain("onDecide");

      // Identity is retained for an identical payload and released on settlement.
      expect(source).toContain("controller.run(kind, jsonPayload(payload)");
      expect(source).toContain('await submitPlan(\n      "rejectPlan",\n      input,');
      expect(controller).toContain("canonicalClientCommandPayload(payload)");
      expect(controller).toContain("saved?.key === key ? saved.id : crypto.randomUUID()");
      expect(controller).toMatch(/this.attempts.set\(kind, \{ key, id \}\);\s*await queue\(id\)/);
      expect(controller).toContain("if (attempt.id === commandId) this.attempts.delete(kind)");
    });

    it("keeps cancellation accessible and exposes pending and error states", () => {
      expect(source).toContain('aria-label="Cancel validation"');
      expect(source).toContain('data-testid="plan-cancel-validation"');
      expect(source).toMatch(
        /data-testid="plan-cancel-validation"\s+disabled=\{\s*!readiness\.canDecidePlan \|\|\s*activeValidationRoundId === null \|\|\s*cancelValidation\.isPending\s*\}/,
      );
      expect(source).toContain("const readiness = useTaskDetailReadiness(projectId, taskId)");
      expect(source).toMatch(
        /if \(!roundId \|\| !readiness\.canDecidePlan\) return;\s*cancelRound\(/,
      );
      expect(source).not.toContain("Cancelling…");
      expect(source).toContain('role="alert"');
      expect(source).toContain("Cancellation failed: ${cancelValidation.error.message}");
    });

    it("uses the validation slice and invalidates response-recovery projections", () => {
      expect(source).toContain(
        'const PLAN_ACTION_SLICES = ["agents", "validation", "projectSetup"]',
      );
      expect(source).toContain("validationSlice?.browserValidationGates.plan");
      for (const query of [
        "utils.task.snapshot.invalidate({ projectId, taskId })",
        "utils.task.planSlice.invalidate({ projectId, taskId })",
        "utils.task.getValidationTarget.invalidate()",
        "utils.task.list.invalidate({ projectId })",
      ]) {
        expect(source).toContain(query);
      }
      expect(source).not.toContain("trpc.task.browserValidationGate");
      expect(source).toContain("onSettled: invalidatePlanSurface,");
      expect(cancelHook).toContain(
        'void onSettled();\n      toast.success("Validation cancelled")',
      );
      expect(cancelHook).toContain("void onSettled();\n      toast.error(error.message)");
    });
  });
});

describe("request-replanning", () => {
  describe("Return to planning dialog", () => {
    it("binds execution to the exact current Plan and hides historical actions", () => {
      const actions = deriveTaskAvailableActions(
        {
          phase: "execute",
          outcome: null,
          planGate: "none",
          assessMode: "none",
          currentPlanId: "current",
          deliverableReviewOwner: null,
          pendingUserQuestionIds: [],
          pendingRuntimeInputEffectIds: [],
        },
        { planApprovalStatus: "approved" },
        new Set(),
        false,
        { errorArchived: false },
      );
      const current = renderedTaskAction(
        { availableActions: actions },
        "request_replanning",
        "current",
      );
      expect(current).toEqual({
        kind: "request_replanning",
        ownerKind: "plan",
        ownerId: "current",
      });
      expect(
        renderedTaskAction({ availableActions: actions }, "request_replanning", "history"),
      ).toBeNull();
      if (!current) throw new Error("missing action");
      const attempt = resolveTaskActionAttempt(null, current, () => "command");
      expect(resolveTaskActionAttempt(attempt, current, () => "different")).toBe(attempt);
    });
    it("reads final editor text synchronously and limits bytes, not characters", () => {
      const source = readFileSync("src/components/request-replanning.tsx", "utf8");
      expect(source).toContain("editor.current?.getMarkdown()");
      expect(source).toContain(
        "if (!readiness.actionsConfirmed || submitting.current || uploading) return",
      );
      expect(source).toContain("const readiness = useTaskDetailReadiness(projectId, taskId)");
      expect(source).toMatch(
        /disabled=\{!readiness\.actionsConfirmed \|\| empty \|\| busy \|\| uploading\}\s+onClick=\{\(\) => \{\s*void submit\(\);\s*\}\}\s+data-testid="confirm-replanning"/,
      );
      expect(source).toContain("onEmptyChange={setEmpty}");
      expect(source).toContain("taskActionAttemptAfterFailure");
      expect(source).toContain("trpc.task.actions.useQuery({ projectId, taskId })");
      expect(source).not.toContain("useNormalizedTaskSnapshot");
      expect(replanningInstructionsSchema.safeParse("🙂".repeat(1536)).success).toBe(true);
      expect(replanningInstructionsSchema.safeParse("🙂".repeat(1537)).success).toBe(false);
      expect(replanningInstructionsSchema.safeParse("\n\t").success).toBe(false);
    });
    // One mount, and the component says why: it speaks for the task the page is
    // already on, and the policy scopes it to `state.currentPlanId`. A historical
    // plan has no footer of its own, so a drawer variant would have nothing to
    // act on.
    it("mounts the control once, in the right sidebar's footer", () => {
      const sidebar = readFileSync("src/components/app-sidebar-right.tsx", "utf8");
      expect(sidebar).toContain("<RequestReplanning projectId={projectId} taskId={taskId} />");
      expect(sidebar.match(/<RequestReplanning/g)).toHaveLength(1);
      expect(sidebar).not.toContain("planId={displayedPlan.id}");
      expect(readFileSync("src/components/unc-ref/plan-body.tsx", "utf8")).not.toContain(
        "RequestReplanning",
      );
      expect(readFileSync("src/components/unc-ref/task-body.tsx", "utf8")).not.toContain(
        "RequestReplanning",
      );
    });
  });
});

const codeItem: ResultTaskItemView = {
  id: "item-code",
  ref: "unc://proj/result/1-1/1",
  position: 0,
  type: "repository_snapshot",
  role: "primary",
  title: "result-branch",
  displayMetadata: {},
  documentId: null,
  documentRevisionId: null,
  documentRef: null,
  documentRevisionRef: null,
  baseDocumentRevisionRef: null,
  documentProposalId: null,
  documentProposalRef: null,
  providerObservationId: null,
  providerRevision: null,
  artifactId: null,
  artifactTaskId: null,
  directTaskId: null,
  acceptedResultId: null,
  acceptedResultTaskId: null,
  actionReceiptId: null,
  snapshot: {
    sourceTaskId: "task-code",
    branch: "result-branch",
    headSha: "a".repeat(40),
    provider: "github",
    prNumber: 42,
    prUrl: "https://github.com/acme/repo/pull/42",
    mergeCommitSha: null,
  },
  publishStatus: null,
  publishFailureReason: null,
  publicationRetry: null,
};

const attempt: ResultTaskAttemptView = {
  id: "attempt-1",
  ref: "unc://proj/result/1-1",
  number: 1,
  state: "submitted",
  documentApplicationPending: false,
  summary: "Result summary",
  submittedAt: new Date(),
  slackCardWarnings: [],
  items: [codeItem],
  validation: {
    id: null,
    roundId: null,
    ref: null,
    required: false,
    status: "not_required",
    reason: null,
    cancelledByMember: false,
  },
  publication: {
    attemptId: "attempt-1",
    state: "not_applicable",
    retryable: false,
    failure: null,
    designation: null,
  },
  reviews: [],
};

const render = (prStatus?: (pullRequestNumber: number) => PrStatus | undefined) =>
  renderToStaticMarkup(
    createElement(ResultItems, { attempt, projectId: "proj", taskId: "task", prStatus }),
  );

describe("Result code item PR status", () => {
  it.each([
    [{ ci_tests: "failure", ci_tests_err: "tests" }, undefined, "red", "CI / merge issues"],
    [{ ci_tests: "running" }, undefined, "green-pulse", "CI in progress"],
    [{ ci_tests: "success" }, undefined, "green", "All checks passing"],
    [{}, "merged" as const, "green-pale", "PR merged"],
    [{}, "closed" as const, "gray", "PR closed"],
  ])("shows %j / %s as %s after the PR number", (refData, event, mark, label) => {
    const asked: number[] = [];
    const html = render((number) => {
      asked.push(number);
      return derivePrStatus(refData, event);
    });
    expect(asked).toEqual([42]);
    expect(html).toContain("PR #42");
    expect(html).toMatch(
      new RegExp(`data-testid="result-item-pr-status" data-mark="${mark}"[^>]*>.*${label}</span>`),
    );
    expect(html.indexOf("PR #42")).toBeLessThan(html.indexOf(label));
  });

  it("shows no status without CI data or a receipt, or without an artifacts host", () => {
    expect(render(() => derivePrStatus({}, undefined))).not.toContain("result-item-pr-status");
    expect(render()).not.toContain("result-item-pr-status");
    expect(render()).toContain("PR #42");
  });
});

describe("Result item focus", () => {
  const supporting: ResultTaskItemView = {
    ...codeItem,
    id: "item-support",
    ref: "unc://proj/result/1-1/2",
    position: 1,
    role: "supporting",
    title: "support-branch",
  };
  const focus = (focusItemRef: string) =>
    renderToStaticMarkup(
      createElement(ResultItems, {
        attempt: { ...attempt, items: [codeItem, supporting] },
        projectId: "proj",
        taskId: "task",
        focusItemRef,
      }),
    );

  it("marks the exact item a ref names, among the primary items", () => {
    const html = focus(codeItem.ref);
    expect(html.match(/data-focused="true"/g)).toHaveLength(1);
    // The focused row is the primary one, ahead of the fold.
    const fromFocus = html.slice(html.indexOf('data-focused="true"'));
    expect(fromFocus.indexOf("result-branch")).toBeGreaterThan(-1);
    expect(fromFocus.indexOf("result-branch")).toBeLessThan(fromFocus.indexOf("result-items-more"));
    // The fold stays closed for a primary focus.
    expect(html).not.toContain("support-branch");
  });

  it("opens the supporting fold for an item inside it and marks that item", () => {
    const html = focus(supporting.ref);
    expect(html).toContain("support-branch");
    expect(html.match(/data-focused="true"/g)).toHaveLength(1);
    expect(html.indexOf('data-focused="true"')).toBeGreaterThan(
      html.indexOf('data-testid="result-items-more"'),
    );
  });
});
