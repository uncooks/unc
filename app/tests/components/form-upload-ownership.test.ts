import { quickCreateIntent, quickCreateWorkflowMatches } from "@/lib/quick-create-brief";
import {
  canEditTaskIdentity,
  firstWorkflowFor,
  identityForWorkflow,
  identityType,
  offeredTypes,
  workflowChoiceApplicable,
} from "@/lib/task-identity-options";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { childrenOf } from "../helpers/shallow-component";
import type { DocumentDiffCommentDraft } from "@/lib/document-diff-client";
import {
  UPLOAD_A,
  UPLOAD_B,
  UPLOAD_C,
  flushMicrotasks,
  memoryOwnership,
  uploadPill,
} from "../helpers/upload-ownership";

// Each form is called as a plain function: hooks return their initial value,
// or the value a test seeds by call order, and nothing below the form renders.
type HookValue = object | string | number | boolean | null;

const mocks = vi.hoisted(() => ({
  states: [] as HookValue[],
  stateIndex: 0,
  ownership: null as ComposerUploadOwnership | null,
  // Set by a test that needs each key's own ownership over shared storage.
  ownershipFor: null as ((key: string) => ComposerUploadOwnership) | null,
  ownershipKeys: [] as string[],
  ids: [] as string[],
  effects: [] as { effect: () => (() => void) | undefined; deps?: readonly object[] }[],
  mutateAsync: vi.fn(
    (_input: object): Promise<{ ok: boolean; id?: string; taskId?: string; number?: number }> =>
      Promise.resolve({ ok: true }),
  ),
  clearDraft: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  /** Persisted drafts by storage key, for forms that keep one. */
  drafts: {} as Record<string, string>,
  quickProject: null as object | null,
  /** `project.get` query state beside its data, such as a refetch in flight. */
  quickProjectRead: {} as object,
  /** The real Manager creation hook, for a test that drives its commands. */
  realManagerHook: false,
  queryClient: null as QueryClient | null,
  navigate: vi.fn(),
  quickWorkflows: [] as {
    id: string;
    name: string;
    isCollabWorkflow: boolean;
    isGoalWorkflow: boolean;
  }[],
  /** `runtime.listForProject` data; undefined while loading. */
  runtimeList: undefined as object[] | undefined,
  /** `project.managerHome` and `runtimePref.get` data; undefined while loading. */
  managerHome: undefined as object | undefined,
  runtimePref: undefined as object | undefined,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useContext: () => ({ policy: { canonicalOrigin: "", subdomains: false }, tenantSlug: null }),
    useState: <T>(initial: T | (() => T)) => {
      const index = mocks.stateIndex++;
      const value =
        index in mocks.states
          ? mocks.states[index]
          : typeof initial === "function"
            ? (initial as () => T)()
            : initial;
      return [value, vi.fn()];
    },
    useRef: <T>(initial: T) => ({ current: initial }),
    useId: () => mocks.ids.shift() ?? "instance",
    useImperativeHandle: vi.fn(),
    useSyncExternalStore: <T>(
      _subscribe: (listener: () => void) => () => void,
      getSnapshot: () => T,
    ) => getSnapshot(),
    useMemo: <T>(factory: () => T) => factory(),
    useCallback: <T>(callback: T) => callback,
    useEffect: (effect: () => (() => void) | undefined, deps?: readonly object[]) => {
      mocks.effects.push({ effect, deps });
    },
    // A review surface's layer registrations and latest-callback refs: not
    // what these tests observe.
    useLayoutEffect: vi.fn(),
    useInsertionEffect: vi.fn(),
  };
});

const commandDrafts = await vi.hoisted(async () => {
  const { CommandDraftStore } = await import("@/lib/command-drafts");
  return new CommandDraftStore();
});

vi.mock("@/components/command-draft-provider", () => ({
  useCommandDraftStore: () => commandDrafts,
  useCommandDraftState: (owner: string, field: string, initial: string) => [
    commandDrafts.get(owner)[field] ?? initial,
    (text: string) => {
      commandDrafts.set(owner, field, text);
    },
  ],
}));

vi.mock("@/hooks/use-async-control", () => ({
  useAsyncWrite: () => ({
    asyncProps: { "data-async": "idle" },
    submit: () => Promise.resolve({ ok: true }),
  }),
}));

vi.mock("@/components/comments/use-text-comment-anchors", () => ({
  useTextCommentAnchors: () => ({
    anchors: new Map(),
    register: vi.fn(),
    remove: vi.fn(),
    hitTest: () => null,
  }),
}));

vi.mock("@/components/prose-input", () => ({
  ProseInput: function ProseInput() {
    return null;
  },
  useProseUploads: () => ({ pending: false, onFiles: vi.fn() }),
}));

vi.mock("@/hooks/use-draft-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-draft-storage")>();
  return {
    ...actual,
    useDraftStorage: (key: string) =>
      key.startsWith("unc.quickCreateDraft.")
        ? {
            draft: mocks.drafts[key] ?? "",
            setDraft: vi.fn(),
            setDraftImmediate: vi.fn(),
            clearDraft: () => {
              mocks.clearDraft(key);
            },
          }
        : actual.useDraftStorage(key),
  };
});
vi.mock("@/hooks/use-file-drop", () => ({
  useFileDrop: () => ({ isDragging: false, dropRef: vi.fn() }),
}));
vi.mock("@/hooks/use-mark-task-seen", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-mark-task-seen")>()),
  useNoteTaskSeen: () => vi.fn(),
}));
vi.mock("@/components/task-link", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/task-link")>()),
  useTaskNavigate: () => mocks.navigate,
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => mocks.queryClient,
}));
vi.mock("@/contexts/settings-modal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/settings-modal")>()),
  useSettingsModalOptional: () => null,
}));

// The dialog's form reaches the app's tRPC contexts; the view only hands it props.
vi.mock("@/components/create-task-from-comments-dialog", () => ({
  CreateTaskFromCommentsDialog: function CreateTaskFromCommentsDialog() {
    return null;
  },
}));

vi.mock("@/contexts/task-navigation", () => ({
  useTaskNavigation: () => null,
  useInPlaceTaskNavigate: () => null,
}));
vi.mock("@/hooks/use-custom-link-interceptor", () => ({
  useCustomLinkInterceptor: () => ({ effectiveProjectId: "project", effectiveTaskId: "task" }),
}));

vi.mock("@/hooks/use-composer-upload-ownership", () => ({
  useComposerUploadOwnership: (key: string | null) => {
    if (key === null) return null;
    mocks.ownershipKeys.push(key);
    return mocks.ownershipFor ? mocks.ownershipFor(key) : mocks.ownership;
  },
}));

vi.mock("@/hooks/use-mobile", () => ({
  useIsNarrow: () => false,
  useViewportResolved: () => true,
}));

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));

