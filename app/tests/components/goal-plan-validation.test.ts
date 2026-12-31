import type { ValidationDotInput } from "@/lib/validation-dot";
import { QueryClient } from "@tanstack/react-query";
import {
  Children,
  createElement,
  isValidElement,
  type EffectCallback,
  type ReactElement,
  type ReactNode,
  type SetStateAction,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { CommandOutboxProvider } from "@/components/command-outbox-provider";
import { CommandOutbox, commandFailure, type CommandTransport } from "@/lib/command-outbox";
import { commandOverlay } from "@/lib/command-overlay";
import { CommandDraftStore } from "@/lib/command-drafts";
import { planDecisionStatus } from "@/lib/plan-decision-status";
import type { ClientCommandOutcome, CommandRow } from "@/lib/command-contract";
import type { CommentNavigationItem } from "@/components/comments/comment-navigator";
import type { SurfaceNoteFieldProps } from "@/components/comments/surface-note-field";
import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";
import { commandStorage, deferred, entry, outcome } from "../helpers/client-commands";
import { must } from "../helpers/assert";

// eslint-disable-next-line typescript/no-restricted-types -- The different hook call sites carry different types.
type HookSlot = unknown;
interface PostCancellationGate {
  roundId: string;
  open: boolean;
  availableActions: TaskAvailableAction[];
}
let drafts: CommandDraftStore;

const VALIDATION_REFUSAL = "The automatic validator did not finish.";

const state = vi.hoisted(() => ({
  ready: true,
  role: "reviewer" as string | null,
  unavailable: false,
  gateOpen: true,
  postCancellation: null as PostCancellationGate | null,
  mutate: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
  cursor: 0,
  scope: "",
  slots: new Map<string, HookSlot>(),
  effects: [] as EffectCallback[],
  outbox: null as CommandOutbox | null,
  mutationOptions: new Map<string, { onSuccess?: () => Promise<void> }>(),
  invalidations: new Map<string, Promise<void>>(),
  invalidated: [] as string[],
  client: null as QueryClient | null,
  /** The held `task.requestValidation` response; pending unless a test settles it. */
  validationResponse: new Promise<{ status: string }>(() => undefined),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useMemo: <T>(read: () => T) => read(),
  useCallback: <T>(fn: T) => fn,
  useRef: <T>(current: T) => stateSlot({ current })[0],
  useState: stateSlot,
  useEffect: (effect: EffectCallback) => {
    state.effects.push(effect);
  },
  useLayoutEffect: (effect: EffectCallback) => {
    state.effects.push(effect);
  },
  useInsertionEffect: (effect: EffectCallback) => {
    effect();
  },
  // The view's only direct context read is the comment layer scope, unset here.
  useContext: () => null,
  useSyncExternalStore: <T>(_subscribe: (listener: () => void) => () => void, read: () => T) =>
    read(),
  useId: () => "id",
}));
vi.mock("@/hooks/use-task-detail-readiness", () => ({
  useTaskDetailReadiness: () => ({
    canDecidePlan: state.ready,
    unconfirmed: () => (state.ready ? null : "waiting for task state to load"),
  }),
}));
vi.mock("@/hooks/use-task-entity-cache", () => ({
  useNormalizedTaskSnapshot: () => ({ data: {} }),
}));
vi.mock("@/hooks/use-task-heavy-slices", () => ({
  useTaskHeavySlices: () => ({
    data: {
      taskState: {
        availableActions: [
          { kind: "approve_plan", ownerKind: "plan", ownerId: "plan" },
          { kind: "reject_plan", ownerKind: "plan", ownerId: "plan" },
        ],
      },
      workflow: { coordinatorRoleId: "goalie" },
      agents: [
        { id: 17, roleId: "former-goalie", wireName: "coordinator", executionGeneration: 4 },
      ],
      goalPlanValidatorRoleId: state.role,
      defaultValidatorRoleId: null,
      planValidationUnavailable: state.unavailable
        ? { planId: "plan", reason: VALIDATION_REFUSAL }
        : null,
    },
    slices: {
      validation: {
        browserValidationGates: {
          plan: {
            planId: "plan",
            gate: { open: state.gateOpen, postCancellation: state.postCancellation },
          },
        },
      },
    },
  }),
}));
// TanStack is externalized, so its hooks bind to the unmocked React; the
// mutation-count hook reads the test's client through the same filter path.
vi.mock("@tanstack/react-query", async (original) => {
  const actual = await original<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useIsMutating: (filters: Parameters<QueryClient["isMutating"]>[0]) =>
      must(state.client, "query client").isMutating(filters),
  };
});
vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({
      task: new Proxy(
        {},
        {
          get: (_target, procedure: string) => ({
            invalidate: () => {
              state.invalidated.push(procedure);
              return state.invalidations.get(procedure) ?? Promise.resolve();
            },
            // The post-admission read (`confirmValidationSlice`); its retry
            // path is covered in validation-status-buttons.test.ts.
            fetch: () => {
              state.invalidated.push(`fetch:${procedure}`);
              return Promise.resolve({});
            },
          }),
        },
      ),
    }),
    task: new Proxy(
      {},
      {
        get: (_target, procedure: string) => ({
          _def: () => ({ path: ["task", procedure] }),
          useMutation: (options: { onSuccess?: () => Promise<void> }) => {
            state.mutationOptions.set(procedure, options);
            return {
              // A validation request runs as a real mutation in the test's
              // QueryClient: pending until its held response and its awaited
              // `onSuccess` settle, as TanStack keeps it in the app.
              mutate: (variables: Parameters<typeof state.mutate>[0]) => {
                state.mutate(variables);
                if (procedure !== "requestValidation") return;
                const client = must(state.client, "query client");
                void client
                  .getMutationCache()
                  .build(client, {
                    mutationKey: [["task", procedure]],
                    mutationFn: () => state.validationResponse,
                    onSuccess: options.onSuccess,
                  })
                  .execute(variables)
                  .catch(() => undefined);
              },
              isPending: false,
            };
          },
        }),
      },
    ),
  },
}));
vi.mock("@/components/command-draft-provider", () => ({
  useCommandDraftStore: () => drafts,
  commandDraftOwner: (surface: string, ownerRef: string) => `${surface}:${ownerRef}`,
  // Backed by the test's draft store, so a field set by one render reads back
  // in the next, and every mount of the same plan shares it.
  useCommandDraftState: <T>(owner: string, field: string, initial: T) => {
    const read = () => (drafts.get(owner)[field] as T | undefined) ?? initial;
    return [
      read(),
      (next: SetStateAction<T>) => {
        drafts.set(
          owner,
          field,
          (typeof next === "function" ? (next as (value: T) => T)(read()) : next) as never,
        );
      },
    ];
  },
}));
vi.mock("@/components/command-outbox-provider", async (original) => ({
  ...(await original<typeof import("@/components/command-outbox-provider")>()),
  useCommandOutbox: () => state.outbox,
}));
vi.mock("@/lib/browser-command", async (original) => ({
  ...(await original<typeof import("@/lib/browser-command")>()),
  browserCommandRequestHash: () => Promise.resolve("plan-request-hash"),
}));
vi.mock("sonner", () => ({ toast: { error: state.error, success: state.success } }));
vi.mock("@/hooks/use-task-command-reconciliation", () => ({
  useTaskCommandReconciliation: () => undefined,
}));
vi.mock("@/hooks/use-composer-upload-ownership", () => ({
  useComposerUploadOwnership: () => null,
}));

