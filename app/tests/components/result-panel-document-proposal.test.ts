import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { useResultPublicationRetry } from "@/hooks/use-result-publication-retry";
import type { useTaskCommand } from "@/hooks/use-task-command";
import type {
  ResultMergeIssue,
  ResultTaskItemView,
  ResultTaskView,
} from "@/server/engine/results/task-view";

type HookValue = object | string | number | boolean | null | undefined;

const mocks = vi.hoisted(() => ({
  stateful: false,
  stateIndex: 0,
  refIndex: 0,
  states: [] as HookValue[],
  refs: [] as { current: HookValue }[],
  confirmed: true,
  canRetry: true,
  pending: false,
  persisting: false,
  prepare: vi.fn<(input: object) => Promise<PublicationChoice[]>>(),
  invalidateNamed: vi.fn(),
  revoke: vi.fn<(input: object) => Promise<{ ok: true }>>(),
  retry: vi.fn<(input: object) => Promise<{ requeuedDocuments: number }>>(),
  publicationSuccess: null as
    | ((response: { status: "queued" | "blocked"; reason: string | null }) => void)
    | null,
  feedback: "",
  openProposal: vi.fn(),
  openRevision: vi.fn(),
  openUnc: vi.fn(),
  enqueue: vi.fn<ReturnType<typeof useTaskCommand>["enqueue"]>(() =>
    Promise.resolve({ ok: true, id: "command-1" }),
  ),
  enqueueAndWait: vi.fn(),
  discard: vi.fn(),
}));

function preparationNonce(): string {
  const input = mocks.prepare.mock.calls.at(-1)?.[0];
  if (!input || !("requestNonce" in input) || typeof input.requestNonce !== "string")
    throw new Error("publication preparation nonce missing");
  return input.requestNonce;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: vi.fn(),
    useInsertionEffect: (effect: () => void) => {
      effect();
    },
    useCallback: <T>(callback: T) => callback,
    useSyncExternalStore: <T>(
      _subscribe: (listener: () => void) => () => void,
      getSnapshot: () => T,
    ) => getSnapshot(),
    useMemo: <T>(factory: () => T) => factory(),
    useId: () => "publication-choice-group",
    useRef: <T>(initial: T) => {
      if (!mocks.stateful) return { current: initial };
      const index = mocks.refIndex++;
      mocks.refs[index] ??= { current: initial as HookValue };
      return mocks.refs[index] as { current: T };
    },
    useState: <T>(initial: T | (() => T)) => {
      const value = () => (typeof initial === "function" ? (initial as () => T)() : initial);
      if (!mocks.stateful) return [value(), vi.fn()];
      const index = mocks.stateIndex++;
      if (!(index in mocks.states)) mocks.states[index] = value() as HookValue;
      return [
        mocks.states[index] as T,
        (next: T | ((current: T) => T)) => {
          mocks.states[index] = (
            typeof next === "function"
              ? (next as (current: T) => T)(mocks.states[index] as T)
              : next
          ) as HookValue;
        },
      ];
    },
  };
});

vi.mock("@/contexts/transcript-row-state", async () => {
  const { useState } = await import("react");
  return {
    useTranscriptDisclosure: () => useState(false),
    useRetainTranscriptRow: () => undefined,
  };
});

// The upload owner calls tRPC for deletes; the view under test sends nothing.
vi.mock("@/hooks/use-composer-upload-ownership", () => ({
  useComposerUploadOwnership: () => null,
}));
// Cross-surface request sharing is covered in validation-status-buttons.test.ts.
vi.mock("@/hooks/use-validation-request-pending", () => ({
  useValidationRequestPending: () => false,
}));
vi.mock("@/components/providers", () => {
  const mutation = () => ({ mutate: vi.fn(), isPending: false });
  return {
    trpc: {
      useUtils: () => ({
        task: {
          snapshot: { invalidate: vi.fn() },
          resultSlice: { invalidate: vi.fn() },
        },
        project: { getResultView: { invalidate: mocks.invalidateNamed } },
      }),
      task: {
        prepareResultDocumentPublication: { useMutation: () => ({ mutateAsync: mocks.prepare }) },
        revokeResultDocumentPublication: { useMutation: () => ({ mutateAsync: mocks.revoke }) },
        retryResultDocumentPublication: { useMutation: () => ({ mutateAsync: mocks.retry }) },
        reviewResult: { useMutation: mutation },
        submitReviewComments: { useMutation: mutation },
        requestValidation: { useMutation: mutation },
        retryResultValidation: { useMutation: mutation },
        retryResultPublication: {
          useMutation: (options: { onSuccess: NonNullable<typeof mocks.publicationSuccess> }) => {
            mocks.publicationSuccess = options.onSuccess;
            return mutation();
          },
        },
      },
    },
  };
});
vi.mock("@/hooks/use-task-command", () => ({
  useTaskCommand: () => ({
    entries: [],
    pending: mocks.pending,
    persisting: mocks.persisting,
    enqueue: mocks.enqueue,
    enqueueAndWait: mocks.enqueueAndWait,
    discard: mocks.discard,
  }),
}));
vi.mock("@/components/comments/comment-layers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/comments/comment-layers")>()),
  useCommentLayer: vi.fn(),
}));
vi.mock("@/components/command-draft-provider", () => ({
  useCommandDraftState: <T>(_owner: string, field: string, initial: T) => [
    field === "feedback" ? mocks.feedback : initial,
    vi.fn(),
  ],
  useCommandDraftStore: () => ({
    set: vi.fn(),
    subscribe: vi.fn(),
    trayNotes: {
      isEmpty: () => !mocks.feedback,
      isUploading: () => false,
      commit: () => mocks.feedback,
      flush: () => mocks.feedback,
    },
  }),
}));
vi.mock("@/hooks/use-task-detail-readiness", () => ({
  useTaskDetailReadiness: () => ({
    actionsConfirmed: mocks.confirmed,
    canRetryResult: mocks.canRetry,
  }),
}));
vi.mock("@/hooks/use-task-entity-cache", () => ({
  useNormalizedTaskSnapshot: () => ({ data: undefined }),
}));
vi.mock("@/hooks/use-task-heavy-slices", () => ({
  useTaskHeavySlices: () => ({ data: undefined, sliceStates: { actions: { data: {} } } }),
}));
vi.mock("@/hooks/use-custom-link-interceptor", () => ({
  useCustomLinkInterceptor: () => ({
    onClickCapture: vi.fn(),
    onTouchStartCapture: vi.fn(),
    onTouchEndCapture: vi.fn(),
    onTouchMoveCapture: vi.fn(),
  }),
}));
vi.mock("@/contexts/unc-link", () => ({ useUncLink: () => ({ open: mocks.openUnc }) }));
vi.mock("@/contexts/diff-drawer", () => ({ useDiffDrawerContext: () => null }));
vi.mock("@/contexts/memory-link", () => ({ useMemoryLinkContext: () => null }));
vi.mock("@/contexts/document-diff-drawer", () => ({
  useDocumentDiffDrawer: () => ({
    openDocumentProposalDiff: mocks.openProposal,
    openDocumentRevisionDiff: mocks.openRevision,
  }),
}));

vi.mock("@/hooks/use-now", () => ({ useNow: () => new Date("2026-10-24T00:00:00Z") }));

import { deferred } from "../helpers/client-commands";
import { flushMicrotasks as flushComponentMicrotasks } from "../helpers/upload-ownership";
import {
  ResultPublicationConfirmation,
  publicationChoiceKey,
  type PublicationChoice,
} from "@/components/result-publication-confirmation";
import { ResultPublicationManagement } from "@/components/result-publication-management";
import { PublicationManagementControls } from "@/components/result-publication-controls";
import type { EnqueueResult } from "@/lib/command-outbox";
import { ResultPanel } from "@/components/result-panel";
import { resultDocumentProposalRef } from "@/components/result-items";
import { ResultDecisions, ResultMergeIssueText } from "@/components/result-decisions";
import type { SplitButtonItem } from "@/components/ui/split-button";