vi.mock("@/hooks/use-create-manager-task", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-create-manager-task")>();
  return {
    useCreateManagerTask: (projectId: string) =>
      mocks.realManagerHook
        ? actual.useCreateManagerTask(projectId)
        : { create: mocks.mutateAsync, isPending: false },
  };
});

vi.mock("@/hooks/use-task-detail-readiness", () => ({
  useTaskDetailReadiness: () => ({ actionsConfirmed: true }),
}));
vi.mock("@/hooks/use-task-entity-cache", () => ({
  useTaskEntity: () => ({ data: { kind: "task" } }),
}));
vi.mock("@/contexts/finding-readiness", () => ({ useFindingReadiness: () => true }));

vi.mock("@/lib/task-state/client-actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/task-state/client-actions")>()),
  renderedTaskAction: () => ({ kind: "request_replanning", ownerKind: "plan", ownerId: "plan" }),
}));

vi.mock("@/components/providers", () => {
  const invalidate = { invalidate: () => Promise.resolve() };
  const mutation = { useMutation: () => ({ mutateAsync: mocks.mutateAsync, isPending: false }) };
  return {
    trpc: {
      useUtils: () => ({
        task: {
          actions: invalidate,
          planSlice: invalidate,
          list: invalidate,
          findingDecisionCards: invalidate,
          getValidationTarget: invalidate,
          snapshot: invalidate,
          resultSlice: invalidate,
        },
      }),
      task: {
        actions: { useQuery: () => ({ data: { availableActions: [] } }) },
        requestReplanning: mutation,
        answerValidationFinding: mutation,
        createQuick: mutation,
        createManager: mutation,
        startTask: mutation,
      },
      workflow: {
        list: {
          useQuery: () => ({ data: mocks.quickWorkflows }),
        },
      },
      project: {
        get: {
          useQuery: () => ({
            data: mocks.quickProject ?? undefined,
            isLoading: false,
            ...mocks.quickProjectRead,
          }),
        },
        list: { _def: () => ({ path: ["project", "list"] }) },
        managerHome: { useQuery: () => ({ data: mocks.managerHome }) },
      },
      runtime: { listForProject: { useQuery: () => ({ data: mocks.runtimeList }) } },
      runtimePref: {
        get: { useQuery: () => ({ data: mocks.runtimePref, isError: false }) },
        set: mutation,
      },
      document: {
        submitDiffComments: mutation,
        revision: { useQuery: () => ({ isLoading: false, error: null, data: undefined }) },
      },
    },
  };
});

import { RequestReplanning } from "@/components/request-replanning";
import { FindingDecisionActions } from "@/components/finding-decision-actions";
import { DocumentDiffReview } from "@/components/document-diff-review";
import { ProseInput } from "@/components/prose-input";
import { ComposerSendButton } from "@/components/chat-composer";
import { RuntimeSelect } from "@/components/runtime-select";
import {
  DocumentDiffReviewView,
  type DocumentDiffReviewSubmitter,
} from "@/components/document-diff-review-view";
import { CommentBar, type CommentBarProps } from "@/components/comments/comment-bar";
import { type SurfaceNoteFieldProps } from "@/components/comments/surface-note-field";
import { CommentProseProvider } from "@/components/inline-comment";
import { DocumentRevisionView } from "@/components/document-revision-view";
import { CreateTaskFromCommentsDialog } from "@/components/create-task-from-comments-dialog";
import { ComposerUploadOwnership, type OwnershipStorage } from "@/lib/composer-upload-ownership";
import { useDiffReviewDraft } from "@/components/diff-review/diff-review";
import { PlanReview } from "@/components/plan-review";
import { AnchoredCommentPopover } from "@/components/comments/anchored-comment-popover";
import { QuickCreateForm } from "@/components/quick-create-form";
import { Button } from "@/components/ui/button";
import { Select, SelectItem, SelectValue } from "@/components/ui/select";
import { CollabWorkflowMarker } from "@/components/workflow-select";
import { NO_CREDENTIAL_MESSAGE } from "@/lib/connection-label";

interface Props {
  children?: ReactNode;
  render?: ReactNode;
  value?: object;
  submitter?: object;
  "data-testid"?: string;
  action?: Props;
  onClick?: (event: object) => void;
}

/** The props of the first element of `type`. A test casts them to the props it reads. */
function find(node: ReactNode, type: object): object {
  const found = search(node, type);
  if (!found) throw new Error("element not rendered");
  return found;
}

function search(node: ReactNode, type: object): Props | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    const element = child as ReactElement<Props>;
    if (element.type === type) return element.props;
    const nested = search(element.props.render, type) ?? search(childrenOf(element), type);
    if (nested) return nested;
  }
  return undefined;
}

interface Hint {
  hint: string;
  role?: string;
  testId?: string;
  focusLabel?: string;
}

/** Every reason the tree's controls show in their tooltips. */
function hints(node: ReactNode): Hint[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement<Props & Partial<Hint>>(child)) return [];
    const { hint } = child.props;
    return [
      ...(hint ? [{ ...child.props, hint }] : []),
      ...hints(child.props.render),
      ...hints(childrenOf(child)),
    ];
  });
}

function findByTestId(node: ReactNode, testId: string): Props {
  for (const child of Children.toArray(node)) {
    if (!isValidElement(child)) continue;
    const element = child as ReactElement<Props>;
    if (element.props["data-testid"] === testId) return element.props;
    // A CommentBar renders its host action from the `action` prop.
    const action = element.props.action;
    if (action?.["data-testid"] === testId) return action;
    for (const nested of [element.props.render, childrenOf(element)]) {
      try {
        return findByTestId(nested, testId);
      } catch {
        // Not under this branch.
      }
    }
  }
  throw new Error(`${testId} not rendered`);
}

function render(element: () => ReactNode, states: HookValue[] = []): ReactNode {
  mocks.states = states;
  mocks.stateIndex = 0;
  return element();
}

/** Runs a hook outside React with the mocked hooks above. */
function callHook<T>(hook: () => T): T {
  mocks.states = [];
  mocks.stateIndex = 0;
  return hook();
}

const STANDARD_WORKFLOW = {
  id: "wf",
  name: "Standard",
  isCollabWorkflow: false,
  isGoalWorkflow: false,
};

let owner: ReturnType<typeof memoryOwnership>;

beforeEach(() => {
  commandDrafts.reset();
  vi.clearAllMocks();
  mocks.mutateAsync.mockImplementation(() => Promise.resolve({ ok: true }));
  mocks.quickWorkflows = [{ ...STANDARD_WORKFLOW }];
  mocks.quickProjectRead = {};
  mocks.realManagerHook = false;
  mocks.queryClient = new QueryClient();
  mocks.ownershipKeys = [];
  mocks.ownershipFor = null;
  mocks.ids = [];
  mocks.effects = [];
  owner = memoryOwnership();
  mocks.ownership = owner.ownership;
});