vi.mock("@/components/plan-review", () => ({ PlanReview: () => null }));
vi.mock("@/components/plan-diff-view", () => ({ PlanDiffView: () => null }));
vi.mock("@/components/markdown-view", () => ({ MarkdownView: () => null }));
vi.mock("@/components/inline-comment", () => ({
  useCommentUploadGate: () => ({ uploading: false, report: vi.fn(), holdSwitch: () => false }),
}));
vi.mock("@/components/prose-input", () => ({ ProseInput: () => null }));

import { PlanApprovalView } from "@/components/plan-approval-view";

function stateSlot<T>(initial?: T | (() => T)): [T, (next: SetStateAction<T>) => void] {
  const index = state.scope + ":" + state.cursor++;
  // A function seeds lazily, as React's `useState` does.
  if (!state.slots.has(index))
    state.slots.set(index, typeof initial === "function" ? (initial as () => T)() : initial);
  return [
    state.slots.get(index) as T,
    (next) => {
      state.slots.set(
        index,
        typeof next === "function" ? (next as (value: T) => T)(state.slots.get(index) as T) : next,
      );
    },
  ];
}

const cleanups: (() => void)[] = [];
function commitEffects() {
  for (const effect of state.effects.splice(0)) {
    const cleanup = effect();
    if (typeof cleanup === "function") cleanups.push(cleanup);
  }
}

function planView(options: Parameters<typeof PlanApprovalView>[0]) {
  state.cursor = 0;
  state.scope = options.approveTestIdPrefix ?? "plan-approve-full";
  const tree = PlanApprovalView(options);
  commitEffects();
  return tree;
}

function planChildren(node: ReactElement<{ children?: ReactNode }>): ReactNode {
  // The tooltip owns the wrapper, but the controls and their props are the
  // subjects of these assertions. Materialize the wrapper's render prop.
  if (
    typeof node.type === "function" &&
    node.type.name === "ControlHint" &&
    isValidElement<{ children: (describedBy?: string) => ReactNode; hint?: string }>(node) &&
    typeof node.props.children === "function"
  ) {
    return node.props.children(node.props.hint ? "control-reason" : undefined);
  }
  return node.props.children;
}

function controls(
  approvalStatus: "pending" | "approved" | "rejected" = "pending",
  mode: "approve" | "readonly" = "approve",
  validations: ValidationDotInput[] = [],
  options: { isGoal?: boolean; hasValidator?: boolean } = {},
) {
  const tree = planView({
    projectId: "project",
    taskId: "goal",
    isGoal: options.isGoal ?? true,
    plan: { id: "plan", content: "Goal Plan", approvalStatus },
    compareWith: null,
    mode,
    validations,
    hasValidator: options.hasValidator ?? false,
    planAttempts: 0,
    validationEffort: "off",
    onOpenValidation: vi.fn(),
  });
  const found: Record<string, { onClick: () => void; disabled: boolean; children?: ReactNode }> =
    {};
  function visit(node: ReactNode): void {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== "object" || !("props" in node)) return;
    const props = (
      node as ReactElement<{
        "data-testid"?: string;
        children?: ReactNode;
        render?: ReactNode;
        onClick: () => void;
        disabled: boolean;
      }>
    ).props;
    if (typeof props["data-testid"] === "string") found[props["data-testid"]] = props;
    visit(planChildren(node as ReactElement<{ children?: ReactNode }>));
    visit((props as { decisions?: ReactNode }).decisions);
    visit(props.render);
  }
  visit(tree);
  return found;
}
beforeEach(() => {
  state.slots.clear();
  state.effects = [];
  commandOverlay.reset();
  drafts = new CommandDraftStore();
  state.ready = true;
  state.role = "reviewer";
  state.unavailable = false;
  state.gateOpen = true;
  state.postCancellation = null;
  state.mutationOptions.clear();
  state.invalidations.clear();
  state.invalidated = [];
  state.client = new QueryClient();
  state.validationResponse = new Promise(() => undefined);
  vi.clearAllMocks();
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  state.outbox = null;
  commandOverlay.reset();
  vi.useRealTimers();
});