function item(overrides: Partial<ResultTaskItemView> = {}): ResultTaskItemView {
  return {
    id: "item-1",
    ref: "unc://docs/result/4-2/1",
    position: 1,
    type: "document_proposal",
    role: "primary",
    title: "Proposed guide",
    displayMetadata: { ref: "unc://docs/document/7/proposal/3" },
    documentId: "document-id",
    documentRevisionId: null,
    documentRef: null,
    documentRevisionRef: null,
    baseDocumentRevisionRef: null,
    documentProposalId: "proposal-id",
    documentProposalRef: "unc://docs/document/7/proposal/3",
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

function result(itemValue: ResultTaskItemView): ResultTaskView {
  return {
    id: "result-id",
    ref: "unc://docs/result/4",
    wire: "result-4",
    cycle: 1,
    state: "open",
    acceptedAt: null,
    acceptanceCause: null,
    canMemberComplete: false,
    canMemberAccept: false,
    memberAcceptRequiresMerge: false,
    memberAcceptBlock: null,
    canMemberAcceptAndMerge: false,
    memberMergeAwaitsPublication: null,
    mergePending: false,
    mergeIssue: null,
    canMemberAcceptAndPublish: false,
    canMemberAcceptAndClose: false,
    currentAttemptId: "attempt-id",
    currentAttemptRef: "unc://docs/result/4-2",
    attempts: [
      {
        id: "attempt-id",
        ref: "unc://docs/result/4-2",
        number: 2,
        state: "submitted",
        documentApplicationPending: false,
        summary: "Review the proposed document.",
        submittedAt: new Date("2026-09-17T00:00:00Z"),
        slackCardWarnings: [],
        items: [itemValue],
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
      },
    ],
  };
}

const RENDERABLE = new Set([
  "CommentBar",
  "ControlHint",
  "CommentNavigator",
  "ActionButton",
  "ResultItems",
  "ResultItemList",
  "ResultItemRow",
  "ResultItemLine",
  "ResultItemLineBody",
]);

function findSplitButtonItems(node: ReactNode): SplitButtonItem[] | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    const props = child.props as {
      items?: SplitButtonItem[];
      decisions?: ReactNode;
      children?: ReactNode;
    };
    if (typeof child.type === "function" && child.type.name === "SplitButton") return props.items;
    const nested = findSplitButtonItems(props.children) ?? findSplitButtonItems(props.decisions);
    if (nested) return nested;
  }
  return undefined;
}

function acceptMenu(view: ResultTaskView): SplitButtonItem[] {
  const tree = ResultDecisions({
    projectId: "project-1",
    taskId: "task-1",
    result: view,
    attempt: attemptOf(view),
    reviewTarget: {
      resultId: view.id,
      attemptId: "attempt-id",
      action: { kind: "reject_deliverable", ownerKind: "result", ownerId: "attempt-id" },
      acceptAction: { kind: "accept_deliverable", ownerKind: "result", ownerId: "attempt-id" },
    },
    context: null,
  });
  const items = findSplitButtonItems(tree);
  if (!items) throw new Error("accept split button missing");
  return items;
}

function findComponent(node: ReactNode, name: string): ReactElement | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    if (typeof child.type === "function" && child.type.name === name) return child;
    const { children, decisions, surfaceNote } = child.props as Record<string, ReactNode>;
    const nested =
      findComponent(children, name) ??
      findComponent(decisions, name) ??
      findComponent(surfaceNote, name);
    if (nested) return nested;
  }
  return undefined;
}

function findTestId(node: ReactNode, testId: string): ReactElement | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    const element = child as ReactElement<object>;
    if ((element.props as { "data-testid"?: string })["data-testid"] === testId) return element;
    if (typeof element.type === "function" && RENDERABLE.has(element.type.name)) {
      const renderComponent = element.type as (props: object) => ReactNode;
      const rendered = renderComponent(element.props);
      const inside = findTestId(rendered, testId);
      if (inside) return inside;
    }
    const nested = findTestId((element.props as { children?: ReactNode }).children, testId);
    if (nested) return nested;
  }
  return undefined;
}

/** The panel takes the attempt from its host now; these cases pick it the same
 *  way `ResultBody` does. */
function attemptOf(result: ResultTaskView, attemptId?: string) {
  const attempt = result.attempts.find((item) => item.id === attemptId) ?? result.attempts.at(-1);
  if (!attempt) throw new Error("attempt fixture missing");
  return attempt;
}