describe("return to planning uploads", () => {
  const open = () =>
    render(() => RequestReplanning({ projectId: "project", taskId: "task" }), [true]);

  it("deletes the upload whose pill left the sent instructions", async () => {
    const input = find(open(), ProseInput) as {
      onUploaded: (ids: string[]) => void;
      onSubmit: (text: string) => void;
      attachesDocuments?: boolean;
    };
    expect(input.attachesDocuments).toBe(true);
    input.onUploaded([UPLOAD_A, UPLOAD_B]);
    input.onSubmit(`Redo it ${uploadPill(UPLOAD_A)}`);
    await flushMicrotasks();

    expect(mocks.mutateAsync).toHaveBeenCalledOnce();
    expect(owner.deleted()).toEqual([UPLOAD_B]);
    expect(mocks.ownershipKeys).toEqual(["replan:task:instance"]);
  });

  it("keeps every upload when the server refuses the instructions", async () => {
    mocks.mutateAsync.mockImplementation(() => Promise.reject(new Error("refused")));
    const input = find(open(), ProseInput) as {
      onUploaded: (ids: string[]) => void;
      onSubmit: (text: string) => void;
    };
    input.onUploaded([UPLOAD_A, UPLOAD_B]);
    input.onSubmit(`Redo it ${uploadPill(UPLOAD_A)}`);
    await flushMicrotasks();

    expect(owner.deleted()).toEqual([]);
  });
});

describe("finding decision uploads", () => {
  const target = {
    findingId: "finding",
    type: "pending_decision" as const,
    proposal: "Retry how often?",
    options: ["Retry three times.", "Never retry."],
  };
  const opened = () =>
    find(
      render(
        () =>
          FindingDecisionActions({
            projectId: "project",
            taskId: "task",
            findingRef: "F1",
            target,
          }),
        [{ kind: "option", option: 2 }],
      ),
      ProseInput,
    ) as {
      onUploaded: (ids: string[]) => void;
      onSubmit: (text: string) => void;
      attachesDocuments?: boolean;
    };

  it("deletes the upload whose pill left the sent note", async () => {
    const input = opened();
    expect(input.attachesDocuments).toBe(true);
    input.onUploaded([UPLOAD_A, UPLOAD_B]);
    input.onSubmit(`Out of scope ${uploadPill(UPLOAD_B)}`);
    await flushMicrotasks();

    expect(mocks.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ option: 2, note: `Out of scope ${uploadPill(UPLOAD_B)}` }),
    );
    expect(owner.deleted()).toEqual([UPLOAD_A]);
  });

  it("keeps every upload when the decision fails", async () => {
    mocks.mutateAsync.mockImplementation(() => Promise.reject(new Error("refused")));
    const input = opened();
    input.onUploaded([UPLOAD_A, UPLOAD_B]);
    input.onSubmit(`Out of scope ${uploadPill(UPLOAD_B)}`);
    await flushMicrotasks();

    expect(owner.deleted()).toEqual([]);
  });
});

describe("document diff comment uploads", () => {
  const draft = (id: string, body: string): DocumentDiffCommentDraft => ({
    id,
    field: "body",
    side: "after",
    line: 1,
    quote: "line",
    body,
  });
  const host = (feedback = "") => {
    commandDrafts.set("document-diff:task:instance", "feedback", feedback);
    return render(() =>
      DocumentDiffReview({
        projectId: "project",
        taskId: "task",
        expanded: false,
        diff: { target: { kind: "revision_diff", documentRef: "unc://p/document/1-2" } } as never,
      }),
    );
  };

  it("deletes only uploads no sent or held comment cites", async () => {
    const tree = host();
    const scope = (find(tree, CommentProseProvider) as Props).value as {
      onUploaded: (ids: string[]) => void;
      attachesDocuments?: boolean;
    };
    const submitter = (find(tree, DocumentDiffReviewView) as Props).submitter as {
      submit: (
        comments: DocumentDiffCommentDraft[],
        feedback: string,
        held: () => readonly DocumentDiffCommentDraft[],
      ) => Promise<boolean>;
    };
    expect(scope.attachesDocuments).toBe(true);
    scope.onUploaded([UPLOAD_A, UPLOAD_B, UPLOAD_C]);
    const sent = [draft("one", `Fix ${uploadPill(UPLOAD_A)}`)];
    const held = [draft("two", `Later ${uploadPill(UPLOAD_C)}`)];

    await expect(submitter.submit(sent, "", () => held)).resolves.toBe(true);
    await flushMicrotasks();

    expect(owner.deleted()).toEqual([UPLOAD_B]);
    expect(mocks.ownershipKeys).toEqual(["document-diff:task:instance"]);
  });

  it("flushes the overall note when switching away from the commenting body", () => {
    const drafts = commandDrafts;
    const owner = "rendered-document-diff";
    drafts.set(owner, "feedback", "Earlier text");
    const submitter: DocumentDiffReviewSubmitter = {
      owner,
      pending: false,
      discardLateUploads: vi.fn(),
      submit: vi.fn().mockResolvedValue(true),
    };
    const tree = render(() =>
      DocumentDiffReviewView({
        diff: {
          target: {
            kind: "revision_diff",
            documentRef: "unc://p/document/1",
            fromRef: null,
            toRef: "unc://p/document/1-1",
          },
          documentRef: "unc://p/document/1",
          fromRef: null,
          toRef: "unc://p/document/1-1",
          document: {
            projectSlug: "p",
            sequence: 1,
            placement: "task",
            sourceTaskRef: "unc://p/task/1",
            backing: "native",
          },
          from: null,
          to: {
            ref: "unc://p/document/1-1",
            sourceKind: "document_revision",
            title: "Guide",
            kind: "general",
            body: "Guide body.",
          },
          fields: [],
        },
        expanded: false,
        submitter,
      }),
    );
    const element = (find(tree, CommentBar) as CommentBarProps).surfaceNote;
    if (!isValidElement(element)) throw new Error("missing surface note");
    const note = (element as ReactElement<SurfaceNoteFieldProps>).props;
    const binding = note.noteBinding;
    if (!binding) throw new Error("Missing shared note binding");
    let markdown = "";
    const editor = {
      read: () => markdown,
      refresh: (text: string) => {
        markdown = text;
      },
    };
    const cleanup = binding.mount(editor);
    markdown = "Earlier text and final keys";
    cleanup();
    expect(drafts.get(owner).feedback).toBe("Earlier text and final keys");

    // The field's Mod-Enter carries the live text, not the debounced state.
    const unmount = binding.mount(editor);
    markdown = "Immediate send";
    note.onSubmit?.(markdown);
    unmount();
    expect(submitter.submit).toHaveBeenCalledWith([], "Immediate send", expect.any(Function));
  });

  it("keeps uploads held by the general note when anchored comments clear", async () => {
    const tree = host(`Overall ${uploadPill(UPLOAD_A)}`);
    const view = find(tree, DocumentDiffReviewView) as Parameters<typeof DocumentDiffReviewView>[0];
    (
      (find(tree, CommentProseProvider) as Props).value as { onUploaded: (ids: string[]) => void }
    ).onUploaded([UPLOAD_A, UPLOAD_B]);
    // Register the host's held text, including the draft when the field is hidden.
    const cleanups = mocks.effects.map(({ effect }) => effect());
    view.onCleared?.();
    await flushMicrotasks();
    expect(owner.deleted()).toEqual([UPLOAD_B]);
    for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup();
    await flushMicrotasks();
    expect(owner.deleted()).toEqual([UPLOAD_B, UPLOAD_A]);
  });

  it("tracks a note-only upload as sent", async () => {
    const tree = host();
    (
      (find(tree, CommentProseProvider) as Props).value as { onUploaded: (ids: string[]) => void }
    ).onUploaded([UPLOAD_A, UPLOAD_B]);
    const submitter = (find(tree, DocumentDiffReviewView) as Props).submitter as {
      submit: (
        comments: DocumentDiffCommentDraft[],
        feedback: string,
        held: () => readonly DocumentDiffCommentDraft[],
      ) => Promise<boolean>;
    };
    const feedback = `Overall ${uploadPill(UPLOAD_A)}`;
    await expect(submitter.submit([], feedback, () => [])).resolves.toBe(true);
    expect(mocks.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ comments: [], feedback }),
    );
    expect(owner.deleted()).toEqual([UPLOAD_B]);
  });

  it("keeps every upload and reports failure when the send fails", async () => {
    mocks.mutateAsync.mockImplementation(() => Promise.reject(new Error("offline")));
    const tree = host();
    (
      (find(tree, CommentProseProvider) as Props).value as { onUploaded: (ids: string[]) => void }
    ).onUploaded([UPLOAD_A, UPLOAD_B]);
    const submitter = (find(tree, DocumentDiffReviewView) as Props).submitter as {
      submit: (
        comments: DocumentDiffCommentDraft[],
        feedback: string,
        held: () => readonly DocumentDiffCommentDraft[],
      ) => Promise<boolean>;
    };

    await expect(submitter.submit([], `Fix ${uploadPill(UPLOAD_A)}`, () => [])).resolves.toBe(
      false,
    );
    await flushMicrotasks();

    expect(owner.deleted()).toEqual([]);
    expect(mocks.toastError).toHaveBeenCalledWith("offline");
  });
});