/** The props the plan body tests read off the element tree. */
interface NodeProps extends Pick<
  SurfaceNoteFieldProps,
  "noteBinding" | "onEmptyChange" | "required"
> {
  children?: ReactNode;
  render?: ReactNode;
  decisions?: ReactNode;
  value?: string;
  "data-testid"?: string;
  "aria-label"?: string;
  verb?: string;
  disabled?: boolean;
  onClick?: () => void;
  disabledReason?: string;
  surfaceNote?: ReactNode;
  action?: { label?: string; count?: number; disabled?: boolean; onClick: () => void };
  items?: readonly CommentNavigationItem[];
}
type PlanNode = ReactElement<NodeProps>;

function elements(node: ReactNode, out: PlanNode[] = []) {
  if (Array.isArray(node)) {
    for (const child of node as ReactNode[]) elements(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const element = node as PlanNode;
  out.push(element);
  elements(planChildren(element), out);
  elements(element.props.render, out);
  elements(element.props.decisions, out);
  elements(element.props.surfaceNote, out);
  return out;
}

describe("plan body modes", () => {
  const plan = { id: "plan", content: "New plan", approvalStatus: "pending" as const };
  function body(options: Partial<Parameters<typeof PlanApprovalView>[0]>) {
    return elements(
      planView({
        projectId: "project",
        taskId: "goal",
        plan,
        compareWith: "Old plan",
        mode: "approve",
        validations: [],
        hasValidator: false,
        planAttempts: 0,
        validationEffort: "off",
        onOpenValidation: vi.fn(),
        ...options,
      }),
    );
  }
  const named = (tree: PlanNode[], name: string) =>
    tree.filter((node) => typeof node.type === "function" && node.type.name === name);

  it("renders New, Old or Changes as the one body, with the header in every mode", () => {
    const header = createElement("span", { "data-testid": "chat-header" });
    const fresh = body({ header });
    expect(named(fresh, "PlanReview")).toHaveLength(1);
    expect(named(fresh, "PlanDiffView")).toHaveLength(0);

    const old = body({ header, bodyMode: "old" });
    expect(named(old, "PlanReview")).toHaveLength(0);
    expect(named(old, "MarkdownView")[0]?.props.value).toBe("Old plan");
    expect(old.some((node) => node.props["data-testid"] === "chat-header")).toBe(true);

    const changes = body({ header, bodyMode: "changes" });
    expect(named(changes, "PlanReview")).toHaveLength(0);
    expect(named(changes, "PlanDiffView")[0]?.props).toMatchObject({
      oldContent: "Old plan",
      newContent: "New plan",
      scrollable: false,
    });
    expect(changes.some((node) => node.props["data-testid"] === "chat-header")).toBe(true);

    // Nothing to compare: the mode is ignored and the plan itself renders.
    expect(named(body({ bodyMode: "old", compareWith: "New plan" }), "PlanReview")).toHaveLength(1);
    expect(named(body({ bodyMode: "changes", compareWith: null }), "PlanReview")).toHaveLength(1);
  });

  it("always offers Send and switches to New before validating an anchored payload", () => {
    drafts.planApproval("plan").setComments([{ id: "c1", quote: "x".repeat(8193), body: "Why?" }]);
    const bar = (tree: PlanNode[]) => must(named(tree, "CommentBar")[0], "comment bar").props;
    const fresh = body({});
    expect(bar(fresh).verb).toBe("send");
    expect(bar(fresh).disabledReason).toMatch(/quote/i);
    const onBodyModeChange = vi.fn();
    for (const bodyMode of ["old", "changes"] as const) {
      const commentBar = bar(body({ bodyMode, onBodyModeChange }));
      expect(commentBar.verb).toBe("send");
      expect(commentBar.items).toHaveLength(0);
      expect(commentBar.disabledReason).toBeNull();
      commentBar.action?.onClick();
    }
    expect(onBodyModeChange.mock.calls).toEqual([["new"], ["new"]]);
  });

  it("returns to New without sending, then rejects directly with filled comments", async () => {
    const { storage, rows } = commandStorage([]);
    state.outbox = new CommandOutbox({
      userId: "user-1",
      storage,
      lock: async (_name, work) => work(),
      transport: {
        send: () => new Promise(() => undefined),
        lookup: () => Promise.resolve(null),
        failure: commandFailure,
      },
    });
    drafts.planApproval("plan").setComments([
      { id: "c1", quote: "New", body: "Why?" },
      { id: "c2", quote: "", body: "Recovered" },
      { id: "c3", quote: "plan", body: " " },
    ]);
    const onBodyModeChange = vi.fn();
    const reject = (bodyMode: "new" | "old" | "changes") =>
      rejectAction(body({ bodyMode, onBodyModeChange })).onClick?.();

    reject("changes");
    expect(onBodyModeChange).toHaveBeenCalledExactlyOnceWith("new");
    expect(rows.size).toBe(0);
    onBodyModeChange.mockClear();
    reject("old");
    expect(onBodyModeChange).toHaveBeenCalledExactlyOnceWith("new");
    expect(rows.size).toBe(0);
    onBodyModeChange.mockClear();
    reject("new");
    expect(onBodyModeChange).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(rows.size).toBe(1);
    });
    const row = [...rows.values()][0];
    expect(row).toMatchObject({
      kind: "rejectPlan",
      payload: {
        comments: [
          { quote: "New", body: "Why?" },
          { quote: "", body: "Recovered" },
        ],
      },
    });
    expect(row?.payload).not.toHaveProperty("feedback");
  });

  /** An outbox whose sends never settle: rows show what Reject enqueued. */
  function holdingOutbox() {
    const { storage, rows } = commandStorage([]);
    state.outbox = new CommandOutbox({
      userId: "user-1",
      storage,
      lock: async (_name, work) => work(),
      transport: {
        send: () => new Promise(() => undefined),
        lookup: () => Promise.resolve(null),
        failure: commandFailure,
      },
    });
    return rows;
  }
  const rejectAction = (tree: PlanNode[]) =>
    must(
      tree.find(
        (node) =>
          node.props["data-testid"] === "plan-approve-full-reject" ||
          node.props["data-testid"] === "plan-approve-drawer-reject",
      ),
      "Reject action",
    ).props;
  interface DialogProps {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    onSubmit?: (markdown: string) => void;

    disabled?: boolean;
    variant?: string;
  }
  const dialogPart = (tree: PlanNode[], name: string) =>
    must(named(tree, name)[0], name).props as DialogProps;
  const rejectPlanButton = (tree: PlanNode[]) =>
    must(
      tree.find((node) => (node.props as DialogProps).variant === "destructive"),
      "Reject plan button",
    ).props as DialogProps;
  const drawerHost = { draftReopen: true, approveTestIdPrefix: "plan-approve-drawer" };

  it("opens the feedback dialog from Reject without comments, in any mode, without sending", async () => {
    const rows = holdingOutbox();
    for (const bodyMode of ["new", "old", "changes"] as const) {
      drafts.set("plan:plan", "rejectDialog", "");
      const onBodyModeChange = vi.fn();
      const tree = body({ bodyMode, onBodyModeChange });
      expect(dialogPart(tree, "AlertDialog").open).toBe(false);
      const reject = rejectAction(tree);
      expect(reject.disabled).toBe(false);
      reject.onClick?.();
      expect(onBodyModeChange).not.toHaveBeenCalled();
      expect(drafts.get("plan:plan").rejectDialog).toBe("inline");
      expect(dialogPart(body({ bodyMode }), "AlertDialog").open).toBe(true);
    }
    await Promise.resolve();
    expect(rows.size).toBe(0);
  });

  it("opens the dialog only in the host whose Reject was pressed", () => {
    rejectAction(body(drawerHost)).onClick?.();
    expect(drafts.get("plan:plan").rejectDialog).toBe("drawer");
    expect(dialogPart(body(drawerHost), "AlertDialog").open).toBe(true);
    expect(dialogPart(body({}), "AlertDialog").open).toBe(false);

    dialogPart(body(drawerHost), "AlertDialog").onOpenChange?.(false);
    rejectAction(body({})).onClick?.();
    expect(dialogPart(body({}), "AlertDialog").open).toBe(true);
    expect(dialogPart(body(drawerHost), "AlertDialog").open).toBe(false);
  });

  it("rejects with the dialog's feedback alone, and never with blank feedback", async () => {
    const rows = holdingOutbox();
    drafts.set("plan:plan", "rejectDialog", "inline");
    for (const blank of ["", "   ", "&#x20;", "&#xA0;&#x20;"]) {
      drafts.set("plan:plan", "rejectFeedback", blank);
      const tree = body({});
      expect(rejectPlanButton(tree).disabled).toBe(true);
      dialogPart(tree, "SurfaceNoteField").onSubmit?.(blank);
    }
    await Promise.resolve();
    expect(rows.size).toBe(0);

    drafts.set("plan:plan", "rejectFeedback", "Split the rollout");
    const tree = body({});
    expect(rejectPlanButton(tree).disabled).toBe(false);
    dialogPart(tree, "SurfaceNoteField").onSubmit?.("unused shortcut argument");
    await vi.waitFor(() => {
      expect(rows.size).toBe(1);
    });
    const row = [...rows.values()][0];
    expect(row).toMatchObject({ kind: "rejectPlan", payload: { feedback: "Split the rollout" } });
    expect(row?.payload).not.toHaveProperty("comments");
  });

  it("sends an excerpt-less filled comment directly, without the dialog", async () => {
    const rows = holdingOutbox();
    drafts.planApproval("plan").setComments([
      { id: "c1", quote: "", body: "Recovered" },
      { id: "c2", quote: "New", body: "" },
    ]);
    const tree = body({});
    expect(named(tree, "CommentBar")[0]?.props.verb).toBe("send");
    const reject = rejectAction(tree);
    expect(reject.disabled).toBe(false);
    reject.onClick?.();
    expect(drafts.get("plan:plan").rejectDialog).toBeUndefined();
    await vi.waitFor(() => {
      expect(rows.size).toBe(1);
    });
    const row = [...rows.values()][0];
    expect(row).toMatchObject({
      kind: "rejectPlan",
      payload: { comments: [{ quote: "", body: "Recovered" }] },
    });
    expect(row?.payload).not.toHaveProperty("feedback");
  });

  it("keeps the dialog open while its feedback upload is pending", () => {
    drafts.set("plan:plan", "rejectDialog", "inline");
    const upload = drafts.trayNotes.beginUpload("plan:plan", vi.fn());
    const uploading = body({});
    expect(dialogPart(uploading, "AlertDialogCancel").disabled).toBe(true);
    expect(rejectPlanButton(uploading).disabled).toBe(true);
    dialogPart(uploading, "AlertDialog").onOpenChange?.(false);
    expect(dialogPart(body({}), "AlertDialog").open).toBe(true);

    upload.finish();
    const settled = body({});
    expect(dialogPart(settled, "AlertDialogCancel").disabled).toBe(false);
    dialogPart(settled, "AlertDialog").onOpenChange?.(false);
    expect(drafts.get("plan:plan").rejectDialog).toBe("");
    expect(dialogPart(body({}), "AlertDialog").open).toBe(false);
  });

  it("puts Validate and Discuss before the grouped Reject and Approve controls", () => {
    const tree = body({ hasValidator: true, onDiscuss: vi.fn() });
    const bar = must(named(tree, "CommentBar")[0], "comment bar");
    const order = elements(bar.props.decisions).flatMap((node) => {
      if (node.props["data-testid"] === "plan-validate") return ["Validate"];
      if (node.props["data-testid"] === "plan-approve-full-primary") return ["Approve"];
      if (node.props["data-testid"] === "plan-approve-full-reject") return ["Reject"];
      if (node.props.children === "Discuss") return ["Discuss"];
      return [];
    });
    expect(order).toEqual(["Validate", "Discuss", "Reject", "Approve"]);
    expect(bar.props.verb).toBe("send");
  });

  it("omits Discuss in the Plan drawer, which has no chat to collapse into", () => {
    const tree = body({ hasValidator: true });
    const bar = must(named(tree, "CommentBar")[0], "comment bar");
    const order = elements(bar.props.decisions).flatMap((node) => {
      if (node.props["data-testid"] === "plan-validate") return ["Validate"];
      if (node.props["data-testid"] === "plan-approve-full-primary") return ["Approve"];
      if (node.props["data-testid"] === "plan-approve-full-reject") return ["Reject"];
      if (node.props.children === "Discuss") return ["Discuss"];
      return [];
    });
    expect(order).toEqual(["Validate", "Reject", "Approve"]);
    expect(bar.props.verb).toBe("send");
  });

  it("shows anchor navigation only in New, and Clear keeps the general comment", () => {
    drafts.planApproval("plan").setComments([{ id: "c1", quote: "New", body: "Why?" }]);
    drafts.set("plan:plan", "note", "Keep this");
    const bar = (bodyMode: "new" | "old" | "changes") =>
      must(named(body({ bodyMode }), "CommentBar")[0], "comment bar").props;
    expect(bar("new").items).toHaveLength(1);
    expect(bar("old").items).toEqual([]);
    expect(bar("changes").items).toEqual([]);
    const current = bar("new") as NodeProps & { onClear: () => void };
    current.onClear();
    expect(bar("new").items).toHaveLength(0);
    expect(drafts.get("plan:plan").note).toBe("Keep this");
  });

  function mountNote(tree: PlanNode[]) {
    const field = must(
      named(tree, "SurfaceNoteField").find((node) => !("required" in node.props)),
      "general comment",
    ).props;
    const binding = must(field.noteBinding, "tray note binding");
    let markdown = field.value ?? "";
    const unmount = binding.mount({
      read: () => markdown,
      refresh: (next) => {
        markdown = next;
      },
    });
    return {
      binding,
      read: () => markdown,
      unmount,
      type(next: string) {
        markdown = next;
        field.onEmptyChange?.(false);
        return binding.captureChange();
      },
    };
  }

  it("sends the other host's undebounced text and never accepts a stale editor's callback", async () => {
    const rows = holdingOutbox();
    drafts.set("plan:plan", "rejectFeedback", "Unsent feedback");
    const inline = mountNote(body({}));
    const drawer = mountNote(body(drawerHost));
    const emit = inline.type("Only in the live editor");
    expect(drafts.get("plan:plan").note).toBeUndefined();
    const bar = must(named(body(drawerHost), "CommentBar")[0], "comment bar").props;
    bar.action?.onClick();
    await vi.waitFor(() => {
      expect(rows.size).toBe(1);
    });
    const row = must([...rows.values()][0], "captured command");
    expect(row.payload.comments).toEqual([{ quote: "", body: "Only in the live editor" }]);
    expect(row.draft?.values).toMatchObject({ note: "Only in the live editor" });
    expect(row.draft?.values).not.toHaveProperty("rejectFeedback");

    drawer.type("More text typed after Send");
    emit?.("Stale text, delayed from the outgoing lease");
    inline.binding.takeLease();
    expect(inline.read()).toBe("More text typed after Send");
    drafts.settle(row.commandId, row.draft);
    expect(drafts.get("plan:plan")).toMatchObject({
      note: "More text typed after Send",
      rejectFeedback: "Unsent feedback",
    });
    drawer.unmount();
    inline.unmount();
  });

  it("rechecks live text before Approve, even if the click has a stale disabled state", () => {
    const rows = holdingOutbox();
    const tree = body({});
    const approve = must(
      tree.find((node) => node.props["data-testid"] === "plan-approve-full-primary"),
      "Approve",
    ).props;
    const note = mountNote(tree);
    expect(approve.disabled).toBe(false);
    note.type("A");
    approve.onClick?.();
    expect(rows.size).toBe(0);
    expect(drafts.get("plan:plan").note).toBe("A");
    note.unmount();
  });

  it("uses only the general note as feedback on Changes and captures it verbatim", async () => {
    const rows = holdingOutbox();
    const tree = body({ bodyMode: "changes" });
    const note = mountNote(tree);
    note.type("Split the rollout");
    rejectAction(tree).onClick?.();
    await vi.waitFor(() => {
      expect(rows.size).toBe(1);
    });
    const row = must([...rows.values()][0], "captured command");
    expect(row.payload.feedback).toBe("Split the rollout");
    expect(row.payload).not.toHaveProperty("comments");
    expect(row.draft?.values).toMatchObject({ note: "Split the rollout" });
    expect(row.draft?.values).not.toHaveProperty("rejectFeedback");
    note.unmount();
  });

  it("keeps the feedback limit inline and waits for either kind of upload in both hosts", () => {
    const controller = drafts.planApproval("plan");
    controller.setRejectHost("inline");
    drafts.set(controller.owner, "rejectFeedback", "a".repeat(8193));
    expect(rejectPlanButton(body({})).disabled).toBe(true);
    expect(
      body({}).some(
        (node) => node.props.children === "Feedback can contain at most 8,192 characters.",
      ),
    ).toBe(true);

    controller.setRejectHost(null);
    const hold = vi.fn();
    const batch = drafts.trayNotes.beginUpload(controller.owner, vi.fn(), hold);
    const drawer = body(drawerHost);
    expect(rejectAction(drawer).disabled).toBe(true);
    expect(drafts.trayNotes.holdSwitch(controller.owner)).toBe(true);
    expect(hold).toHaveBeenCalledOnce();
    batch.finish();
    expect(rejectAction(body(drawerHost)).disabled).toBe(false);
  });

  it("publishes its upload gate to the host's switch guard", () => {
    const switchGuardRef: { current: (() => boolean) | null } = { current: null };
    body({ switchGuardRef });
    expect(switchGuardRef.current?.()).toBe(false);
  });
});