describe("Result document proposal rows", () => {
  beforeEach(resetReviewMocks);

  it("keeps the decision component mounted but read-only when the Result becomes history", () => {
    const view = result(item());
    const tree = ResultPanel({
      projectId: "project-1",
      taskId: "task-1",
      result: view,
      attempt: attemptOf(view),
      readOnly: true,
    });
    const decisions = findComponent(tree, "ResultDecisions") as
      | ReactElement<Parameters<typeof ResultDecisions>[0]>
      | undefined;
    expect(decisions?.props.readOnly).toBe(true);
  });

  it("notes Slack's card warning in the submission only when the attempt has one", () => {
    const render = (warned: boolean) => {
      const view = result(item());
      const attempt = {
        ...attemptOf(view),
        slackCardWarnings: warned ? (["rich_preview_type_unsupported"] as const).slice() : [],
      };
      return ResultPanel({ projectId: "project-1", taskId: "task-1", result: view, attempt });
    };
    const note = findTestId(render(true), "result-slack-card-warning") as
      | ReactElement<{ children: string; role: string }>
      | undefined;
    expect(note?.props.role).toBe("status");
    expect(note?.props.children).toContain("does not declare the Task Work Object type");
    expect(findTestId(render(false), "result-slack-card-warning")).toBeUndefined();
  });

  it.each(["accept", "changes"] as const)(
    "closes a Result drawer on %s persistence and records its refusal reopen target",
    async (decision) => {
      const view = { ...result(item()), canMemberAccept: true };
      const onClose = vi.fn();
      const rendered = ResultPanel({
        projectId: "project-1",
        taskId: "task-1",
        result: view,
        attempt: attemptOf(view),
        reviewTarget: {
          resultId: view.id,
          attemptId: "attempt-id",
          action: { kind: "reject_deliverable", ownerKind: "result", ownerId: "attempt-id" },
          acceptAction: { kind: "accept_deliverable", ownerKind: "result", ownerId: "attempt-id" },
        },
        onClose,
      });
      const decisions = findComponent(rendered, "ResultDecisions") as
        | ReactElement<Parameters<typeof ResultDecisions>[0]>
        | undefined;
      if (!decisions) throw new Error("drawer decisions missing");
      expect(decisions.props.onClose).toBe(onClose);
      mocks.feedback = "Exact requested changes";
      const tree = ResultDecisions(decisions.props);
      const saved = deferred<EnqueueResult>();
      mocks.enqueue.mockReturnValueOnce(saved.promise);
      if (decision === "accept") {
        const accept = findComponent(tree, "SplitButton") as
          | ReactElement<{ onPrimary: () => void }>
          | undefined;
        if (!accept) throw new Error("Accept missing");
        accept.props.onPrimary();
      } else {
        const changes = findTestId(tree, "result-request-changes-submit") as
          | ReactElement<{ onClick: () => void }>
          | undefined;
        if (!changes) throw new Error("Request changes missing");
        changes.props.onClick();
      }
      expect(onClose).not.toHaveBeenCalled();
      expect(mocks.enqueue.mock.calls[0]?.[4]).toEqual({ reopen: attemptOf(view).ref });
      expect(mocks.enqueue.mock.calls[0]?.[5]).toEqual({
        draftFields: decision === "changes" ? ["feedback"] : [],
      });
      saved.resolve({ ok: true, id: "command-1" });
      await saved.promise;
      await flushComponentMicrotasks();
      expect(onClose).toHaveBeenCalledOnce();
      expect(mocks.enqueueAndWait).not.toHaveBeenCalled();
    },
  );

  it("keeps a required feedback field in the tray without autofocus and explains the length limit", () => {
    const view = { ...result(item()), canMemberAccept: true };
    mocks.feedback = "x".repeat(8193);
    const tree = renderDecisions(view);
    expect(findComponent(tree, "SurfaceNoteField")?.props).toMatchObject({
      required: true,
      ariaLabel: "Requested changes",
    });
    expect(findComponent(tree, "SurfaceNoteField")?.props).not.toMatchObject({ autoFocus: true });
    expect(findComponent(tree, "CommentBar")?.props).toMatchObject({
      disabledReason: "Feedback must be 8,192 characters or fewer.",
    });
    const action = findTestId(tree, "result-request-changes-submit") as
      | ReactElement<{ disabled: boolean; "aria-describedby"?: string }>
      | undefined;
    expect(action?.props.disabled).toBe(true);
    expect(action?.props["aria-describedby"]).toBeTruthy();
  });

  it("offers Accept and publish to Canvas only when the view allows it", () => {
    const base = { ...result(item()), canMemberAccept: true };
    expect(acceptMenu(base)).toEqual([]);
    const tree = renderDecisions({ ...base, canMemberAcceptAndPublish: true });
    const publish = findComponent(tree, "SplitButton") as
      | ReactElement<{
          primaryLabel: string;
          onPrimary: () => void;
          items: SplitButtonItem[];
          variant?: string;
          tone?: string;
        }>
      | undefined;
    expect(publish?.props.primaryLabel).toBe("Publish");
    // The decision control wears the attention tone, as on every Result surface.
    expect(publish?.props).toMatchObject({ variant: "outline", tone: "attention" });
    expect(publish?.props.items.map((item) => item.label)).toEqual(["Accept, skip Canvas"]);
    publish?.props.onPrimary();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "slack",
        resultId: base.id,
        attemptId: "attempt-id",
        requestNonce: preparationNonce(),
      }),
    );
  });

  it("offers Accept and close task on a checkpoint Result and sends a closing accept", () => {
    const base = { ...result(item()), canMemberAccept: true };
    expect(acceptMenu(base).map((entry) => entry.key)).not.toContain("accept_and_close");
    const items = acceptMenu({ ...base, canMemberAcceptAndClose: true });
    const close = items.find((entry) => entry.key === "accept_and_close");
    expect(close).toMatchObject({
      label: "Accept and close task",
      testId: "result-accept-and-close",
    });
    close?.onSelect();
    expect(mocks.enqueue).toHaveBeenCalledWith(
      "reviewResult",
      expect.objectContaining({ decision: "accept", closeTask: true }),
      "Accepted and closed",
      undefined,
      undefined,
      { draftFields: [] },
    );
  });

  it("renders Accept and merge as the primary with plain Accept in its menu for an eligible root goal repository Result", () => {
    const base = result(item({ type: "repository_snapshot" }));
    const view: ResultTaskView = {
      ...base,
      canMemberAccept: true,
      canMemberAcceptAndMerge: true,
      attempts: [
        {
          ...attemptOf(base),
          publication: {
            attemptId: "attempt-id",
            state: "designated",
            retryable: false,
            failure: null,
            designation: {
              id: "goal-publication",
              provider: "gitlab",
              pullRequestId: "goal-mr",
              pullRequestNumber: 1,
              pullRequestUrl: "https://gitlab.com/acme/repo/-/merge_requests/1",
              baseBranch: "main",
              headBranch: "goal-branch",
              submittedHeadSha: "a".repeat(40),
            },
          },
        },
      ],
    };
    const menu = acceptMenu(view);
    expect(menu.map((entry) => entry.testId)).toEqual(["result-accept"]);
    const merge = findComponent(renderDecisions(view), "SplitButton") as
      | ReactElement<{ primaryLabel: string; onPrimary: () => void; testIdPrefix: string }>
      | undefined;
    expect(merge?.props.primaryLabel).toBe("Accept and merge");
    // Keyed by its decision: a designation arriving while plain Accept holds
    // focus replaces the control instead of retargeting the focused button.
    const undesignated = findComponent(
      renderDecisions({
        ...view,
        attempts: [
          {
            ...attemptOf(view),
            publication: {
              attemptId: "attempt-id",
              state: "pending",
              retryable: false,
              failure: null,
              designation: null,
            },
          },
        ],
      }),
      "SplitButton",
    ) as ReactElement<{ primaryLabel: string }> | undefined;
    expect(undesignated?.props.primaryLabel).toBe("Accept");
    // `Children.toArray` prefixes the keys it walks.
    expect(undesignated?.key).toMatch(/\$accept$/);
    expect(merge?.key).toMatch(/\$accept_and_merge$/);
    expect(merge?.props.testIdPrefix).toBe("result-accept-and-merge");
    merge?.props.onPrimary();
    expect(mocks.enqueue).toHaveBeenLastCalledWith(
      "reviewResult",
      expect.objectContaining({
        decision: "accept_and_merge",
        resultPublicationId: "goal-publication",
      }),
      "Merging…",
      undefined,
      undefined,
      { draftFields: [] },
    );
    menu[0]?.onSelect();
    expect(mocks.enqueue).toHaveBeenLastCalledWith(
      "reviewResult",
      expect.objectContaining({ decision: "accept" }),
      "Accepted",
      undefined,
      undefined,
      { draftFields: [] },
    );
  });

  it("puts Accept and merge ahead of Publish, which leads its menu beside the Canvas merge", () => {
    const base = result(item());
    const loop = attemptOf(base);
    const designated: ResultTaskView = {
      ...base,
      canMemberAccept: true,
      canMemberAcceptAndMerge: true,
      canMemberAcceptAndPublish: true,
      attempts: [
        {
          ...loop,
          publication: {
            attemptId: "attempt-id",
            state: "designated",
            retryable: false,
            failure: null,
            designation: {
              id: "publication-id",
              provider: "github",
              pullRequestId: "pr-id",
              pullRequestNumber: 7,
              pullRequestUrl: "https://github.com/acme/docs/pull/7",
              baseBranch: "main",
              headBranch: "unc/docs-7",
              submittedHeadSha: "a".repeat(40),
            },
          },
        },
      ],
    };
    const split = findComponent(renderDecisions(designated), "SplitButton") as
      | ReactElement<{ primaryLabel: string }>
      | undefined;
    expect(split?.props.primaryLabel).toBe("Accept and merge");
    const items = acceptMenu(designated);
    expect(items.map((entry) => entry.testId)).toEqual([
      "result-publish",
      "result-accept-skip-canvas",
      "result-accept-merge-publish",
    ]);
    items.find((entry) => entry.testId === "result-accept-merge-publish")?.onSelect();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        resultId: designated.id,
        attemptId: "attempt-id",
        provider: "slack",
        requestNonce: preparationNonce(),
      }),
    );
  });

  it("withholds plain Accept while the documents wait on the merge", () => {
    const base = result(item());
    const mergeOnly: ResultTaskView = {
      ...base,
      canMemberAccept: false,
      memberAcceptRequiresMerge: true,
      canMemberAcceptAndMerge: true,
      attempts: [
        {
          ...attemptOf(base),
          publication: {
            attemptId: "attempt-id",
            state: "designated",
            retryable: false,
            failure: null,
            designation: {
              id: "publication-id",
              provider: "github",
              pullRequestId: "pr-id",
              pullRequestNumber: 7,
              pullRequestUrl: "https://github.com/acme/docs/pull/7",
              baseBranch: "main",
              headBranch: "unc/docs-7",
              submittedHeadSha: "a".repeat(40),
            },
          },
        },
      ],
    };
    const split = findComponent(renderDecisions(mergeOnly), "SplitButton") as
      | ReactElement<{ primaryLabel: string; onPrimary: () => void; items: SplitButtonItem[] }>
      | undefined;
    expect(split?.props.primaryLabel).toBe("Accept and merge");
    expect(split?.props.items).toEqual([]);
    split?.props.onPrimary();
    expect(mocks.enqueue).toHaveBeenLastCalledWith(
      "reviewResult",
      expect.objectContaining({
        decision: "accept_and_merge",
        resultPublicationId: "publication-id",
      }),
      "Merging…",
      undefined,
      undefined,
      { draftFields: [] },
    );

    const publishable = findComponent(
      renderDecisions({ ...mergeOnly, canMemberAcceptAndPublish: true }),
      "SplitButton",
    ) as ReactElement<{ primaryLabel: string; items: SplitButtonItem[] }> | undefined;
    expect(publishable?.props.primaryLabel).toBe("Accept and merge");
    expect(publishable?.props.items.map((entry) => entry.testId)).toEqual([
      "result-accept-merge-publish",
    ]);

    const undesignated: ResultTaskView = {
      ...mergeOnly,
      canMemberAcceptAndMerge: false,
      attempts: [attemptOf(base)],
    };
    const tree = renderDecisions(undesignated);
    expect(findComponent(tree, "SplitButton")).toBeUndefined();
    expect(findTestId(tree, "result-request-changes-submit")).toBeDefined();
  });

  it("shows a refused merge above the decisions and offers Accept and merge again", () => {
    const base = result(item());
    const issue = {
      commandId: "merge-command",
      kind: "rejected" as const,
      message: "GitHub refused the merge: the pull request has conflicts with `dev`",
    };
    const rejected: ResultTaskView = {
      ...base,
      canMemberAccept: true,
      canMemberAcceptAndMerge: true,
      mergeIssue: issue,
      attempts: [
        {
          ...attemptOf(base),
          publication: {
            attemptId: "attempt-id",
            state: "designated",
            retryable: false,
            failure: null,
            designation: {
              id: "publication-id",
              provider: "github",
              pullRequestId: "pr-id",
              pullRequestNumber: 7,
              pullRequestUrl: "https://github.com/acme/docs/pull/7",
              baseBranch: "dev",
              headBranch: "unc/docs-7",
              submittedHeadSha: "a".repeat(40),
            },
          },
        },
      ],
    };
    const tree = ResultDecisions({
      projectId: "project-1",
      taskId: "task-1",
      result: rejected,
      attempt: attemptOf(rejected),
      reviewTarget: null,
      context: null,
    });
    const alert = findTestId(tree, "result-merge-rejected");
    expect(alert?.props).toMatchObject({ role: "alert" });
    const text = (alert?.props as { children: ReactElement<{ issue: ResultMergeIssue }> }).children;
    expect(text.props.issue).toEqual(issue);
    expect(
      ResultMergeIssueText({ issue }).map((part) =>
        isValidElement(part) ? `<${String(part.type)}>` : part,
      ),
    ).toEqual(["GitHub refused the merge: the pull request has conflicts with ", "<code>", ""]);
    const retry = findComponent(tree, "SplitButton") as
      | ReactElement<{ primaryLabel: string }>
      | undefined;
    expect(retry?.props.primaryLabel).toBe("Accept and merge");
  });

  it.each([true, false])(
    "keeps a document application refusal with the decision row (comment tray: %s)",
    (canComment) => {
      const base = { ...result(item()), canMemberAccept: true };
      const copy = "Document application did not start — retry acceptance.";
      const tree = ResultDecisions({
        projectId: "project-1",
        taskId: "task-1",
        result: base,
        attempt: { ...attemptOf(base), documentApplicationIssue: copy },
        reviewTarget: canComment
          ? {
              resultId: base.id,
              attemptId: "attempt-id",
              action: { kind: "reject_deliverable", ownerKind: "result", ownerId: "attempt-id" },
              acceptAction: {
                kind: "accept_deliverable",
                ownerKind: "result",
                ownerId: "attempt-id",
              },
            }
          : null,
        context: null,
      });
      const tray = findComponent(tree, "CommentBar") as
        | ReactElement<{ decisions?: ReactNode }>
        | undefined;
      if (canComment) {
        expect(tray?.props.decisions).toBeDefined();
        expect(
          findTestId(tray?.props.decisions, "result-document-application-issue")?.props,
        ).toMatchObject({
          role: "status",
          children: copy,
        });
        expect(findComponent(tray?.props.decisions, "SplitButton")?.props).toMatchObject({
          primaryLabel: "Accept",
          primaryDisabled: false,
        });
      } else {
        expect(tray).toBeUndefined();
      }
      expect(findTestId(tree, "result-document-application-issue")?.props).toMatchObject({
        role: "status",
        children: copy,
      });
    },
  );

  it.each([
    [
      "failed",
      "Accept and merge needs this Result's pull request; it becomes available once publication succeeds.",
    ],
    ["pending", "Accept and merge becomes available once this Result's pull request is published."],
  ] as const)("says Accept and merge waits on a %s pull request publication", (awaiting, copy) => {
    const base = result(item());
    const view: ResultTaskView = {
      ...base,
      canMemberAccept: true,
      memberMergeAwaitsPublication: awaiting,
    };
    const render = (readOnly: boolean) =>
      ResultDecisions({
        projectId: "project-1",
        taskId: "task-1",
        result: view,
        attempt: attemptOf(view),
        reviewTarget: {
          resultId: view.id,
          attemptId: "attempt-id",
          action: { kind: "reject_deliverable", ownerKind: "result", ownerId: "attempt-id" },
          acceptAction: { kind: "accept_deliverable", ownerKind: "result", ownerId: "attempt-id" },
        },
        context: null,
        readOnly,
      });
    const active = render(false);
    const tray = findComponent(active, "CommentBar") as ReactElement<{ decisions?: ReactNode }>;
    const hint = findComponent(tray.props.decisions, "ControlHint") as
      | ReactElement<{
          children: (describedBy: string) => ReactNode;
          hint?: string;
          testId?: string;
          focusLabel?: string;
        }>
      | undefined;
    expect(hint?.props).toMatchObject({
      focusLabel: "Accept and merge",
      testId: "result-merge-awaits-publication",
      hint: copy,
    });
    const withheld = findComponent(hint?.props.children("waiting-reason"), "Button");
    const props = withheld?.props as
      | { children?: ReactNode; disabled?: boolean; "data-testid"?: string }
      | undefined;
    expect(Children.toArray(props?.children)).toContain("Accept and merge");
    expect(props?.disabled).toBe(true);
    expect(props?.["data-testid"]).toBe("result-accept-and-merge-blocked");
    expect(findTestId(render(true), "result-merge-awaits-publication")).toBeUndefined();
    const split = findComponent(tray.props.decisions, "SplitButton");
    expect(split?.props).toMatchObject({ primaryLabel: "Accept", primaryDisabled: false });
    expect(acceptMenu(view).map((entry) => entry.testId)).not.toContain("result-accept-and-merge");
  });

  it("keeps decisions mounted and inert while an ambiguous merge remains pending", () => {
    const base = result(item());
    const unresolved: ResultTaskView = {
      ...base,
      canMemberAccept: true,
      mergePending: true,
      mergeIssue: {
        commandId: "merge-command",
        kind: "unresolved",
        message: "GitHub did not confirm the merge.",
      },
    };
    const tree = ResultDecisions({
      projectId: "project-1",
      taskId: "task-1",
      result: unresolved,
      attempt: attemptOf(unresolved),
      reviewTarget: {
        resultId: unresolved.id,
        attemptId: "attempt-id",
        action: { kind: "reject_deliverable", ownerKind: "result", ownerId: "attempt-id" },
        acceptAction: { kind: "accept_deliverable", ownerKind: "result", ownerId: "attempt-id" },
      },
      context: null,
    });
    expect(findTestId(tree, "result-decisions")).toBeDefined();
    expect(findTestId(tree, "result-request-changes-submit")?.props).toMatchObject({
      disabled: true,
    });
    // The merge's progress rides the chevron; Accept itself shows none.
    expect(findComponent(tree, "SplitButton")?.props).toMatchObject({
      primaryDisabled: true,
      primaryPending: false,
      menuPending: true,
    });
  });

  it("holds every decision while the accepted documents are still applying", () => {
    const base = result(item());
    const applying: ResultTaskView = {
      ...base,
      canMemberAccept: true,
      attempts: base.attempts.map((attempt) => ({ ...attempt, documentApplicationPending: true })),
    };
    const tree = ResultDecisions({
      projectId: "project-1",
      taskId: "task-1",
      result: applying,
      attempt: attemptOf(applying),
      reviewTarget: {
        resultId: applying.id,
        attemptId: "attempt-id",
        action: { kind: "reject_deliverable", ownerKind: "result", ownerId: "attempt-id" },
        acceptAction: { kind: "accept_deliverable", ownerKind: "result", ownerId: "attempt-id" },
      },
      context: null,
    });
    expect(findTestId(tree, "result-request-changes-submit")?.props).toMatchObject({
      disabled: true,
    });
    expect(findComponent(tree, "SplitButton")?.props).toMatchObject({
      primaryDisabled: true,
      menuPending: false,
    });
  });

  it("labels a proposal item with its Canvas publish status", () => {
    const base = result(item({ publishStatus: "failed" }));
    const accepted: ResultTaskView = {
      ...base,
      state: "accepted",
      attempts: base.attempts.map((attempt) => ({ ...attempt, state: "accepted" as const })),
    };
    const tree = ResultPanel({
      projectId: "project-1",
      taskId: "task-1",
      result: accepted,
      attempt: attemptOf(accepted),
    });
    const label = findTestId(tree, "result-item-publish-status");
    expect((label?.props as { children?: ReactNode } | undefined)?.children).toBe(
      "Canvas publish failed",
    );
    const plain = result(item());
    expect(
      findTestId(
        ResultPanel({
          projectId: "project-1",
          taskId: "task-1",
          result: plain,
          attempt: attemptOf(plain),
        }),
        "result-item-publish-status",
      ),
    ).toBeUndefined();
  });

  it.each(["unc://docs/document/7-1", null])(
    "opens the revision diff with frozen base %s and displayed attempt context",
    (base) => {
      const built = result(
        item({
          type: "document_revision",
          documentRevisionId: "revision-id",
          documentRef: "unc://docs/document/7",
          documentRevisionRef: "unc://docs/document/7-3",
          documentProposalId: null,
          documentProposalRef: null,
          baseDocumentRevisionRef: base,
          displayMetadata: { document: "unc://docs/document/7-3" },
        }),
      );
      const tree = ResultPanel({
        projectId: "project-1",
        taskId: "task-1",
        result: built,
        attempt: attemptOf(built),
      });
      const button = findTestId(tree, "result-item-document_revision");
      if (!button) throw new Error("revision diff control missing");
      (button.props as { onClick: (e: { stopPropagation: () => void }) => void }).onClick({
        stopPropagation: () => undefined,
      });
      expect(mocks.openRevision).toHaveBeenCalledWith({
        projectId: "project-1",
        taskId: "task-1",
        documentRef: "unc://docs/document/7",
        fromRef: base,
        toRef: "unc://docs/document/7-3",
        resultAttemptRef: "unc://docs/result/4-2",
      });
      expect(mocks.openUnc).not.toHaveBeenCalled();
    },
  );

  it("opens a historical revision item with the displayed attempt rather than the current attempt", () => {
    const built = result(
      item({
        type: "document_revision",
        documentRevisionId: "revision-id",
        documentRef: "unc://docs/document/7",
        documentRevisionRef: "unc://docs/document/7-3",
        documentProposalId: null,
        documentProposalRef: null,
        baseDocumentRevisionRef: "unc://docs/document/7-1",
        displayMetadata: { document: "unc://docs/document/7-3" },
      }),
    );
    const historical = attemptOf(built);
    const current = {
      ...historical,
      id: "attempt-3",
      ref: "unc://docs/result/4-3",
      number: 3,
      items: [],
    };
    const updated: ResultTaskView = {
      ...built,
      currentAttemptId: current.id,
      currentAttemptRef: current.ref,
      attempts: [historical, current],
    };
    const tree = ResultPanel({
      projectId: "project-1",
      taskId: "task-1",
      result: updated,
      attempt: historical,
    });
    const button = findTestId(tree, "result-item-document_revision");
    if (!button) throw new Error("historical revision control missing");
    (button.props as { onClick: (e: { stopPropagation: () => void }) => void }).onClick({
      stopPropagation: () => undefined,
    });
    expect(mocks.openRevision).toHaveBeenCalledWith({
      projectId: "project-1",
      taskId: "task-1",
      documentRef: "unc://docs/document/7",
      fromRef: "unc://docs/document/7-1",
      toRef: "unc://docs/document/7-3",
      resultAttemptRef: historical.ref,
    });
  });

  it("keeps provider observation evidence in its exact revision viewer", () => {
    const built = result(
      item({
        type: "provider_observation",
        documentRevisionId: null,
        documentProposalId: null,
        displayMetadata: {},
        providerObservationId: "observation-id",
        providerRevision: {
          documentId: "provider-doc",
          documentRevisionId: "provider-revision",
          providerRevisionToken: null,
        },
      }),
    );
    const tree = ResultPanel({
      projectId: "project-1",
      taskId: "task-1",
      result: built,
      attempt: attemptOf(built),
    });
    const button = findTestId(tree, "result-item-provider_observation");
    if (!button) throw new Error("provider observation control missing");
    (button.props as { onClick: (e: { stopPropagation: () => void }) => void }).onClick({
      stopPropagation: () => undefined,
    });
    expect(mocks.openRevision).not.toHaveBeenCalled();
    expect(mocks.openUnc).toHaveBeenCalledWith(
      { kind: "document", documentId: "provider-doc", revisionId: "provider-revision" },
      { projectId: "project-1", actingTaskId: "task-1" },
    );
  });

  it("dispatches the frozen proposal ref with the displayed attempt ref", () => {
    const built = result(item());
    const tree = ResultPanel({
      projectId: "project-1",
      taskId: "task-1",
      result: built,
      attempt: attemptOf(built),
    });
    const button = findTestId(tree, "result-item-document_proposal");
    if (!button) throw new Error("proposal review control missing");

    (button.props as { onClick: (e: { stopPropagation: () => void }) => void }).onClick({
      stopPropagation: () => undefined,
    });

    expect(mocks.openProposal).toHaveBeenCalledWith({
      projectId: "project-1",
      taskId: "task-1",
      proposalRef: "unc://docs/document/7/proposal/3",
      resultAttemptRef: "unc://docs/result/4-2",
    });
  });

  it("dispatches a frozen proposal from an accepted Result attempt", () => {
    const base = result(item());
    const accepted: ResultTaskView = {
      ...base,
      state: "accepted",
      acceptedAt: new Date("2026-09-17T01:00:00Z"),
      acceptanceCause: "member_acceptance",
      attempts: base.attempts.map((attempt) => ({ ...attempt, state: "accepted" as const })),
    };
    const tree = ResultPanel({
      projectId: "project-1",
      taskId: "task-1",
      result: accepted,
      attempt: attemptOf(accepted),
    });
    const button = findTestId(tree, "result-item-document_proposal");
    if (!button) throw new Error("accepted proposal review control missing");

    (button.props as { onClick: (e: { stopPropagation: () => void }) => void }).onClick({
      stopPropagation: () => undefined,
    });

    expect(mocks.openProposal).toHaveBeenCalledWith({
      projectId: "project-1",
      taskId: "task-1",
      proposalRef: "unc://docs/document/7/proposal/3",
      resultAttemptRef: "unc://docs/result/4-2",
    });
  });

  it("dispatches the selected frozen attempt instead of the latest attempt", () => {
    const base = result(item());
    const loop = base.attempts[0];
    if (!loop) throw new Error("attempt fixture missing");
    const superseded: ResultTaskView = {
      ...base,
      currentAttemptId: "attempt-2",
      currentAttemptRef: "unc://docs/result/4-2",
      attempts: [
        {
          ...loop,
          id: "attempt-1",
          ref: "unc://docs/result/4-1",
          number: 1,
          state: "changes_requested",
        },
        {
          ...loop,
          id: "attempt-2",
          ref: "unc://docs/result/4-2",
          number: 2,
          items: [],
        },
      ],
    };
    const tree = ResultPanel({
      projectId: "project-1",
      taskId: "task-1",
      result: superseded,
      attempt: attemptOf(superseded, "attempt-1"),
    });
    const button = findTestId(tree, "result-item-document_proposal");
    if (!button) throw new Error("historical proposal review control missing");

    (button.props as { onClick: (e: { stopPropagation: () => void }) => void }).onClick({
      stopPropagation: () => undefined,
    });

    expect(mocks.openProposal).toHaveBeenCalledWith({
      projectId: "project-1",
      taskId: "task-1",
      proposalRef: "unc://docs/document/7/proposal/3",
      resultAttemptRef: "unc://docs/result/4-1",
    });
  });

  it("does not expose a live proposal control when the exact source is unavailable", () => {
    const unavailable = item({ source: "source unavailable" });
    expect(resultDocumentProposalRef(unavailable)).toBeNull();

    const built = result(unavailable);
    const tree = ResultPanel({
      projectId: "project-1",
      taskId: "task-1",
      result: built,
      attempt: attemptOf(built),
    });
    // The row renders, but as a plain div: nothing to open, so no control.
    const row = findTestId(tree, "result-item-document_proposal");
    expect(row).toBeDefined();
    expect((row?.props as { onClick?: () => void }).onClick).toBeUndefined();
  });

  it("takes the proposal ref from the item's current-slug ref and ignores stored metadata", () => {
    expect(resultDocumentProposalRef(item({ documentProposalRef: null }))).toBeNull();
    expect(
      resultDocumentProposalRef(
        item({ displayMetadata: { ref: "unc://old-slug/document/7/proposal/3" } }),
      ),
    ).toBe("unc://docs/document/7/proposal/3");
    expect(resultDocumentProposalRef(item())).toBe("unc://docs/document/7/proposal/3");
  });
});