describe("create task from document comments uploads", () => {
  const comments = [
    { id: "one", quote: "Intro", body: `See ${uploadPill(UPLOAD_A)}` },
    { id: "two", quote: "Outro", body: `And ${uploadPill(UPLOAD_B)}` },
  ];
  const view = (note = "") => {
    commandDrafts.set("document-revision:instance", "note", note);
    const outer = render(() =>
      DocumentRevisionView({
        projectId: "project",
        documentId: "doc",
        revisionId: "revision",
        actingTaskId: "task",
        snapshot: {
          title: "Handbook",
          body: "Intro\n\nOutro",
          backing: { kind: "native" },
          access: { read: true, edit: false, reason: "read_only" },
          retention: { pinned: false, reasons: [] },
          resultRef: "unc://web/document/7-1",
        } as never,
      }),
    ) as ReactElement<Props>;
    const loaded = outer.type as (props: Props) => ReactNode;
    return render(() => loaded(outer.props), [comments, null, false]);
  };

  const registerNoteHold = () => {
    const cleanups = mocks.effects.map(({ effect }) => effect());
    return () => {
      for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup();
    };
  };

  it("deletes the upload the user removed from the brief, once the task exists", async () => {
    const tree = view();
    (
      (find(tree, CommentProseProvider) as Props).value as { onUploaded: (ids: string[]) => void }
    ).onUploaded([UPLOAD_A, UPLOAD_B]);
    findByTestId(tree, "document-comments-create-task").onClick?.({
      currentTarget: { closest: () => null },
    });
    const dialog = find(tree, CreateTaskFromCommentsDialog) as {
      trackSubmit: (brief: string, send: () => Promise<boolean>) => Promise<boolean>;
    };
    const order: string[] = [];
    const send = vi.fn(() => {
      order.push("create");
      return Promise.resolve(true);
    });

    await expect(dialog.trackSubmit(`Brief ${uploadPill(UPLOAD_A)}`, send)).resolves.toBe(true);
    order.push("created");

    expect(owner.deleted()).toEqual([UPLOAD_B]);
    expect(order).toEqual(["create", "created"]);
  });

  it("keeps every upload when the create fails", async () => {
    const tree = view();
    (
      (find(tree, CommentProseProvider) as Props).value as { onUploaded: (ids: string[]) => void }
    ).onUploaded([UPLOAD_A, UPLOAD_B]);
    findByTestId(tree, "document-comments-create-task").onClick?.({
      currentTarget: { closest: () => null },
    });
    const dialog = find(tree, CreateTaskFromCommentsDialog) as {
      trackSubmit: (brief: string, send: () => Promise<boolean>) => Promise<boolean>;
    };

    await expect(
      dialog.trackSubmit(`Brief ${uploadPill(UPLOAD_A)}`, () =>
        Promise.reject(new Error("offline")),
      ),
    ).rejects.toThrow("offline");
    await flushMicrotasks();

    expect(owner.deleted()).toEqual([]);
  });
  it("settles consumed note uploads against the edited brief", async () => {
    const tree = view(`General ${uploadPill(UPLOAD_C)}`);
    const release = registerNoteHold();
    (
      (find(tree, CommentProseProvider) as Props).value as { onUploaded: (ids: string[]) => void }
    ).onUploaded([UPLOAD_A, UPLOAD_B, UPLOAD_C]);
    findByTestId(tree, "document-comments-create-task").onClick?.({
      currentTarget: { closest: () => null },
    });
    const dialog = find(tree, CreateTaskFromCommentsDialog) as {
      comments: { quote: string; body: string }[];
      trackSubmit: (brief: string, send: () => Promise<boolean>) => Promise<boolean>;
    };
    expect(dialog.comments.at(-1)).toEqual({ quote: "", body: `General ${uploadPill(UPLOAD_C)}` });
    // The note is consumed, so a pill removed from the editable brief can be deleted.
    await expect(
      dialog.trackSubmit(`Brief ${uploadPill(UPLOAD_A)}`, () => Promise.resolve(true)),
    ).resolves.toBe(true);
    expect(owner.deleted()).toEqual([UPLOAD_B, UPLOAD_C]);
    release();
  });

  it("holds an unconsumed note's uploads until its own create", async () => {
    const tree = view(`Later ${uploadPill(UPLOAD_C)}`);
    const release = registerNoteHold();
    (
      (find(tree, CommentProseProvider) as Props).value as { onUploaded: (ids: string[]) => void }
    ).onUploaded([UPLOAD_A, UPLOAD_B, UPLOAD_C]);
    const dialog = find(tree, CreateTaskFromCommentsDialog) as {
      trackSubmit: (brief: string, send: () => Promise<boolean>) => Promise<boolean>;
    };
    // No opening consumed this note; its live text remains held.
    await expect(
      dialog.trackSubmit(`Brief ${uploadPill(UPLOAD_A)}`, () => Promise.resolve(true)),
    ).resolves.toBe(true);
    expect(owner.deleted()).toEqual([]);
    expect(owner.ownership.owned()).toContain(UPLOAD_C);
    release();
  });
});