it("clicks Validate with the goal role witness without a pre-existing validator agent", () => {
  const button = controls()["plan-validate"];
  expect(button).toBeDefined();
  button?.onClick();
  expect(state.mutate).toHaveBeenCalledExactlyOnceWith({
    projectId: "project",
    taskId: "goal",
    kind: "plan",
    commandId: expect.any(String) as string,
    request: {
      kind: "goal_plan",
      target: { kind: "plan", planId: "plan" },
      coordinator: { id: 17, executionGeneration: 4 },
      validatorRoleId: "reviewer",
    },
  });
});
it("spins and disables Validate from the click until the validation slice is refetched", async () => {
  const response = deferred<{ status: string }>();
  state.validationResponse = response.promise;
  const slice = deferred<undefined>();
  state.invalidations.set("validationSlice", slice.promise);
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  const validate = () => must(controls()["plan-validate"], "Validate button");
  const spinning = () =>
    Children.toArray(validate().children).some(
      (child) => isValidElement<{ pending?: boolean }>(child) && child.props.pending === true,
    );
  expect(validate().disabled).toBe(false);
  expect(spinning()).toBe(false);

  validate().onClick();
  await flush();
  expect(validate().disabled).toBe(true);
  expect(spinning()).toBe(true);

  // Success while the validation slice read is out: still spinning.
  response.resolve({ status: "started" });
  await flush();
  expect(state.invalidated).toContain("validationSlice");
  expect(validate().disabled).toBe(true);
  expect(spinning()).toBe(true);
  expect(state.success).toHaveBeenCalledWith("Validation requested");

  slice.resolve(undefined);
  await flush();
  expect(state.invalidated).toContain("fetch:validationSlice");
  expect(validate().disabled).toBe(false);
  expect(spinning()).toBe(false);
});
it.each(["approved", "rejected"] as const)("hides Validate for a %s goal Plan", (status) => {
  expect(controls(status)["plan-validate"]).toBeUndefined();
});
it("hides Validate for readonly Plan or missing goal validator role", () => {
  expect(controls("pending", "readonly")["plan-validate"]).toBeUndefined();
  state.role = null;
  expect(controls()["plan-validate"]).toBeUndefined();
});
it("blocks a click while actions are unconfirmed", () => {
  state.ready = false;
  const button = controls()["plan-validate"];
  expect(button?.disabled).toBe(true);
  button?.onClick();
  expect(state.mutate).not.toHaveBeenCalled();
});