function resetReviewMocks() {
  mocks.invalidateNamed.mockClear();
  mocks.stateful = false;
  mocks.states = [];
  mocks.refs = [];
  mocks.stateIndex = 0;
  mocks.refIndex = 0;
  mocks.confirmed = true;
  mocks.canRetry = true;
  mocks.pending = false;
  mocks.persisting = false;
  mocks.feedback = "";
  mocks.openProposal.mockReset();
  mocks.openRevision.mockReset();
  mocks.openUnc.mockReset();
  mocks.enqueue.mockReset();
  mocks.enqueue.mockResolvedValue({ ok: true, id: "command-1" });
  mocks.enqueueAndWait.mockReset();
  mocks.discard.mockReset();
  mocks.prepare.mockReset();
  mocks.prepare.mockResolvedValue([]);
  mocks.revoke.mockReset();
  mocks.revoke.mockResolvedValue({ ok: true });
  mocks.retry.mockReset();
  mocks.retry.mockResolvedValue({ requeuedDocuments: 1 });
}

const PUBLICATION_REF = { provider: "slack", requestId: "00000000-0000-4000-8000-000000000171" };
function publicationChoice(overrides: Partial<PublicationChoice> = {}): PublicationChoice {
  return {
    documentPublication: PUBLICATION_REF,
    label: "#release-notes",
    confirmationCopyVersion: "canvas-live-v3",
    confirmationText:
      "Publish Frozen first guide, Frozen second guide to #release-notes as a live Canvas. Later edits stay in sync.",
    documents: [
      { documentId: "document-id", title: "Frozen first guide" },
      { documentId: "other-document", title: "Frozen second guide" },
    ],
    expiresAt: "2099-01-01T00:00:00Z",
    requiresConfirmation: true,
    ...overrides,
  };
}