describe("two editors on one document", () => {
  it("a save settles only the saving editor's uploads", async () => {
    const values = new Map<string, string>();
    const storage: OwnershipStorage = {
      get: (name) => values.get(name) ?? null,
      set: (name, value) => values.set(name, value),
      remove: (name) => values.delete(name),
    };
    const deleted: string[] = [];
    const remove = (ids: readonly string[]) => {
      deleted.push(...ids);
      return Promise.resolve([...ids]);
    };
    // Each editor keys its ownership with its own instance id.
    const first = new ComposerUploadOwnership("document:doc:first", storage, remove);
    const second = new ComposerUploadOwnership("document:doc:second", storage, remove);
    first.add([UPLOAD_A, UPLOAD_B]);
    second.add([UPLOAD_C]);

    await first.track(
      `Body ${uploadPill(UPLOAD_A)}`,
      () => Promise.resolve(true),
      () => "",
    );

    expect(deleted).toEqual([UPLOAD_B]);
    expect(second.owned()).toEqual([UPLOAD_C]);
  });
});

/** Ownership per key over one page-wide storage, as the hook builds it. */
function sharedOwnerships() {
  const values = new Map<string, string>();
  const storage: OwnershipStorage = {
    get: (name) => values.get(name) ?? null,
    set: (name, value) => values.set(name, value),
    remove: (name) => values.delete(name),
  };
  const deleted: string[] = [];
  const remove = (ids: readonly string[]) => {
    deleted.push(...ids);
    return Promise.resolve([...ids]);
  };
  mocks.ownershipFor = (key) => new ComposerUploadOwnership(key, storage, remove);
  return { deleted, mount: (key: string) => new ComposerUploadOwnership(key, storage, remove) };
}

describe("two diff drawers on one task", () => {
  it("a Send from one drawer keeps the other drawer's uploads", async () => {
    const { deleted } = sharedOwnerships();
    mocks.ids = ["first", "second"];
    const first = callHook(() => useDiffReviewDraft("task"));
    const second = callHook(() => useDiffReviewDraft("task"));
    // U sits in an unsent comment of the first drawer.
    first.uploadOwnership?.add([UPLOAD_A]);
    second.uploadOwnership?.add([UPLOAD_B]);

    await second.uploadOwnership?.track(
      "plain feedback",
      () => Promise.resolve(true),
      () => "",
    );

    expect(mocks.ownershipKeys).toEqual(["diff:task:first", "diff:task:second"]);
    expect(deleted).toEqual([UPLOAD_B]);
    expect(first.uploadOwnership?.owned()).toEqual([UPLOAD_A]);
  });
});

describe("one plan in the chat and a drawer", () => {
  it("a drawer send keeps the upload in the chat's open selection comment", async () => {
    const { deleted, mount } = sharedOwnerships();
    const chat = mount("plan:plan");
    const drawer = mount("plan:plan");
    chat.add([UPLOAD_A]);
    const holdText = (read: () => string) => chat.holdText(read);
    // The chat's open editor holds its live text before the draft is saved.
    const tree = render(
      () =>
        PlanReview({
          content: "Plan",
          projectId: "project",
          taskId: "task",
          comments: [{ id: "open", quote: "selected", body: "" }],
          onAddComment: () => undefined,
          onUploaded: (ids) => {
            chat.add(ids);
          },
          holdText,
        }),
      [null, null, { id: "open", mode: "edit", anchored: true }],
    );
    const popup = find(tree, AnchoredCommentPopover) as {
      card: { onDraftChange: (body: string) => void };
    };
    popup.card.onDraftChange(`Unsent ${uploadPill(UPLOAD_A)}`);
    const registration = mocks.effects.find(({ deps }) => deps?.includes(holdText));
    if (!registration) throw new Error("PlanReview did not register its open comment");
    const unregister = registration.effect();

    await drawer.track(
      "Existing comment",
      () => Promise.resolve(true),
      () => "",
    );
    expect(deleted).toEqual([]);

    // The popover closed without adding: its upload goes with the next send.
    unregister?.();
    await drawer.track(
      "Another comment",
      () => Promise.resolve(true),
      () => "",
    );
    expect(deleted).toEqual([UPLOAD_A]);
  });
});