it("enables Approve only when the effective cancellation gate and its witness allow it", () => {
  const approve = () => must(controls()["plan-approve-full-primary"], "Approve button");
  state.gateOpen = false;
  expect(approve().disabled).toBe(true);

  state.postCancellation = {
    roundId: "round",
    open: false,
    availableActions: [{ kind: "approve_plan", ownerKind: "plan", ownerId: "plan" }],
  };
  expect(approve().disabled).toBe(true);
  state.postCancellation = { ...state.postCancellation, open: true };
  expect(approve().disabled).toBe(false);
  state.postCancellation = { ...state.postCancellation, availableActions: [] };
  expect(approve().disabled).toBe(true);
});

const completedReview: ValidationDotInput = {
  id: "validation",
  planId: "plan",
  kind: "plan",
  status: "completed",
  roundStatus: "settled",
  roundCancelledByMember: false,
  openFindingCount: 0,
  highestOpenSeverity: null,
  attempt: 1,
};
it("offers Revalidate for a pending goal Plan using the same role witness", () => {
  const button = controls("pending", "approve", [completedReview])["plan-validate-again"];
  expect(button).toBeDefined();
  button?.onClick();
  expect(state.mutate).toHaveBeenCalledOnce();
});
it.each(["approved", "rejected"] as const)("hides Revalidate for a %s goal Plan", (status) => {
  expect(controls(status, "approve", [completedReview])["plan-validate-again"]).toBeUndefined();
});