function renderDecisions(view: ResultTaskView, readOnly = false) {
  mocks.stateIndex = 0;
  mocks.refIndex = 0;
  return ResultDecisions({
    projectId: "project-1",
    taskId: "task-1",
    result: view,
    attempt: attemptOf(view),
    context: null,
    readOnly,
    reviewTarget: {
      resultId: view.id,
      attemptId: "attempt-id",
      action: { kind: "reject_deliverable", ownerKind: "result", ownerId: "attempt-id" },
      acceptAction: { kind: "accept_deliverable", ownerKind: "result", ownerId: "attempt-id" },
    },
  });
}
function confirmationProps(tree: ReactNode): Parameters<typeof ResultPublicationConfirmation>[0] {
  const form = findComponent(tree, "ResultPublicationConfirmation") as
    | ReactElement<Parameters<typeof ResultPublicationConfirmation>[0]>
    | undefined;
  if (!form) throw new Error("publication confirmation missing");
  return form.props;
}
function textOf(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) =>
      isValidElement<{ children?: ReactNode }>(child)
        ? textOf(child.props.children)
        : typeof child === "string" || typeof child === "number"
          ? String(child)
          : "",
    )
    .join(" ");
}
function click(tree: ReactNode, id: string) {
  const button = findTestId(tree, id) as
    | ReactElement<{ onClick: () => void; disabled?: boolean }>
    | undefined;
  if (!button) throw new Error(`missing ${id}`);
  expect(button.props.disabled).not.toBe(true);
  button.props.onClick();
}
function openPublication(view: ResultTaskView, merging = false) {
  if (!merging) {
    const primary = findComponent(renderDecisions(view), "SplitButton") as
      | ReactElement<{
          primaryLabel: string;
          onPrimary: () => void;
        }>
      | undefined;
    if (primary?.props.primaryLabel !== "Publish") throw new Error("Publish missing");
    primary.props.onPrimary();
    return;
  }

  const menu = findSplitButtonItems(renderDecisions(view));
  const publish = menu?.find((entry) => entry.testId === "result-accept-merge-publish");
  if (!publish) throw new Error("Publish menu missing");
  publish.onSelect();
}