describe("quick create on a project whose connection is not ready", () => {
  const connection = (ready: boolean) => ({
    kind: ready ? "pat" : null,
    integrationId: null,
    label: ready ? "Personal access token (fallback)" : "Not connected",
    ready,
    problems: ready ? [] : [{ code: "no_credential", message: NO_CREDENTIAL_MESSAGE }],
  });
  const form = (ready: boolean, deliverable: "code" | "answer" = "code") => {
    mocks.quickProject = {
      id: "project",
      repoUrl: "https://github.com/o/r",
      defaultBranch: "main",
      connection: connection(ready),
    };
    mocks.drafts = {
      "unc.quickCreateDraft.project": "Fix the flaky login test",
      "unc.quickCreateDraft.project.deliverable": deliverable,
    };
    return render(() => QuickCreateForm({ projectId: "project", open: true, onClose: vi.fn() }));
  };
  const toggle = (tree: ReactNode) => findByTestId(tree, "quick-create-deliverable-toggle");
  /** Create, then Create & open. */
  const buttons = (node: ReactNode): (Props & { disabled?: boolean })[] =>
    Children.toArray(node).flatMap((child) => {
      if (!isValidElement<Props>(child)) return [];
      return child.type === Button
        ? [child.props]
        : [...buttons(child.props.render), ...buttons(childrenOf(child))];
    });
  const offered = (tree: ReactNode) =>
    (["code", "answer", "collab", "manager"] as const).filter((type) => {
      try {
        findByTestId(tree, `quick-create-deliverable-${type}`);
        return true;
      } catch {
        return false;
      }
    });
  const deliverableKey = "unc.quickCreateDraft.project.deliverable";
  /** Where the form says why Code is blocked, and what it says. */
  const reason = (tree: ReactNode) =>
    hints(tree).map(({ hint, testId, focusLabel }) => ({ hint, testId, focusLabel }));
  const blockedOn = (focusLabel: string) => [
    { hint: NO_CREDENTIAL_MESSAGE, testId: "quick-create-code-blocked", focusLabel },
  ];

  it("hides Code and Manager, selects Other for a saved Code, and keeps the saved Type", async () => {
    const tree = form(false);
    expect(offered(tree)).toEqual(["answer"]);
    expect(toggle(tree).value).toEqual(["answer"]);
    expect(reason(tree)).toEqual(blockedOn("Type"));
    (find(tree, Button) as Props).onClick?.({});
    await flushMicrotasks();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ deliverable: "answer", brief: "Fix the flaky login test" }),
    );
    expect(mocks.clearDraft).not.toHaveBeenCalledWith(deliverableKey);
  });

  it("keeps the reason on a saved Other", () => {
    const tree = form(false, "answer");
    expect(toggle(tree).value).toEqual(["answer"]);
    expect(reason(tree)).toEqual(blockedOn("Type"));
  });

  it("offers and creates the Code task once the connection is ready", async () => {
    const tree = form(true);
    expect(offered(tree)).toEqual(["code", "answer", "manager"]);
    expect(reason(tree)).toEqual([]);
    (find(tree, Button) as Props).onClick?.({});
    await flushMicrotasks();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ deliverable: "code", brief: "Fix the flaky login test" }),
    );
    expect(mocks.clearDraft).toHaveBeenCalledWith(deliverableKey);
  });

  describe("while the project is read again", () => {
    const READING = { isFetching: true, isPaused: false, isError: false };
    const DIRECTORY = [["project", "list"], { type: "query" }];
    const setDirectory = (slug: string) =>
      mocks.queryClient?.setQueryData(DIRECTORY, [{ id: "project", accountSlug: "acme", slug }]);

    it.each(["Create", "Create & open"])("%s creates the Code task", async (action) => {
      mocks.quickProjectRead = READING;
      mocks.mutateAsync.mockResolvedValue({ ok: true, id: "created", number: 7 });
      const tree = form(true);
      expect(reason(tree)).toEqual([]);
      expect(() => findByTestId(tree, "quick-create-project-error")).toThrow();
      const button = buttons(tree)[action === "Create" ? 0 : 1];
      expect(button?.disabled).toBe(false);
      button?.onClick?.({});
      await flushMicrotasks();
      expect(mocks.mutateAsync).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ deliverable: "code", brief: "Fix the flaky login test" }),
      );
      expect(mocks.navigate).toHaveBeenCalledTimes(action === "Create" ? 0 : 1);
    });

    it.each([
      ["renamed before the click", "/acme/renamed/7", () => undefined],
      ["renamed while the request is out", "/acme/again/7", () => setDirectory("again")],
      [
        "with the directory out of date",
        "/api/go/task/created",
        () => mocks.queryClient?.invalidateQueries({ queryKey: DIRECTORY }),
      ],
      [
        "with the directory being read",
        "/api/go/task/created",
        () => {
          void mocks.queryClient?.query({
            queryKey: DIRECTORY,
            queryFn: () => new Promise(() => undefined),
          });
        },
      ],
      [
        "missing from the directory",
        "/api/go/task/created",
        () => mocks.queryClient?.setQueryData(DIRECTORY, []),
      ],
    ])("Create & open reaches the task of a project %s", async (_case, href, duringCreate) => {
      mocks.quickProjectRead = READING;
      const tree = form(true);
      setDirectory("renamed");
      mocks.mutateAsync.mockImplementation(() => {
        void duringCreate();
        return Promise.resolve({ ok: true, id: "created", number: 7 });
      });
      buttons(tree)[1]?.onClick?.({});
      await flushMicrotasks();
      expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(href);
    });

    it.each([false, true])(
      "Manager Send creates, starts and opens the task, with a project directory: %s",
      async (directory) => {
        mocks.realManagerHook = true;
        mocks.quickProjectRead = READING;
        mocks.quickProject = { id: "project", repoUrl: null, accountSlug: "old", slug: "old" };
        if (directory) setDirectory("app");
        mocks.drafts = { "unc.quickCreateDraft.project.manager": "Plan the release" };
        mocks.runtimeList = [
          {
            id: "rt",
            name: "Runtime",
            socketConnected: true,
            status: "idle",
            availableAdapters: [],
          },
        ];
        mocks.managerHome = { coordinatorAgent: null };
        mocks.runtimePref = { runtimeId: "rt" };
        mocks.mutateAsync.mockResolvedValue({ ok: true, taskId: "created", number: 7 });
        try {
          const tree = render(
            () =>
              QuickCreateForm({
                projectId: "project",
                open: true,
                managerOnly: true,
                onClose: vi.fn(),
              }),
            ["", "", [], false, {}, "upload-draft"],
          );
          const send = find(tree, ComposerSendButton) as { disabled: boolean; onClick: () => void };
          expect(send.disabled).toBe(false);
          send.onClick();
          await flushMicrotasks();
          expect(mocks.mutateAsync.mock.calls).toEqual([
            [expect.objectContaining({ projectId: "project", brief: "Plan the release" })],
            [expect.objectContaining({ taskId: "created", runtimeId: "rt" })],
          ]);
          expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(
            directory ? "/acme/app/7" : "/api/go/task/created",
          );
        } finally {
          mocks.runtimeList = undefined;
          mocks.managerHome = undefined;
          mocks.runtimePref = undefined;
        }
      },
    );
  });

  it("offers a retry only when the project never loaded", () => {
    const refetch = vi.fn(() => Promise.resolve());
    mocks.quickProjectRead = { isFetching: false, isError: true, refetch };
    expect(() => findByTestId(form(true), "quick-create-project-error")).toThrow();
    mocks.quickProject = null;
    const tree = render(() =>
      QuickCreateForm({ projectId: "project", open: true, onClose: vi.fn() }),
    );
    const error = Children.toArray(findByTestId(tree, "quick-create-project-error").children);
    expect(error[0]).toBe("Couldn't load the project.");
    const [retry] = error.filter((node) => isValidElement<Props>(node));
    retry?.props.onClick?.({});
    expect(refetch).toHaveBeenCalledOnce();
  });

  it("offers Manager, selected, in a project with no general workflow", () => {
    mocks.quickWorkflows = [];
    mocks.quickProject = { id: "project", repoUrl: null };
    mocks.drafts = { "unc.quickCreateDraft.project": "Plan the hub" };
    const tree = render(() =>
      QuickCreateForm({ projectId: "project", open: true, onClose: vi.fn() }),
    );
    expect(offered(tree)).toEqual(["manager"]);
    expect(toggle(tree).value).toEqual(["manager"]);
  });

  it("brings a saved Collab back once a collab workflow exists again", async () => {
    mocks.quickWorkflows = [{ ...STANDARD_WORKFLOW }];
    mocks.quickProject = { id: "project", repoUrl: null };
    mocks.drafts = {
      "unc.quickCreateDraft.project": "Talk it through",
      [deliverableKey]: "collab",
    };
    const open = () =>
      render(() => QuickCreateForm({ projectId: "project", open: true, onClose: vi.fn() }));
    const tree = open();
    expect(offered(tree)).toEqual(["answer", "manager"]);
    expect(toggle(tree).value).toEqual(["answer"]);
    (find(tree, Button) as Props).onClick?.({});
    await flushMicrotasks();
    expect(mocks.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ deliverable: "answer", workflowId: "wf" }),
    );
    expect(mocks.clearDraft).not.toHaveBeenCalledWith(deliverableKey);

    mocks.quickWorkflows = [
      { ...STANDARD_WORKFLOW },
      { id: "collab", name: "Collab", isCollabWorkflow: true, isGoalWorkflow: false },
    ];
    const restored = open();
    expect(offered(restored)).toEqual(["answer", "collab", "manager"]);
    expect(toggle(restored).value).toEqual(["collab"]);
    (find(restored, Button) as Props).onClick?.({});
    await flushMicrotasks();
    expect(mocks.mutateAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "collab", deliverable: "answer", workflowId: "collab" }),
    );
  });

  it("marks collab workflows with the icon, never a text tag, in the trigger and options", () => {
    mocks.quickWorkflows = [
      { id: "c1", name: "Discussion", isCollabWorkflow: true, isGoalWorkflow: false },
      { id: "c2", name: "bughunt", isCollabWorkflow: true, isGoalWorkflow: false },
    ];
    mocks.quickProject = { id: "project", repoUrl: null };
    // A saved `chat` Type opens as Collab.
    mocks.drafts = { "unc.quickCreateDraft.project": "Talk", [deliverableKey]: "chat" };
    const tree = render(() =>
      QuickCreateForm({ projectId: "project", open: true, onClose: vi.fn() }),
    );
    expect(toggle(tree).value).toEqual(["collab"]);
    const elements = (node: ReactNode): ReactElement<Props>[] =>
      Children.toArray(node).flatMap((child) => {
        if (typeof child === "string") return [];
        if (!isValidElement(child)) return [];
        const element = child as ReactElement<Props>;
        return [element, ...elements(element.props.render), ...elements(element.props.children)];
      });
    const texts = (node: ReactNode): string[] =>
      Children.toArray(node).flatMap((child) =>
        typeof child === "string"
          ? [child]
          : isValidElement(child)
            ? texts((child as ReactElement<Props>).props.children)
            : [],
      );
    const select = find(tree, Select) as Props;
    const items = elements(select.children).filter(({ type }) => type === SelectItem);
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(search(item.props.children, CollabWorkflowMarker)).toBeDefined();
      expect(texts(item.props.children)).not.toContain("Collab");
    }
    // The closed trigger renders through SelectValue's callback.
    const value = (find(select.children, SelectValue) as { children: (v: string) => ReactNode })
      .children;
    const closed = value("c2");
    expect(search(closed, CollabWorkflowMarker)).toBeDefined();
    expect(texts(closed)).toEqual(["bughunt"]);
  });

  it("offers no goal workflow when no Type is available", () => {
    mocks.quickWorkflows = [
      { id: "goal-a", name: "Goal A", isCollabWorkflow: false, isGoalWorkflow: true },
      { id: "goal-b", name: "Goal B", isCollabWorkflow: false, isGoalWorkflow: true },
    ];
    const tree = form(false);
    expect(() => toggle(tree)).toThrow();
    expect(() => find(tree, Select)).toThrow();
    expect(findByTestId(tree, "quick-create-no-workflows")).toBeDefined();
    expect(reason(tree)).toEqual(blockedOn("Create"));
  });
});