it.each(["approved", "rejected"] as const)("hides Retry for a %s goal Plan", (status) => {
  state.unavailable = true;
  expect(controls(status)["plan-validation-retry"]).toBeUndefined();
});
it("requires the goal role for every validation entry point even with a regular validator", () => {
  state.role = null;
  const options = { hasValidator: true };
  expect(controls("pending", "approve", [], options)["plan-validate"]).toBeUndefined();
  expect(
    controls("pending", "approve", [completedReview], options)["plan-validate-again"],
  ).toBeUndefined();
  state.unavailable = true;
  expect(controls("pending", "approve", [], options)["plan-validation-retry"]).toBeUndefined();
});
it.each(["reviewer", null])(
  "keeps the unavailable reason in the decision tray with role %s",
  (role) => {
    state.unavailable = true;
    state.role = role;
    const tree = elements(
      planView({
        projectId: "project",
        taskId: "goal",
        isGoal: true,
        plan: { id: "plan", content: "Goal Plan", approvalStatus: "pending" },
        compareWith: null,
        mode: "approve",
        validations: [],
        hasValidator: false,
        planAttempts: 0,
        validationEffort: "off",
        onOpenValidation: vi.fn(),
      }),
    );
    const tray = must(
      tree.find(({ props }) => props.verb === "send"),
      "plan decision tray",
    );
    const decisionNodes = elements(tray.props.decisions);
    interface HintProps {
      hint?: string;
      testId?: string;
      focusLabel?: string;
      children: (describedBy: string) => ReactNode;
    }
    const unavailableHints = (nodes: ReactNode[]) =>
      nodes.filter(
        (node): node is ReactElement<HintProps> =>
          isValidElement<HintProps>(node) &&
          typeof node.type === "function" &&
          node.type.name === "ControlHint" &&
          node.props.testId === "plan-validation-unavailable-reason",
      );
    expect(unavailableHints(tree)).toHaveLength(1);
    const hint = must(unavailableHints(decisionNodes)[0], "validation unavailable hint").props;
    expect(hint.hint).toBe(VALIDATION_REFUSAL);
    expect(hint.focusLabel).toBe("Validation unavailable");
    const labels = elements(hint.children("validation-unavailable")).filter(
      ({ props }) => props["data-testid"] === "plan-validation-unavailable",
    );
    expect(labels).toHaveLength(1);
    expect(labels[0]?.props.children).toBe("Validation unavailable");
    expect(
      decisionNodes.some(({ props }) => props["data-testid"] === "plan-validation-retry"),
    ).toBe(Boolean(role));
  },
);