function designatedMergeView(): ResultTaskView {
  const base = result(item());
  return {
    ...base,
    canMemberAccept: true,
    canMemberAcceptAndMerge: true,
    canMemberAcceptAndPublish: true,
    attempts: [
      {
        ...attemptOf(base),
        publication: {
          attemptId: "attempt-id",
          state: "designated",
          retryable: false,
          failure: null,
          designation: {
            id: "publication-id",
            provider: "github",
            pullRequestId: "pr-id",
            pullRequestNumber: 7,
            pullRequestUrl: "https://github.com/acme/docs/pull/7",
            baseBranch: "main",
            headBranch: "unc/docs-7",
            submittedHeadSha: "a".repeat(40),
          },
        },
      },
    ],
  };
}

// Stateful hook cells retain real component closures across explicit rerenders;
// only tRPC and durable command storage are fakes, not the confirmation or decision brain.
describe("Result publication confirmation and frozen-selection retry", () => {
  beforeEach(() => {
    resetReviewMocks();
    mocks.stateful = true;
  });

  it("opens and cancels without accepting, reuses a failed opening's nonce, and starts a fresh opening after cancel", async () => {
    const view = { ...result(item()), canMemberAccept: true, canMemberAcceptAndPublish: true };
    mocks.prepare.mockRejectedValueOnce(new Error("Temporary audience lookup failure"));
    mocks.prepare.mockResolvedValueOnce([publicationChoice()]);
    openPublication(view);
    await flushMicrotasks();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    let props = confirmationProps(renderDecisions(view));
    expect(props.error).toBe("Couldn't load destinations: Temporary audience lookup failure");
    const firstOpening = mocks.prepare.mock.calls[0]?.[0];
    props.onRetryPreparation();
    await flushMicrotasks();
    expect(mocks.prepare.mock.calls[1]?.[0]).toEqual(firstOpening);
    props = confirmationProps(renderDecisions(view));
    expect(props.selectedKey).toBe(publicationChoiceKey(publicationChoice()));
    const form = ResultPublicationConfirmation(props);
    expect(textOf(form)).toContain("Frozen first guide");
    expect(textOf(form)).toContain("Frozen second guide");
    expect(textOf(form)).toContain(publicationChoice().confirmationText);
    click(form, "result-publication-cancel");
    expect(findComponent(renderDecisions(view), "ResultPublicationConfirmation")).toBeUndefined();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    mocks.prepare.mockResolvedValueOnce([publicationChoice()]);
    openPublication(view);
    await flushMicrotasks();
    expect(mocks.prepare.mock.calls[2]?.[0]).not.toEqual(firstOpening);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("spins the merge primary, not the plain chevron, while the merge command is written", async () => {
    const view = designatedMergeView();
    const split = () =>
      findComponent(renderDecisions(view), "SplitButton") as ReactElement<{
        onPrimary: () => void;
        primaryPending: boolean;
        menuPending: boolean;
      }>;
    const write = deferred<EnqueueResult>();
    mocks.enqueue.mockReturnValueOnce(write.promise);
    split().props.onPrimary();
    // The outbox write is in flight: the command is persisting, not yet queued.
    mocks.persisting = true;
    expect(split().props).toMatchObject({ primaryPending: true, menuPending: false });
    mocks.persisting = false;
    write.resolve({ ok: false, error: "refused" });
    await flushMicrotasks();
    expect(split().props).toMatchObject({ primaryPending: false, menuPending: false });
  });

  it("names the merge on the confirmation only for Accept, merge and publish", async () => {
    const view = designatedMergeView();
    mocks.prepare.mockResolvedValueOnce([publicationChoice()]);
    openPublication(view, true);
    await flushMicrotasks();
    const mergeTree = renderDecisions(view);
    expect(textOf(findTestId(mergeTree, "result-publication-title"))).toBe(
      "Merge and publish to Canvas",
    );
    const merging = confirmationProps(mergeTree);
    expect(merging.merging).toBe(true);
    const mergeForm = ResultPublicationConfirmation(merging);
    expect(textOf(findTestId(mergeForm, "result-publication-confirm")).trim()).toBe(
      "Merge and publish",
    );
    expect(textOf(findTestId(mergeForm, "publication-confirmation-merge-note"))).toBe(
      "This also merges the pull request.",
    );
    // The irreversible merge reads before the destination choice.
    const sections = Children.toArray(
      (mergeForm as ReactElement<{ children?: ReactNode }>).props.children,
    ).filter(isValidElement);
    const noteAt = sections.findIndex(
      (child) =>
        (child.props as { "data-testid"?: string })["data-testid"] ===
        "publication-confirmation-merge-note",
    );
    const destinationAt = sections.findIndex((child) => child.type === "fieldset");
    expect(noteAt).toBeGreaterThanOrEqual(0);
    expect(noteAt).toBeLessThan(destinationAt);
    click(mergeForm, "result-publication-cancel");

    const plain = ResultPublicationConfirmation({ ...merging, merging: false });
    expect(textOf(findTestId(plain, "result-publication-confirm")).trim()).toBe("Publish");
    expect(findTestId(plain, "publication-confirmation-merge-note")).toBeUndefined();
  });

  it.each([false, true])(
    "queues only the exact explicit publish decision after confirmation (merge=%s)",
    async (merging) => {
      const view = {
        ...result(item()),
        canMemberAccept: true,
        canMemberAcceptAndPublish: true,
        canMemberAcceptAndMerge: merging,
      };
      if (merging)
        attemptOf(view).publication = {
          attemptId: "attempt-id",
          state: "designated",
          retryable: false,
          failure: null,
          designation: {
            id: "frozen-code-publication",
            provider: "github",
            pullRequestId: "pr-171",
            pullRequestNumber: 171,
            pullRequestUrl: "https://github.com/acme/docs/pull/171",
            baseBranch: "main",
            headBranch: "frozen-result",
            submittedHeadSha: "a".repeat(40),
          },
        };
      mocks.prepare.mockResolvedValue([publicationChoice()]);
      openPublication(view, merging);
      await flushMicrotasks();
      expect(mocks.enqueue).not.toHaveBeenCalled();
      const persisted = deferred<EnqueueResult>();
      mocks.enqueue.mockReturnValueOnce(persisted.promise);
      const props = confirmationProps(renderDecisions(view));
      click(ResultPublicationConfirmation(props), "result-publication-confirm");
      expect(mocks.enqueue).toHaveBeenCalledOnce();
      const payload = mocks.enqueue.mock.calls[0]?.[1];
      expect(payload).toEqual({
        projectId: "project-1",
        taskId: "task-1",
        resultId: view.id,
        attemptId: "attempt-id",
        decision: merging ? "accept_merge_and_publish" : "accept_and_publish",
        documentPublication: PUBLICATION_REF,
        ...(merging ? { resultPublicationId: "frozen-code-publication" } : {}),
        action: { kind: "accept_deliverable", ownerKind: "result", ownerId: "attempt-id" },
      });
      expect(payload).not.toHaveProperty("publishToCanvas");
      expect(confirmationProps(renderDecisions(view)).submitting).toBe(true);
      expect(findComponent(renderDecisions(view), "ResultPublicationConfirmation")).toBeDefined();
      persisted.resolve({ ok: true, id: "command-exact-publication" });
      await flushMicrotasks();
      expect(findComponent(renderDecisions(view), "ResultPublicationConfirmation")).toBeUndefined();
      expect(mocks.enqueueAndWait).not.toHaveBeenCalled();
    },
  );

  it("requires an explicit audience for multiple choices and renders the selected frozen document list", async () => {
    const view = { ...result(item()), canMemberAccept: true, canMemberAcceptAndPublish: true };
    const second = publicationChoice({
      documentPublication: { provider: "slack", requestId: "other-audience" },
      label: "#other",
      documents: [{ documentId: "third", title: "Selected frozen guide" }],
      confirmationText:
        "Publish Selected frozen guide to #other as a live Canvas. Later edits stay in sync.",
    });
    mocks.prepare.mockResolvedValue([publicationChoice(), second]);
    openPublication(view);
    await flushMicrotasks();
    let props = confirmationProps(renderDecisions(view));
    expect(props.selectedKey).toBeNull();
    expect(
      findTestId(ResultPublicationConfirmation(props), "result-publication-confirm")?.props,
    ).toMatchObject({ disabled: true });
    props.onConfirm();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    props.onSelect(publicationChoiceKey(second));
    props = confirmationProps(renderDecisions(view));
    const form = ResultPublicationConfirmation(props);
    expect(textOf(form)).toContain(second.confirmationText);
    expect(textOf(form)).toContain("Selected frozen guide");
    expect(textOf(findTestId(form, "result-publication-documents"))).not.toContain(
      "Frozen first guide",
    );
    click(form, "result-publication-confirm");
    expect(mocks.enqueue.mock.calls[0]?.[1]).toMatchObject({
      documentPublication: second.documentPublication,
    });
    await flushMicrotasks();
  });

  it.each(["expired", "invalid_expiry", "readiness", "replacement_attempt"] as const)(
    "fails closed for %s without falling back to ordinary Accept",
    async (reason) => {
      const view = { ...result(item()), canMemberAccept: true, canMemberAcceptAndPublish: true };
      mocks.prepare.mockResolvedValue([
        publicationChoice({
          expiresAt:
            reason === "expired"
              ? "2000-01-01T00:00:00Z"
              : reason === "invalid_expiry"
                ? "invalid-date"
                : "2099-01-01T00:00:00Z",
        }),
      ]);
      openPublication(view);
      await flushMicrotasks();
      if (reason === "readiness") mocks.confirmed = false;
      if (reason === "replacement_attempt") view.currentAttemptId = "new-attempt";
      const props = confirmationProps(renderDecisions(view));
      const form = ResultPublicationConfirmation(props);
      expect(findTestId(form, "result-publication-confirm")?.props).toMatchObject({
        disabled: true,
      });
      props.onConfirm();
      await flushMicrotasks();
      expect(mocks.enqueue).not.toHaveBeenCalled();
    },
  );

  it("keeps a stale confirmation visible with one reason and an actionable Refresh", async () => {
    const view = { ...result(item()), canMemberAccept: true, canMemberAcceptAndPublish: true };
    mocks.prepare.mockResolvedValue([publicationChoice()]);
    openPublication(view);
    await flushMicrotasks();
    view.canMemberAcceptAndPublish = false;
    const props = confirmationProps(renderDecisions(view));
    const form = ResultPublicationConfirmation({ ...props, error: "A second stale error" });
    expect(textOf(form)).toContain("This Result changed. Refresh to see it.");
    expect(textOf(form)).not.toContain("A second stale error");
    const refresh = findTestId(form, "result-publication-prepare-retry");
    expect(textOf(refresh)).toBe("Refresh");
    expect(refresh?.props).toMatchObject({ disabled: false });
    expect(findTestId(form, "result-publication-confirm")?.props).toMatchObject({ disabled: true });
    props.onRetryPreparation();
    await flushMicrotasks();
    expect(() => confirmationProps(renderDecisions(view))).toThrow();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("preserves a stale opening through the host's read-only transition until Refresh", async () => {
    const view = { ...result(item()), canMemberAccept: true, canMemberAcceptAndPublish: true };
    mocks.prepare.mockResolvedValue([publicationChoice()]);
    openPublication(view);
    await flushMicrotasks();
    // The task slice can reach history before the named Result query refreshes.
    const tree = renderDecisions(view, true);
    const props = confirmationProps(tree);
    expect(props.disabled).toBe(true);
    expect(findComponent(tree, "SplitButton")).toBeUndefined();
    expect(findTestId(tree, "result-request-changes-submit")).toBeUndefined();
    const form = ResultPublicationConfirmation(props);
    expect(textOf(form)).toContain("This Result changed. Refresh to see it.");
    expect(textOf(findTestId(form, "result-publication-prepare-retry"))).toBe("Refresh");
    props.onConfirm();
    await flushMicrotasks();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    props.onRetryPreparation();
    await flushMicrotasks();
    expect(renderDecisions(view, true)).toBeNull();
  });

  it("Refresh acknowledges lost decision readiness even before the named Result query catches up", async () => {
    const view = { ...result(item()), canMemberAccept: true, canMemberAcceptAndPublish: true };
    mocks.prepare.mockResolvedValue([publicationChoice()]);
    openPublication(view);
    await flushMicrotasks();
    mocks.confirmed = false;
    const props = confirmationProps(renderDecisions(view));
    expect(props.disabled).toBe(true);
    props.onRetryPreparation();
    await flushMicrotasks();
    expect(() => confirmationProps(renderDecisions(view))).toThrow();
    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(mocks.invalidateNamed).toHaveBeenCalledWith({
      projectId: "project-1",
      resultId: view.id,
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("keeps a failed queued confirmation open with the exact selection and no ordinary Accept", async () => {
    const view = { ...result(item()), canMemberAccept: true, canMemberAcceptAndPublish: true };
    mocks.prepare.mockResolvedValue([publicationChoice()]);
    mocks.enqueue.mockRejectedValueOnce(new Error("Storage unavailable"));
    openPublication(view);
    await flushMicrotasks();
    confirmationProps(renderDecisions(view)).onConfirm();
    await flushMicrotasks();
    const retry = confirmationProps(renderDecisions(view));
    expect(retry.error).toBe(
      "Not published. The notification shows why the decision was not sent.",
    );
    expect(retry.selectedKey).toBe(publicationChoiceKey(publicationChoice()));
    retry.onConfirm();
    await flushMicrotasks();
    expect(mocks.enqueue.mock.calls.map((call) => call[1])).toEqual([
      expect.objectContaining({
        decision: "accept_and_publish",
        documentPublication: PUBLICATION_REF,
      }),
      expect.objectContaining({
        decision: "accept_and_publish",
        documentPublication: PUBLICATION_REF,
      }),
    ]);
    expect(mocks.prepare).toHaveBeenCalledOnce();
  });

  it("retries the frozen reference independently of acceptance attribution without consent controls", async () => {
    const reviews = [
      {
        documentPublication: PUBLICATION_REF,
        publicationControls: {
          canRetry: true,
          failureReason: "conflicting_canvas_installations",
        },
      },
    ];
    const management = () => {
      mocks.stateIndex = 0;
      const element = ResultPublicationManagement({
        projectId: "project-1",
        taskId: "task-1",
        reviews,
      }) as ReactElement<Parameters<typeof PublicationManagementControls>[0]>;
      return PublicationManagementControls(element.props);
    };
    const initial = management();
    expect(textOf(initial).replace(/\s+/g, " ")).toBe("Couldn't publish. Try again. Retry");
    expect(textOf(initial)).not.toMatch(/installation|binding|selected destination|Refresh/);
    click(initial, "result-publication-retry");
    await flushMicrotasks();
    expect(mocks.retry).toHaveBeenCalledWith({
      projectId: "project-1",
      taskId: "task-1",
      documentPublication: PUBLICATION_REF,
    });
    expect(findTestId(management(), "result-publication-revoke")).toBeUndefined();
    expect(mocks.revoke).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    for (const unavailable of [
      [],
      [{ documentPublication: PUBLICATION_REF }],
      [
        {
          documentPublication: PUBLICATION_REF,
          publicationControls: { canRetry: false, failureReason: null },
        },
      ],
    ]) {
      expect(
        PublicationManagementControls({
          reviews: unavailable,
          disabled: false,
          pending: null,
          onAction: vi.fn(),
        }),
      ).toBeNull();
    }
    mocks.canRetry = false;
    expect(findTestId(management(), "result-publication-retry")?.props).toMatchObject({
      disabled: true,
    });
  });
});

async function flushMicrotasks() {
  await flushComponentMicrotasks();
  await flushComponentMicrotasks();
}

describe("Result panel publication evidence DTO", () => {
  beforeEach(resetReviewMocks);

  it("passes provider-owner controls from canonical reviews even when the Git provider accepted", () => {
    const built = result(item());
    built.state = "accepted";
    const attempt = attemptOf(built);
    attempt.state = "accepted";
    attempt.reviews = [
      {
        id: "provider-review",
        decision: "provider_merge",
        actor: "Git provider",
        ingress: "git_webhook",
        documentPublication: PUBLICATION_REF,
        publicationControls: {
          canRetry: true,
          failureReason: "conflicting_canvas_installations",
        },
        feedback: null,
        acceptedHeadSha: null,
        mergeSha: null,
        acceptedProviderRevision: null,
        createdAt: new Date("2026-10-24T00:00:00Z"),
      },
    ];
    const tree = ResultPanel({ projectId: "project-1", taskId: "task-1", result: built, attempt });
    const management = findComponent(tree, "ResultPublicationManagement") as
      | ReactElement<Parameters<typeof ResultPublicationManagement>[0]>
      | undefined;
    expect(management?.props.reviews).toBe(attempt.reviews);
    const controls = PublicationManagementControls({
      reviews: management?.props.reviews ?? [],
      disabled: false,
      pending: null,
      onAction: vi.fn(),
    });
    expect(findTestId(controls, "result-publication-revoke")).toBeUndefined();
    expect(findTestId(controls, "result-publication-retry")).toBeDefined();
  });

  it("offers the confirmed Canvas link without changing the proposal row action", () => {
    const canvasUrl = "https://app.slack.com/docs/TWORK/FRESULT";
    const built = result(item({ publishStatus: "published", canvasUrl }));
    built.state = "accepted";
    attemptOf(built).state = "accepted";
    const tree = ResultPanel({
      projectId: "project-1",
      taskId: "task-1",
      result: built,
      attempt: attemptOf(built),
    });
    const link = findTestId(tree, "result-item-open-canvas") as
      | ReactElement<{ href: string }>
      | undefined;
    expect(link?.props.href).toBe(canvasUrl);
    expect(textOf(link)).toBe("Open Canvas");
  });

  it.each([
    ["publishing", null, "Publishing to Canvas"],
    ["failed", "incompatible_canvas_binding", "Canvas publish failed"],
  ] as const)("renders %s honestly with its readable refusal reason", (status, reason, label) => {
    const built = result(
      item({
        publishStatus: status,
        publishFailureReason: reason,
        publicationRetry: PUBLICATION_REF,
      }),
    );
    built.state = "accepted";
    attemptOf(built).state = "accepted";
    const tree = ResultPanel({
      projectId: "project-1",
      taskId: "task-1",
      result: built,
      attempt: attemptOf(built),
    });
    expect(textOf(findTestId(tree, "result-item-publish-status"))).toBe(label);
    expect(textOf(findTestId(tree, "result-item-publish-status"))).not.toBe("Published to Canvas");
  });
});

describe("publication retry feedback", () => {
  it.each(["queued", "blocked"] as const)(
    "reports the %s server outcome without a false success",
    (status) => {
      const success = vi.spyOn(toast, "success");
      const error = vi.spyOn(toast, "error");
      try {
        useResultPublicationRetry({ projectId: "project", taskId: "task", resultId: "result" });
        if (!mocks.publicationSuccess) throw new Error("publication success callback missing");
        mocks.publicationSuccess({
          status,
          reason: status === "blocked" ? "Repository access is blocked" : null,
        });
        if (status === "blocked") {
          expect(error).toHaveBeenCalledWith("Repository access is blocked");
          expect(success).not.toHaveBeenCalled();
        } else {
          expect(success).toHaveBeenCalledWith("Publication retry queued");
          expect(error).not.toHaveBeenCalled();
        }
      } finally {
        success.mockRestore();
        error.mockRestore();
      }
    },
  );
});