describe("quick-create types", () => {
  it("parses stored defaults and never restores Manager as a default", () => {
    expect(quickCreateIntent("manager", true, false)).toBe("code");
    expect(quickCreateIntent("manager", false, false)).toBe("answer");
    expect(quickCreateIntent("answer", true, false)).toBe("answer");
    expect(quickCreateIntent("collab", false, false)).toBe("collab");
    // A saved `chat` Type decodes as Collab.
    expect(quickCreateIntent("chat", true, false)).toBe("collab");
    expect(quickCreateIntent("code", false, false)).toBe("answer");
    expect(quickCreateIntent("code", true, true)).toBe("manager");
  });
  it.each(["code", "answer", "collab", "manager"] as const)(
    "filters workflows for %s",
    (intent) => {
      const workflows = [
        { name: "standard", isGoalWorkflow: false, isCollabWorkflow: false },
        { name: "goal", isGoalWorkflow: true, isCollabWorkflow: false },
        { name: "collab", isGoalWorkflow: false, isCollabWorkflow: true },
      ];
      expect(
        workflows.filter((w) => quickCreateWorkflowMatches(intent, w)).map((w) => w.name),
      ).toEqual(
        intent === "code"
          ? ["standard", "goal"]
          : intent === "answer"
            ? ["standard"]
            : intent === "collab"
              ? ["collab"]
              : [],
      );
    },
  );
});