it("offers Retry for a pending goal with its role witness", () => {
  state.unavailable = true;
  const button = controls()["plan-validation-retry"];
  expect(button).toBeDefined();
  button?.onClick();
  expect(state.mutate).toHaveBeenCalledOnce();
});
it.each(["approved", "rejected"] as const)(
  "preserves regular-task validation controls for %s plans",
  (status) => {
    state.role = null;
    const options = { isGoal: false, hasValidator: true };
    expect(controls(status, "approve", [], options)["plan-validate"]).toBeDefined();
    expect(
      controls(status, "approve", [completedReview], options)["plan-validate-again"],
    ).toBeDefined();
    state.unavailable = true;
    expect(
      controls(status, "approve", [], { isGoal: false })["plan-validation-retry"],
    ).toBeDefined();
  },
);

describe("plan drawer decision feedback", () => {
  interface ElementProps {
    "data-decision-pending"?: string;
    "data-plan-owner-id"?: string;
    "data-testid"?: string;
    disabled?: boolean;
    onClick?: () => void;
    children?: ReactNode;
    decisions?: ReactNode;
  }

  function elements(node: ReactNode): ReactElement<ElementProps>[] {
    if (!isValidElement<ElementProps>(node)) return [];
    return [
      node,
      ...Children.toArray(node.props.decisions).flatMap(elements),
      ...Children.toArray(planChildren(node)).flatMap(elements),
    ];
  }

  function restoredDecision() {
    return entry({
      commandId: "restored-rejection",
      kind: "rejectPlan",
      ownerRef: "plan",
      taskId: "goal",
      projectId: "project",
      draft: { values: { planRevision: 3 } },
    });
  }

  function drawer(initial: CommandRow[] = []) {
    vi.useFakeTimers();
    const { storage, rows } = commandStorage(initial);
    const sent = deferred<ClientCommandOutcome>();
    const send = vi.fn<CommandTransport["send"]>(() => sent.promise);
    const box = new CommandOutbox({
      userId: "user-1",
      storage,
      lock: async (_name, work) => work(),
      transport: { send, lookup: () => Promise.resolve(null), failure: commandFailure },
      notifyError: state.error,
    });
    state.outbox = box;
    CommandOutboxProvider({ outbox: box, children: null });
    commitEffects();
    const closeDrawer = vi.fn();
    const closeInline = vi.fn();
    const view = (prefix = "plan-approve-drawer") => {
      const tree = planView({
        projectId: "project",
        taskId: "goal",
        isGoal: true,
        plan: { id: "plan", content: "Goal Plan", revision: 3, approvalStatus: "pending" },
        compareWith: null,
        mode: "approve",
        validations: [],
        hasValidator: false,
        planAttempts: 0,
        validationEffort: "off",
        onOpenValidation: vi.fn(),
        onDecide: prefix === "plan-approve-drawer" ? closeDrawer : closeInline,
        approveTestIdPrefix: prefix,
      });
      const nodes = elements(tree);
      const approve = must(
        nodes.find(({ props }) => props["data-testid"] === prefix + "-primary"),
        "approve button",
      ).props;
      const reject = must(
        nodes.find(({ props }) => props["data-testid"] === prefix + "-reject")?.props,
        "reject action",
      );
      return {
        approve,
        approveSpins: renderToStaticMarkup(approve.children).includes('aria-label="Loading"'),
        reject,
        rejectSpins: renderToStaticMarkup(reject.children).includes('aria-label="Loading"'),
        pending: nodes.find(({ props }) => props["data-plan-owner-id"] !== undefined)?.props[
          "data-decision-pending"
        ],
      };
    };
    return { view, closeDrawer, closeInline, send, sent, rows };
  }

  function event(commandId: string) {
    commandOverlay.observeChat({
      taskId: "goal",
      eventIds: [`event-${commandId}`],
      commandIds: [commandId],
    });
  }

  const flush = () => vi.advanceTimersByTimeAsync(0);

  it("holds the drawer spinner for the exact commandId through RPC acceptance and closes on its event", async () => {
    const action = {
      kind: "approve_plan",
      ownerKind: "plan",
      ownerId: "plan",
      expectedRevision: 17,
    } as const;
    state.postCancellation = { roundId: "live-round", open: true, availableActions: [action] };
    const f = drawer();
    expect(f.view().approve.disabled).toBe(false);
    f.view().approve.onClick?.();
    await flush();
    const [row] = must(f.send.mock.calls[0], "sent approve");
    expect(row.payload).toMatchObject({ validationRoundId: "live-round", action });
    expect(f.rows.get(row.commandId)?.draft).toMatchObject({ values: { planRevision: 3 } });
    expect(f.view()).toMatchObject({
      pending: "approvePlan",
      approve: { disabled: true },
      reject: { disabled: true },
      approveSpins: true,
      rejectSpins: false,
    });
    expect(f.view("plan-approve-full").approveSpins).toBe(true);
    expect(f.closeDrawer).not.toHaveBeenCalled();

    // The drawer completes only for its originating command id.
    const other = entry({ ...row, commandId: "other-command" });
    commandOverlay.put(other);
    event(other.commandId);
    await flush();
    expect(planDecisionStatus.getSnapshot().get(other.commandId)?.outcome).toBe("accepted");
    expect(f.view().approveSpins).toBe(true);
    expect(f.closeDrawer).not.toHaveBeenCalled();

    f.sent.resolve(outcome({ commandId: row.commandId, settleBy: "event" }));
    await flush();
    expect(commandOverlay.get(row.commandId)?.state).toBe("accepted");
    expect(f.view().approveSpins).toBe(true);
    expect(f.closeDrawer).not.toHaveBeenCalled();

    // finish publishes removal before onSettled. Neither a false refusal
    // nor an early close is allowed during that publication.
    event(row.commandId);
    expect(commandOverlay.get(row.commandId)).toBeUndefined();
    expect(planDecisionStatus.getSnapshot().get(row.commandId)).toBeUndefined();
    await flush();
    expect(f.view().approveSpins).toBe(false);
    expect(f.view("plan-approve-full").approveSpins).toBe(false);
    f.view();
    expect(f.closeDrawer).toHaveBeenCalledOnce();
    expect(f.closeInline).toHaveBeenCalledOnce();
    expect(state.error).not.toHaveBeenCalled();
    expect(state.success).not.toHaveBeenCalled();
  });

  it("restores a persisted queued rejection with a spinner in the drawer", async () => {
    const restored = restoredDecision();
    const f = drawer([restored]);
    await flush();
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.view()).toMatchObject({
      pending: "rejectPlan",
      approve: { disabled: true },
      reject: { disabled: true },
      approveSpins: false,
      rejectSpins: true,
    });
    expect(f.closeDrawer).not.toHaveBeenCalled();
    expect(f.closeInline).not.toHaveBeenCalled();

    event(restored.commandId);
    await flush();
    f.view();
    expect(f.closeDrawer).toHaveBeenCalledOnce();
    expect(state.success).not.toHaveBeenCalled();
    expect(state.error).not.toHaveBeenCalled();
  });

  it("restores both plan surfaces after refusal with exactly one error and no success toast", async () => {
    const restored = restoredDecision();
    const f = drawer([restored]);
    await flush();
    expect(f.view().rejectSpins).toBe(true);
    expect(f.view("plan-approve-full").rejectSpins).toBe(true);
    f.sent.reject(
      Object.assign(new Error("Plan revision changed"), { data: { commandOutcome: "refused" } }),
    );
    await flush();
    expect(f.rows.has(restored.commandId)).toBe(false);
    for (const prefix of ["plan-approve-drawer", "plan-approve-full"])
      expect(f.view(prefix)).toMatchObject({
        pending: undefined,
        approve: { disabled: false },
        reject: { disabled: false },
        approveSpins: false,
        rejectSpins: false,
      });
    expect(f.closeDrawer).not.toHaveBeenCalled();
    expect(state.error).toHaveBeenCalledExactlyOnceWith("Plan revision changed");
    expect(state.success).not.toHaveBeenCalled();
  });
});