describe("task identity options", () => {
  const standard = { id: "s", isGoalWorkflow: false, isCollabWorkflow: false };
  const goal = { id: "g", isGoalWorkflow: true, isCollabWorkflow: false };
  const collab = { id: "c", isGoalWorkflow: false, isCollabWorkflow: true };
  it("offers only Types with a matching workflow, Code only with a ready repo", () => {
    expect(offeredTypes({ workflows: [standard, goal, collab], codeReady: true })).toEqual([
      "code",
      "answer",
      "collab",
    ]);
    expect(offeredTypes({ workflows: [standard, goal, collab], codeReady: false })).toEqual([
      "answer",
      "collab",
    ]);
    expect(offeredTypes({ workflows: [collab], codeReady: true })).toEqual(["collab"]);
    expect(offeredTypes({ workflows: [goal], codeReady: true })).toEqual(["code"]);
    expect(offeredTypes({ workflows: [collab], codeReady: false, current: "code" })).toEqual([
      "code",
      "collab",
    ]);
    expect(offeredTypes({ workflows: [], codeReady: true })).toEqual([]);
  });
  it("picks defaults and landing Types", () => {
    expect(firstWorkflowFor("code", [goal, standard])).toBe(standard);
    expect(firstWorkflowFor("code", [goal])).toBe(goal);
    expect(firstWorkflowFor("answer", [goal, collab])).toBeUndefined();
    expect(firstWorkflowFor("collab", [standard, collab])).toBe(collab);
    expect(identityForWorkflow(goal, "collab")).toBe("code");
    expect(identityForWorkflow(collab, "code")).toBe("collab");
    expect(identityForWorkflow(standard, "collab")).toBe("answer");
    expect(identityForWorkflow(standard, "code")).toBe("code");
    expect(identityType({ kind: "collab", deliveryCode: "not_required" })).toBe("collab");
    expect(identityType({ kind: "goal", deliveryCode: "required" })).toBe("code");
  });
  it("admits goal workflows only when Code is reachable", () => {
    expect(workflowChoiceApplicable(goal, "collab", true)).toBe(true);
    expect(workflowChoiceApplicable(goal, "collab", false)).toBe(false);
    expect(workflowChoiceApplicable(goal, "answer", false)).toBe(false);
    expect(workflowChoiceApplicable(goal, "code", false)).toBe(true);
    expect(workflowChoiceApplicable(collab, "code", false)).toBe(true);
  });
  it("keeps structural and provider identities fixed", () => {
    const base = { kind: "collab", phase: "setup" };
    expect(canEditTaskIdentity(base)).toBe(true);
    expect(canEditTaskIdentity({ ...base, phase: "execute" })).toBe(false);
    expect(canEditTaskIdentity({ ...base, kind: "manager" })).toBe(false);
    expect(canEditTaskIdentity({ ...base, goalTaskId: "g" })).toBe(false);
    expect(canEditTaskIdentity({ ...base, parentTaskId: "p" })).toBe(false);
    expect(canEditTaskIdentity({ ...base, integrationOriginChannelKey: "k" })).toBe(false);
  });
});

describe("Manager quick-create failures", () => {
  it.each([
    [false, "No placeable runtime available"],
    [true, "No placeable runtime available"],
    [false, "Network request failed"],
    [true, "Network request failed"],
    [false, "Manager workflow is not configured"],
    [true, "Manager workflow is not configured"],
  ] as const)("keeps the draft and reports %s / %s", async (andGo, message) => {
    const brief = `Review this ${uploadPill(UPLOAD_A)}`;
    mocks.quickProject = { id: "project", repoUrl: null };
    mocks.drafts = { "unc.quickCreateDraft.project": brief };
    mocks.mutateAsync.mockRejectedValue(new Error(message));
    const onClose = vi.fn();
    const onCreated = vi.fn();
    const onNavigate = vi.fn();
    const tree = render(
      () => QuickCreateForm({ projectId: "project", open: true, onClose, onCreated, onNavigate }),
      ["", "", [], true, {}, "upload-draft"],
    );
    expect(findByTestId(tree, "quick-create-deliverable-toggle").value).toEqual(["manager"]);
    const input = find(tree, ProseInput) as { value: string; onSubmit: () => void };
    const submit = () => {
      if (andGo) input.onSubmit();
      else (find(tree, Button) as Props).onClick?.({});
    };
    submit();
    await flushMicrotasks();

    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(message);
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(mocks.clearDraft).not.toHaveBeenCalled();
    expect(input.value).toBe(brief);
    expect(mocks.drafts["unc.quickCreateDraft.project"]).toBe(brief);
    const request = { open: andGo, draftId: "upload-draft", documentRefs: [] };
    expect(mocks.mutateAsync).toHaveBeenCalledWith(brief, expect.objectContaining(request));

    // A retry submits the same brief and upload scope.
    submit();
    await flushMicrotasks();
    expect(mocks.mutateAsync).toHaveBeenNthCalledWith(2, brief, expect.objectContaining(request));
  });

  it("keeps the project composer's keyboard submit behind its runtime gate", async () => {
    const brief = "Plan the release";
    mocks.quickProject = { id: "project", repoUrl: null };
    mocks.drafts = { "unc.quickCreateDraft.project.manager": brief };
    mocks.runtimeList = [];
    try {
      const tree = render(
        () =>
          QuickCreateForm({
            projectId: "project",
            open: true,
            managerOnly: true,
            onClose: vi.fn(),
          }),
        ["", "", [], false, {}, "upload-draft"],
      );
      expect((find(tree, ComposerSendButton) as { disabled: boolean }).disabled).toBe(true);
      // Both the runtime and Send say why; only Send announces it.
      const reason =
        "No runtime connected. Connect one in Settings → Runtimes to start a Manager task.";
      expect(find(tree, RuntimeSelect)).toMatchObject({ connectedRuntimes: [], hint: reason });
      expect(find(tree, RuntimeSelect)).not.toHaveProperty("hintRole");
      expect(hints(tree).filter(({ role }) => role)).toMatchObject([
        { hint: reason, testId: "project-manager-blocked", focusLabel: "Send message" },
      ]);
      const input = find(tree, ProseInput) as { onSubmit: () => void };
      input.onSubmit();
      await flushMicrotasks();
      expect(mocks.mutateAsync).not.toHaveBeenCalled();
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith(reason);
      expect(mocks.drafts["unc.quickCreateDraft.project.manager"]).toBe(brief);
    } finally {
      mocks.runtimeList = undefined;
    }
  });

  it("keeps the project composer's Send off until its agent preferences load", async () => {
    const brief = "Plan the release";
    mocks.quickProject = { id: "project", repoUrl: null };
    mocks.drafts = { "unc.quickCreateDraft.project.manager": brief };
    mocks.runtimeList = [
      { id: "rt", name: "Runtime", socketConnected: true, status: "idle", availableAdapters: [] },
    ];
    const renderForm = () =>
      render(
        () =>
          QuickCreateForm({
            projectId: "project",
            open: true,
            managerOnly: true,
            onClose: vi.fn(),
          }),
        ["", "", [], false, {}, "upload-draft"],
      );
    try {
      // A live cached runtime alone does not make Start ready: the Manager
      // workflow's agent and the saved runtime are still loading.
      let tree = renderForm();
      expect((find(tree, ComposerSendButton) as { disabled: boolean }).disabled).toBe(true);
      (find(tree, ProseInput) as { onSubmit: () => void }).onSubmit();
      await flushMicrotasks();
      expect(mocks.mutateAsync).not.toHaveBeenCalled();
      expect(mocks.toastError).not.toHaveBeenCalled();
      expect(mocks.drafts["unc.quickCreateDraft.project.manager"]).toBe(brief);

      mocks.managerHome = { coordinatorAgent: null };
      tree = renderForm();
      expect((find(tree, ComposerSendButton) as { disabled: boolean }).disabled).toBe(true);

      mocks.runtimePref = { runtimeId: "rt" };
      tree = renderForm();
      expect((find(tree, ComposerSendButton) as { disabled: boolean }).disabled).toBe(false);
    } finally {
      mocks.runtimeList = undefined;
      mocks.managerHome = undefined;
      mocks.runtimePref = undefined;
    }
  });
});
