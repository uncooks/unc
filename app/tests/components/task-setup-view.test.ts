import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { createElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ValidationEffort } from "@/server/db/schema";
import type { AgentConfig } from "@/server/db/json-types";
import type { TaskSetupFieldUpdate } from "@/lib/task-setup-edits";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { taskEntityFixture, taskSnapshotEnvelope } from "../helpers/task-entity";
import { callChild, jsxNodes } from "../helpers/shallow-component";

const harness = await vi.hoisted(async () => {
  const { shallowHooks } = await import("../helpers/shallow-hooks");
  return shallowHooks();
});
const fakes = vi.hoisted(() => ({
  update: vi.fn(),
  setTaskKind: vi.fn(),
  setWorkflowId: vi.fn(),
  setApproval: vi.fn(),
  setValidation: vi.fn(),
  setOverrides: vi.fn(),
  setOwner: vi.fn(),
  confirm: vi.fn(),
  enqueue: vi.fn(),
  errorToast: vi.fn(),
}));

vi.mock("react", async (original) => {
  const { hooks } = harness;
  return {
    ...(await original<typeof import("react")>()),
    ...hooks,
    useContext: () => ({ policy: { canonicalOrigin: "", subdomains: false }, tenantSlug: null }),
    useId: () => "setup-id",
    useLayoutEffect: hooks.useEffect,
  };
});
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => queryClient,
}));
vi.mock("sonner", () => ({ toast: { error: fakes.errorToast } }));
vi.mock("@/components/ui/tooltip", async (original) => ({
  ...(await original<typeof import("@/components/ui/tooltip")>()),
  useCoarsePointer: () => false,
}));
vi.mock("@/contexts/task-entity-cache", () => ({
  useTaskEntityCache: () => entityCache,
}));
vi.mock("@/contexts/route-entities", () => ({
  useRouteEntities: () => ({ ...scope, accountSlug: "account", projectSlug: "project" }),
}));
vi.mock("@/contexts/sidebar-scope", () => ({ usePendingArchives: () => ({}) }));
vi.mock("@/components/app-sidebar-left", () => ({ useTasksPaneArchiveTarget: () => vi.fn() }));
vi.mock("@/components/task-link", () => ({ useTaskNavigate: () => vi.fn(), TaskLink: vi.fn() }));
vi.mock("@/components/prose-input", () => ({
  ProseInput: () => null,
  useProseUploads: () => ({ pending: false, onFiles: vi.fn() }),
}));
vi.mock("@/hooks/use-task-entity-cache", () => ({ useNormalizedTaskSnapshot: () => ({}) }));
vi.mock("@/hooks/use-task-heavy-slices", () => ({
  useTaskHeavySlices: () => ({
    data: {
      task,
      workflowList: workflows,
      taskState: { phase, availableActions: [] },
      validationOutlook: {},
      hasValidator: true,
      agents: [],
      replacementStart,
      goalChildCoordinatorConfig,
    },
    slices: {},
  }),
}));
vi.mock("@/hooks/use-task-detail-readiness", () => ({
  useTaskDetailReadiness: () => ({
    canEditSettings: true,
    canEditTitle: true,
    actionsConfirmed: true,
  }),
}));
vi.mock("@/hooks/use-mark-task-seen", () => ({ useNoteTaskSeen: () => vi.fn() }));
vi.mock("@/hooks/use-file-drop", () => ({ useFileDrop: () => ({ isDragging: false }) }));
vi.mock("@/hooks/use-composer-upload-ownership", () => ({
  useComposerUploadOwnership: () => ({ owned: () => uploads }),
}));
vi.mock("@/hooks/use-task-command", () => ({
  useTaskAgentCommandLabels: () => new Map(),
  useTaskCommand: () => ({ enqueue: fakes.enqueue, pending: false, entries: [] }),
}));
vi.mock("@/components/related-task-chain", () => ({
  RelatedChainLinks: () => null,
  TreeGlyph: () => null,
  useRelatedTaskChain: () => [],
  treeLineIndentPx: () => 0,
}));
vi.mock("@/components/ui/sidebar", () => ({
  useRightSidebar: () => ({ setAvailable: vi.fn(), selectedSubagent: null }),
}));
vi.mock("@/contexts/unc-link", () => ({ useUncLink: () => null }));
vi.mock("@/contexts/diff-drawer", () => ({ useDiffDrawerContext: () => null }));
vi.mock("@/contexts/task-ui-events", () => ({
  useTaskUiEventsContext: () => ({ events: [], filterAgentId: null }),
}));
vi.mock("@/contexts/runtime-usage", () => ({ useRuntimeUsage: () => null }));
vi.mock("@/contexts/viewer", async (original) => ({
  ...(await original<typeof import("@/contexts/viewer")>()),
  useViewer: () => ({ id: "u-viewer" }),
}));
vi.mock("@/hooks/use-task-setting-source", async (original) => {
  const { useTaskSettingSources } =
    await original<typeof import("@/hooks/use-task-setting-source")>();
  const read = <T>(readValue: () => T) => ({
    source: { queryClient, queryKey: ["setup"], read: readValue },
    confirm: fakes.confirm,
  });
  return {
    useTaskSettingSources: () => {
      const settings = useTaskSettingSources(scope.projectId, scope.taskId);
      return phase !== "setup" || queryClient.getQueryState(metaKey)
        ? settings
        : { ...settings, readMeta: () => task, meta: read };
    },
  };
});

vi.mock("@/components/providers", () => {
  const invalidate = () => Promise.resolve();
  const idleMutation = { useMutation: () => ({ isPending: false, mutateAsync: vi.fn() }) };
  const emptyQuery = { useQuery: () => ({}) };
  return {
    trpc: {
      useUtils: () => ({
        task: {
          actions: { getData: () => ({ availableActions: [startAction] }) },
          snapshot: { invalidate, getData: () => queryClient.getQueryData(snapshotKey) },
          taskMetaSlice: { invalidate, getData: () => queryClient.getQueryData(metaKey) },
        },
        workflow: {
          get: {
            ensureData: ({ id }: { id: string }) =>
              Promise.resolve(loadedWorkflows.find((workflow) => workflow.id === id)),
          },
        },
      }),
      task: {
        list: { _def: () => ({ path: ["task", "list"] }) },
        snapshot: { _def: () => ({ path: ["task", "snapshot"] }) },
        taskMetaSlice: { _def: () => ({ path: ["task", "taskMetaSlice"] }) },
        update: { useMutation: () => ({ mutateAsync: fakes.update }) },
        setTaskKind: { useMutation: () => ({ mutateAsync: fakes.setTaskKind }) },
        setWorkflowId: { useMutation: () => ({ mutateAsync: fakes.setWorkflowId }) },
        setRequirePlanApproval: { useMutation: () => ({ mutateAsync: fakes.setApproval }) },
        setWorkerAgentOverrides: { useMutation: () => ({ mutateAsync: fakes.setOverrides }) },
        setRunDevServer: idleMutation,
        setValidationEffort: { useMutation: () => ({ mutateAsync: fakes.setValidation }) },
        setOwner: { useMutation: () => ({ mutateAsync: fakes.setOwner }) },
        updateStatus: idleMutation,
        archiveFailure: idleMutation,
        duplicate: idleMutation,
        gitFetch: idleMutation,
        gitPush: idleMutation,
        gitRebase: idleMutation,
        gitMerge: idleMutation,
        gitPushWithSshKey: idleMutation,
      },
      search: { everything: { _def: () => ({ path: ["search", "everything"] }) } },
      project: {
        get: {
          useQuery: () => ({
            data: {
              accountId: "account",
              repoUrl: "https://example.com/org/repo.git",
              connection: { ready: true },
              defaultBranch: "main",
            },
          }),
        },
        checkBranchExists: emptyQuery,
        listLinks: emptyQuery,
      },
      runtime: { listForProject: { useQuery: () => ({ data: runtimes }) } },
      member: { list: { useQuery: () => ({ data: accountMembers }) } },
      runtimePref: {
        get: { useQuery: () => ({ data: { runtimeId: "runtime" } }) },
        set: idleMutation,
      },
      workflow: {
        get: {
          useQuery: ({ id }: { id: string }) => ({
            data: loadedWorkflows.find((workflow) => workflow.id === id),
          }),
        },
        childConfigs: emptyQuery,
      },
    },
  };
});

import { AppSidebarRight } from "@/components/app-sidebar-right";
import { trpc } from "@/components/providers";
import { TaskSetupView } from "@/components/task-setup-view";
import {
  ChildWorkflowEffortControl,
  ChildWorkflowsSelect,
  type ChildWorkflowOption,
} from "@/components/child-workflows-select";
import { RuntimeSelect, RuntimeValue, runtimeValueStatus } from "@/components/runtime-select";
import { TaskOwnerSelect } from "@/components/task-owner-select";
import { TOOLCHAINS_PREPARING_LABEL } from "@/lib/status-tone";
import {
  CollabWorkflowMarker,
  ConfigRow,
  WorkflowPanelConfig,
  WorkflowSelect,
} from "@/components/workflow-select";
import { TooltipTrigger } from "@/components/ui/tooltip";
import { StatusMarkDot } from "@/components/status-mark-dot";
import { ValidationEffortControl } from "@/components/validation-effort-control";
import { useTaskWorkerOverrides } from "@/hooks/use-task-worker-overrides";
import { SetupTextWriter, setupTextWritesSettled } from "@/lib/task-setup-edits";

const scope = { projectId: "project", taskId: "task" };
const snapshotKey = getQueryKey(trpc.task.snapshot, scope, "query");
const metaKey = getQueryKey(trpc.task.taskMetaSlice, scope, "query");
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, gcTime: Infinity } },
});
let entityCache: TaskEntityCache;
let phase: "setup" | "execute" = "setup";
const startAction = { kind: "start_task", ownerKind: "task", ownerId: null };
const alternative = { type: "codex", model: "gpt-5", effort: "high" } as const;
const basic = { type: "claude", model: "sonnet" } as const;
const workflows = [
  { id: "A", name: "First", isGoalWorkflow: false, coordinatorAgent: basic, workerRoles: [] },
  { id: "B", name: "Next", isGoalWorkflow: false, coordinatorAgent: alternative, workerRoles: [] },
  {
    id: "goal",
    name: "Goal",
    isGoalWorkflow: true,
    coordinatorAgent: alternative,
    workerRoles: [],
  },
];
const runtime = {
  id: "runtime",
  assigneeUserId: null as string | null,
  socketConnected: true,
  availableAdapters: [
    { id: "claude", models: [{ efforts: [], id: "sonnet" }] },
    { id: "codex", models: [{ efforts: [], id: "gpt-5" }] },
  ],
};
const initial = {
  id: scope.taskId,
  title: "",
  brief: "Original brief",
  content: "",
  workflowId: "A",
  kind: "regular" as "regular" | "goal" | "collab",
  deliveryCode: "not_required" as "not_required" | "required",
  workerAgentOverrides: {} as Record<string, AgentConfig>,
  requirePlanApproval: false,
  validationEffort: "light" as ValidationEffort,
  baseBranch: null as string | null,
  runtimeId: null as string | null,
  goalTaskId: null as string | null,
  parentTaskId: null as string | null,
  createdBy: "u-viewer",
  number: 100,
  labelId: null,
  startMode: "plan" as "plan" | "direct",
};
let task = initial;
let replacementStart: { branch: string; headSha: string } | null = null;
let goalChildCoordinatorConfig: AgentConfig | null = null;
let loadedWorkflows = workflows;
let uploads: string[] = [];
let runtimes = [runtime];
const viewerMember = { userId: "u-viewer", name: "Viola", image: null };
const peerMember = { userId: "u-peer", name: "Ada", image: null };
let accountMembers = [viewerMember, peerMember];

beforeEach(() => {
  vi.useFakeTimers();
  entityCache = new TaskEntityCache();
  phase = "setup";
  task = { ...initial, workerAgentOverrides: {} };
  replacementStart = null;
  goalChildCoordinatorConfig = null;
  loadedWorkflows = workflows;
  uploads = [];
  runtimes = [runtime];
  accountMembers = [viewerMember, peerMember];
  fakes.update.mockImplementation(
    (input: TaskSetupFieldUpdate & { deliverable?: "code" | "answer"; baseBranch?: string }) => {
      if (input.deliverable === "code") task = { ...task, deliveryCode: "required" };
      if (input.deliverable === "answer")
        task = { ...task, deliveryCode: "not_required", baseBranch: null };
      if (input.baseBranch !== undefined) task = { ...task, baseBranch: input.baseBranch || null };
      if (input.brief !== undefined) task = { ...task, brief: input.brief };
      return Promise.resolve();
    },
  );
  fakes.setWorkflowId.mockImplementation(({ workflowId }: { workflowId: string }) => {
    task = { ...task, workflowId };
    return Promise.resolve();
  });
  fakes.setTaskKind.mockImplementation((input: KindWrite) => {
    applyKindWrite(input);
    return Promise.resolve();
  });
  fakes.confirm.mockResolvedValue(undefined);
});
afterEach(() => {
  harness.dispose();
  queryClient.clear();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.useRealTimers();
});

interface ElementProps {
  children?: ReactNode;
  render?: ReactElement<ElementProps>;
  "data-testid"?: string;
  "data-async"?: string;
  "aria-label"?: string;
  ariaLabel?: string;
  id?: string;
  htmlFor?: string;
  disabled?: boolean;
  checked?: boolean;
  className?: string;
  onClick?: () => void;
  onValidationEffortChange?: (effort: ValidationEffort) => void;
  label?: string;
  description?: string;
  resultOnly?: boolean;
  startsDirect?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  onValueChange?: (value: string[]) => void;
  onBlur?: (markdown: string) => void;
  workflowList?: { id: string; isGoalWorkflow?: boolean; isCollabWorkflow?: boolean }[];
  onSelectWorkflow?: (id: string) => void;
  configurationReady?: boolean;
  selectedWorkflowId?: string;
  asyncState?: string;
  value?: string[] | string;
  onChange?: (value: string) => void;
  composerRef?: {
    current: { getMarkdown: () => string; roundTrip: (value: string) => string } | null;
  };
}

function mountedSetup() {
  const frame = harness.mount();
  const view = () => frame(() => callChild(TaskSetupView(scope)));
  let root = view();
  const find = (match: (node: ReactElement<ElementProps>) => boolean) => {
    const node = jsxNodes<ElementProps>(root).find(match);
    if (!node) throw new Error("Expected setup element");
    return node;
  };
  const pick = (testId: string) => find(({ props }) => props["data-testid"] === testId).props;
  const workflow = () => find(({ type }) => type === WorkflowSelect).props;
  const brief = () => find(({ props }) => props.ariaLabel === "Brief").props;
  const branchField = () =>
    find(({ type }) => typeof type === "function" && type.name === "BaseBranchField");
  const rerender = () => {
    // TaskSetupView seeds the workflow preferences in a render-phase update.
    root = view();
    root = view();
  };
  const advance = async () => {
    await vi.advanceTimersByTimeAsync(0);
    rerender();
    await vi.advanceTimersByTimeAsync(0);
    rerender();
  };
  rerender();
  return {
    advance,
    find,
    pick,
    workflow,
    brief,
    branch: () => branchField().props,
    branchField,
    type: () => pick("task-setup-deliverable-toggle"),
    approval: () => find(({ props }) => props.id === "setup-plan-approval").props,
    go() {
      const go = pick("task-setup-primary");
      expect(go.disabled).toBe(false);
      go.onClick?.();
    },
    liveBrief(initialMarkdown: string) {
      let markdown = initialMarkdown;
      const composer = brief().composerRef;
      if (!composer) throw new Error("Missing brief composer ref");
      composer.current = { getMarkdown: () => markdown, roundTrip: (value) => value };
      return (next: string) => {
        markdown = next;
      };
    },
  };
}

interface KindWrite {
  workflowId: string;
  kind: typeof initial.kind;
  deliverable: "code" | "answer";
}

function applyKindWrite({ workflowId, kind, deliverable }: KindWrite) {
  // `taskPolicyForKindChange`: a collab keeps its own start mode and approval,
  // a new collab starts directly without approval, every other kind plans.
  const staysCollab = kind === "collab" && task.kind === "collab";
  const startMode = staysCollab ? task.startMode : kind === "collab" ? "direct" : "plan";
  const requirePlanApproval = staysCollab
    ? task.requirePlanApproval
    : kind === "collab"
      ? false
      : task.kind === "collab" || task.requirePlanApproval;
  const policy = { workflowId, kind, startMode, requirePlanApproval };
  task =
    deliverable === "code"
      ? { ...task, ...policy, deliveryCode: "required" }
      : { ...task, ...policy, deliveryCode: "not_required", baseBranch: null };
}

/** One `task.setTaskKind` write: a Type or Workflow choice. */
function kindWrite(
  deliverable: KindWrite["deliverable"],
  workflowId = "A",
  kind: KindWrite["kind"] = "regular",
) {
  return [{ ...scope, kind, workflowId, deliverable }];
}

function holdType() {
  const write = Promise.withResolvers<undefined>();
  // The Type RPC can acknowledge before the task snapshot catches up.
  fakes.setTaskKind.mockImplementationOnce(() => write.promise);
  return write;
}

async function observeTaskMeta(queryFn = () => Promise.resolve({ task })) {
  const observer = new QueryObserver(queryClient, { queryKey: metaKey, queryFn });
  onTestFinished(observer.subscribe(() => undefined));
  await vi.advanceTimersByTimeAsync(0);
  return observer;
}

function expectStart(config: AgentConfig) {
  expect(fakes.enqueue).toHaveBeenCalledExactlyOnceWith(
    "startTask",
    {
      ...scope,
      runtimeId: "runtime",
      adapterType: config.type,
      model: config.model,
      ...(config.effort ? { effort: config.effort } : {}),
      action: startAction,
    },
    "Starting…",
  );
}

describe("TaskSetupView write barrier", () => {
  it.each([true, false])(
    "waits for Type before dispatching Goal and Go (Type accepted: %s)",
    async (accepted) => {
      const type = holdType();
      const ui = mountedSetup();
      ui.type().onValueChange?.(["code"]);
      await ui.advance();
      expect(fakes.setTaskKind.mock.calls).toEqual([kindWrite("code")]);
      expect(ui.type().value).toEqual(["code"]);
      ui.workflow().onSelectWorkflow?.("goal");
      await ui.advance();
      ui.go();
      await ui.advance();
      expect(fakes.setTaskKind).toHaveBeenCalledTimes(1);
      expect(fakes.enqueue).not.toHaveBeenCalled();

      if (accepted) type.resolve(undefined);
      else type.reject(new Error("Type refused"));
      await ui.advance();

      // The Goal choice carries its whole identity (Code), so it lands either way.
      expect(fakes.setTaskKind.mock.calls).toEqual([
        kindWrite("code"),
        kindWrite("code", "goal", "goal"),
      ]);
      expect(ui.type().value).toEqual(["code"]);
      if (accepted) expectStart(alternative);
      else {
        // A write refused while Go waited stops that Go.
        expect(fakes.enqueue).not.toHaveBeenCalled();
        expect(fakes.errorToast).toHaveBeenCalledWith("Type refused");
      }
    },
  );

  it("starts after a failed branch draft is restored to its saved override", async () => {
    task = { ...task, deliveryCode: "required", baseBranch: "release" };
    const refused = Promise.withResolvers<undefined>();
    fakes.update.mockImplementationOnce(() => refused.promise);
    const ui = mountedSetup();

    ui.branch().onChange?.("unwritable");
    await ui.advance();
    await vi.advanceTimersByTimeAsync(400);
    await ui.advance();
    expect(fakes.update).toHaveBeenCalledExactlyOnceWith({ ...scope, baseBranch: "unwritable" });
    ui.go();
    await ui.advance();
    refused.reject(new Error("Branch refused"));
    await ui.advance();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    expect(ui.branch().asyncState).toBe("error");
    expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith("Branch refused");

    ui.branch().onChange?.("release");
    await ui.advance();
    await vi.advanceTimersByTimeAsync(400);
    await ui.advance();
    ui.go();
    await ui.advance();
    expectStart(basic);
    expect(fakes.update).toHaveBeenCalledTimes(1);
    expect(task.baseBranch).toBe("release");
  });

  it.each([
    { choice: "feature", writes: 1 },
    { choice: "release", writes: 2 },
  ])(
    "shows a remote branch after read-back and starts from $choice",
    async ({ choice, writes }) => {
      task = { ...task, deliveryCode: "required" };
      const readMeta = vi.fn(() => Promise.resolve({ task }));
      const observer = await observeTaskMeta(readMeta);
      const ui = mountedSetup();
      ui.branch().onChange?.("release");
      await ui.advance();
      await vi.advanceTimersByTimeAsync(400);
      await ui.advance();
      expect(task.baseBranch).toBe("release");
      expect(ui.branch().value).toBe("release");
      expect(readMeta).toHaveBeenCalledTimes(2);

      task = { ...task, baseBranch: "feature" };
      await observer.refetch();
      await ui.advance();
      expect(ui.branch().value).toBe("feature");

      // Re-entering the former value requires a fresh write.
      if (choice === "release") {
        ui.branch().onChange?.(choice);
        await ui.advance();
        await vi.advanceTimersByTimeAsync(400);
        await ui.advance();
      }
      const startReadsBranch = vi.fn();
      fakes.enqueue.mockImplementationOnce(() => {
        startReadsBranch(task.baseBranch);
      });
      ui.go();
      await ui.advance();
      expectStart(basic);
      expect(startReadsBranch).toHaveBeenCalledExactlyOnceWith(choice);
      expect(fakes.update).toHaveBeenCalledTimes(writes);
      expect(fakes.update).toHaveBeenLastCalledWith({ ...scope, baseBranch: "release" });
    },
  );

  it("follows a remote branch after Escape cancels an unsaved change", async () => {
    task = { ...task, deliveryCode: "required", baseBranch: "release" };
    const observer = await observeTaskMeta();
    const ui = mountedSetup();
    const field = harness.mount();
    const renderField = () => field(() => callChild(ui.branchField()));
    const picker = jsxNodes<ElementProps>(renderField()).find(
      ({ props }) => props["data-testid"] === "task-setup-base-branch",
    );
    picker?.props.onClick?.();
    const input = () => {
      const node = jsxNodes<ComponentProps<"input">>(renderField()).find(
        ({ type }) => type === "input",
      );
      if (!node) throw new Error("Expected the base branch input");
      return node.props;
    };
    input().onChange?.({ target: { value: "unsubmitted" } } as never);
    await ui.advance();
    expect(input().value).toBe("unsubmitted");
    input().onKeyDown?.({
      key: "Escape",
      preventDefault: vi.fn(),
      currentTarget: { blur: vi.fn() },
    } as never);
    await ui.advance();
    expect(ui.branch().value).toBe("release");

    task = { ...task, baseBranch: "feature" };
    await observer.refetch();
    await ui.advance();
    await vi.advanceTimersByTimeAsync(400);
    await ui.advance();
    expect(ui.branch().value).toBe("feature");
    expect(fakes.update).not.toHaveBeenCalled();
    ui.go();
    await ui.advance();
    expectStart(basic);
    expect(task.baseBranch).toBe("feature");
    expect(fakes.update).not.toHaveBeenCalled();
  });

  it("keeps branch edits typed after a save while its metadata confirmation is held", async () => {
    task = { ...task, deliveryCode: "required" };
    const readBack = Promise.withResolvers<{ task: typeof initial }>();
    const readMeta = vi
      .fn(() => Promise.resolve({ task }))
      .mockImplementationOnce(() => Promise.resolve({ task }))
      .mockImplementationOnce(() => readBack.promise);
    await observeTaskMeta(readMeta);
    const ui = mountedSetup();
    ui.branch().onChange?.("release");
    await ui.advance();
    await vi.advanceTimersByTimeAsync(400);
    await ui.advance();
    expect(readMeta).toHaveBeenCalledTimes(2);
    queryClient.setQueryData(metaKey, { task: { ...task, baseBranch: "unconfirmed" } });
    await ui.advance();
    expect(ui.branch().value).toBe("release");

    ui.branch().onChange?.("next-release");
    await ui.advance();
    readBack.resolve({ task });
    await ui.advance();
    expect(ui.branch().value).toBe("next-release");
    expect(fakes.update).toHaveBeenCalledExactlyOnceWith({ ...scope, baseBranch: "release" });

    await vi.advanceTimersByTimeAsync(400);
    await ui.advance();
    ui.go();
    await ui.advance();
    expectStart(basic);
    expect(task.baseBranch).toBe("next-release");
    expect(fakes.update).toHaveBeenLastCalledWith({ ...scope, baseBranch: "next-release" });
  });

  it("updates Type from an entity frame while the HTTP snapshot stays stale", async () => {
    const envelope = taskSnapshotEnvelope(
      taskEntityFixture(scope.taskId, {
        projectId: scope.projectId,
        deliveryCode: "not_required",
        version: 10,
      }),
    );
    queryClient.setQueryData(snapshotKey, envelope);
    entityCache.hydrateQuery(snapshotKey, envelope, false);
    const ui = mountedSetup();
    expect(ui.type().value).toEqual(["answer"]);

    expect(
      entityCache.applyFrame({
        type: "TaskEntityChanged",
        ...scope,
        fromVersion: 10,
        toVersion: 11,
        entity: { deliveryCode: "required" },
        lazySlices: [],
        actions: [],
      }),
    ).toBe("applied");
    const resident = entityCache.get(scope.taskId);
    if (!resident) throw new Error("Missing task entity");
    task = { ...task, deliveryCode: resident.deliveryCode };
    await ui.advance();

    expect(queryClient.getQueryData(snapshotKey)).toBe(envelope);
    expect(ui.type().value).toEqual(["code"]);
    expect(ui.branch().value).toBe("");
    expect(fakes.update).not.toHaveBeenCalled();
  });

  it("does not carry a saved branch override across Code → Answer → Code", async () => {
    task = { ...task, deliveryCode: "required" };
    const ui = mountedSetup();
    ui.branch().onChange?.("release");
    await ui.advance();
    await vi.advanceTimersByTimeAsync(400);
    await ui.advance();
    expect(task.baseBranch).toBe("release");
    expect(ui.branch().value).toBe("release");

    const server = { baseBranch: task.baseBranch };
    const answer = Promise.withResolvers<undefined>();
    fakes.setTaskKind.mockImplementationOnce(async () => {
      await answer.promise;
      // The Answer RPC clears the stored branch; keep the metadata slice
      // on its previous value until after Code is selected again.
      server.baseBranch = null;
      task = { ...task, deliveryCode: "not_required" };
    });
    ui.type().onValueChange?.(["answer"]);
    await ui.advance();
    answer.resolve(undefined);
    await ui.advance();
    ui.type().onValueChange?.(["code"]);
    await ui.advance();
    expect(task.baseBranch).toBe("release");
    expect(ui.branch().value).toBe("");

    ui.go();
    await ui.advance();
    expectStart(basic);
    expect(server.baseBranch).toBeNull();
    expect(fakes.update.mock.calls).toEqual([[{ ...scope, baseBranch: "release" }]]);
    expect(fakes.setTaskKind.mock.calls).toEqual([kindWrite("answer"), kindWrite("code")]);
  });

  it.each(["release", "new-release"])(
    "persists a newer Code branch (%s) when the preceding Answer is still saving",
    async (branch) => {
      task = { ...task, deliveryCode: "required", baseBranch: "release" };
      await observeTaskMeta();
      const answer = Promise.withResolvers<undefined>();
      const code = Promise.withResolvers<undefined>();
      const base = Promise.withResolvers<undefined>();
      fakes.setTaskKind
        .mockImplementationOnce(async () => {
          await answer.promise;
          task = { ...task, deliveryCode: "not_required", baseBranch: null };
        })
        .mockImplementationOnce(async () => {
          await code.promise;
          task = { ...task, deliveryCode: "required" };
        });
      fakes.update.mockImplementationOnce(async () => {
        await base.promise;
        task = { ...task, baseBranch: branch };
      });
      const startReadsBranch = vi.fn();
      fakes.enqueue.mockImplementationOnce(() => {
        startReadsBranch(task.baseBranch);
      });
      const ui = mountedSetup();

      ui.type().onValueChange?.(["answer"]);
      await ui.advance();
      ui.type().onValueChange?.(["code"]);
      await ui.advance();
      ui.branch().onChange?.(branch);
      await ui.advance();
      await vi.advanceTimersByTimeAsync(400);
      await ui.advance();
      expect(fakes.setTaskKind.mock.calls).toEqual([kindWrite("answer")]);
      expect(fakes.update).not.toHaveBeenCalled();

      ui.go();
      answer.resolve(undefined);
      await ui.advance();
      expect(task.deliveryCode).toBe("not_required");
      expect(ui.branch().value).toBe(branch);
      expect(fakes.enqueue).not.toHaveBeenCalled();

      code.resolve(undefined);
      await ui.advance();
      expect(fakes.setTaskKind.mock.calls).toEqual([kindWrite("answer"), kindWrite("code")]);
      expect(fakes.update.mock.calls).toEqual([[{ ...scope, baseBranch: branch }]]);
      expect(fakes.enqueue).not.toHaveBeenCalled();

      base.resolve(undefined);
      await ui.advance();
      expectStart(basic);
      expect(startReadsBranch).toHaveBeenCalledExactlyOnceWith(branch);
      expect(ui.branch().value).toBe(branch);
    },
  );

  it("keeps the saved branch without rewriting it when Answer is refused", async () => {
    task = { ...task, deliveryCode: "required", baseBranch: "release" };
    const answer = holdType();
    const ui = mountedSetup();

    ui.type().onValueChange?.(["answer"]);
    await ui.advance();
    ui.type().onValueChange?.(["code"]);
    await ui.advance();
    ui.branch().onChange?.("release");
    await ui.advance();
    await vi.advanceTimersByTimeAsync(400);
    await ui.advance();

    answer.reject(new Error("Answer refused"));
    await ui.advance();
    ui.go();
    await ui.advance();

    expectStart(basic);
    expect(task.baseBranch).toBe("release");
    expect(fakes.setTaskKind.mock.calls).toEqual([kindWrite("answer"), kindWrite("code")]);
    expect(fakes.update).not.toHaveBeenCalled();
  });

  it("does not start with A as a fallback when the switch to B is refused", async () => {
    const held = Promise.withResolvers<undefined>();
    fakes.setTaskKind.mockImplementationOnce(() => held.promise);
    const ui = mountedSetup();
    ui.workflow().onSelectWorkflow?.("B");
    await ui.advance();
    expect(ui.workflow().selectedWorkflowId).toBe("B");
    expect(ui.workflow().configurationReady).toBe(true);
    ui.go();
    await ui.advance();
    expect(fakes.setTaskKind.mock.calls).toEqual([kindWrite("answer", "B")]);
    expect(fakes.enqueue).not.toHaveBeenCalled();

    held.reject(new Error("Workflow refused"));
    await ui.advance();
    expect(ui.workflow().selectedWorkflowId).toBe("A");
    expect(ui.workflow().asyncState).toBe("error");
    expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith("Workflow refused");
    expect(fakes.enqueue).not.toHaveBeenCalled();
  });

  async function holdWorkflowB() {
    const read = Promise.withResolvers<undefined>();
    loadedWorkflows = workflows.filter(({ id }) => id !== "B");
    const publish = read.promise.then(() => {
      loadedWorkflows = workflows;
    });
    const ui = mountedSetup();
    ui.workflow().onSelectWorkflow?.("B");
    await ui.advance();
    expect(task.workflowId).toBe("B");
    expect(ui.workflow().configurationReady).toBe(false);
    return {
      ui,
      finishRead: async () => {
        read.resolve(undefined);
        await publish;
        await ui.advance();
        expect(ui.workflow().configurationReady).toBe(true);
      },
    };
  }

  it("uses B preferences and saves fresh editor text before Go, without editor blur", async () => {
    const { ui, finishRead } = await holdWorkflowB();
    const briefWrite = Promise.withResolvers<undefined>();
    fakes.update.mockImplementationOnce(() => briefWrite.promise);
    const typeInBrief = ui.liveBrief(task.brief);
    ui.go();
    await ui.advance();
    typeInBrief("Latest draft typed during the read");
    expect(fakes.enqueue).not.toHaveBeenCalled();
    expect(fakes.update).not.toHaveBeenCalled();
    await finishRead();
    expect(fakes.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...scope, brief: "Latest draft typed during the read" }),
    );
    expect(fakes.enqueue).not.toHaveBeenCalled();
    briefWrite.resolve(undefined);
    await ui.advance();
    expectStart(alternative);
  });

  it.each([true, false])(
    "extends Go's wait to a plan approval edit made while B loads (approval accepted: %s)",
    async (accepted) => {
      const { ui, finishRead } = await holdWorkflowB();
      const approval = Promise.withResolvers<undefined>();
      fakes.setApproval.mockImplementationOnce(async () => {
        await approval.promise;
        task = { ...task, requirePlanApproval: true };
      });
      ui.go();
      await ui.advance();
      ui.approval().onCheckedChange?.(true);
      await finishRead();
      expect(fakes.setApproval).toHaveBeenCalledExactlyOnceWith({
        ...scope,
        requirePlanApproval: true,
      });
      expect(fakes.enqueue).not.toHaveBeenCalled();

      if (accepted) approval.resolve(undefined);
      else approval.reject(new Error("Approval refused"));
      await ui.advance();
      if (accepted) {
        expectStart(alternative);
        expect(ui.approval().checked).toBe(true);
      } else {
        expect(fakes.enqueue).not.toHaveBeenCalled();
        expect(ui.approval().checked).toBe(false);
        expect(ui.approval()["data-async"]).toBe("error");
        expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith("Approval refused");
      }
    },
  );

  it.each(["blur", "Go"] as const)(
    "settles a refused brief save from %s as failure, preserves ownership, and blocks Go",
    async (trigger) => {
      uploads = ["upload-without-pill"];
      const held = Promise.withResolvers<undefined>();
      fakes.update.mockImplementationOnce(() => held.promise);
      const submissions = vi.spyOn(SetupTextWriter.prototype, "submitSetupFieldWrite");
      const ui = mountedSetup();
      const typeInBrief = ui.liveBrief(task.brief);
      typeInBrief("Refused draft");
      if (trigger === "blur") ui.brief().onBlur?.("Refused draft");
      ui.go();
      await ui.advance();

      expect(fakes.update).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...scope, brief: "Refused draft", uploadIds: uploads }),
      );
      expect(ui.pick("task-setup-brief-drop")["data-async"]).toBe("saving");
      expect(ui.pick("task-setup-deliverable-code").disabled).toBe(false);
      expect(ui.pick("task-setup-deliverable-answer").disabled).toBe(false);
      expect(fakes.enqueue).not.toHaveBeenCalled();

      held.reject(new Error("Brief refused"));
      await ui.advance();
      await expect(submissions.mock.results[0]?.value).resolves.toMatchObject({ ok: false });
      expect(ui.pick("task-setup-brief-drop")["data-async"]).toBe("error");
      expect(ui.pick("task-setup-primary").disabled).toBe(false);
      expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith("Brief refused");
      expect(fakes.enqueue).not.toHaveBeenCalled();

      // The retry must still tell the server about an owned upload with no pill.
      typeInBrief(task.brief);
      ui.brief().onBlur?.(task.brief);
      await ui.advance();
      expect(fakes.update).toHaveBeenCalledTimes(2);
      expect(fakes.update).toHaveBeenLastCalledWith(
        expect.objectContaining({ ...scope, brief: task.brief, uploadIds: uploads }),
      );
    },
  );

  it("clears a refused brief once it is undone to the saved text, so a move can read it", async () => {
    // The editor shows a stored `a\.b` as `a.b`; undo lands on that form.
    task = { ...task, brief: "Match a\\.b" };
    const ui = mountedSetup();
    const typeInBrief = ui.liveBrief(task.brief);
    const composer = ui.brief().composerRef;
    if (!composer?.current) throw new Error("Missing brief composer ref");
    const live = composer.current;
    composer.current = { ...live, roundTrip: (value) => value.replace("\\.", ".") };
    fakes.update.mockImplementationOnce(() => Promise.reject(new Error("Brief refused")));
    typeInBrief("Refused draft");
    ui.brief().onBlur?.("Refused draft");
    await ui.advance();
    await expect(setupTextWritesSettled(scope.taskId)).resolves.toBe(false);

    typeInBrief("Match a.b");
    ui.brief().onBlur?.("Match a.b");
    await ui.advance();
    expect(fakes.update).toHaveBeenCalledTimes(1);
    await expect(setupTextWritesSettled(scope.taskId)).resolves.toBe(true);
  });
});

describe("worker override compare-and-swap", () => {
  const starting = { ...basic, effort: "low" };
  const attempted = { ...starting, effort: "high" };
  const concurrent = { ...starting, model: "opus" };
  const anotherRole = { ...alternative, effort: "low" };

  it.each([true, false])(
    "reapplies one role-field edit over fresh data (retry accepted: %s)",
    async (accepted) => {
      const conflict = () => Object.assign(new Error("Conflict"), { data: { code: "CONFLICT" } });
      const first = Promise.withResolvers<undefined>();
      const retry = Promise.withResolvers<undefined>();
      const freshRead = Promise.withResolvers<undefined>();
      const secondRead = Promise.withResolvers<undefined>();
      fakes.setOverrides
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => retry.promise);
      fakes.confirm
        .mockImplementationOnce(() => freshRead.promise)
        .mockImplementationOnce(() => secondRead.promise);
      task = { ...task, workerAgentOverrides: { reviewer: starting } };
      const frame = harness.mount();
      const render = () =>
        frame(() => useTaskWorkerOverrides({ ...scope, value: task.workerAgentOverrides }));
      const control = render();
      control.set(control.value, { reviewer: attempted }, undefined, {
        key: "reviewer",
        before: starting,
        after: attempted,
        defaults: basic,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(fakes.setOverrides).toHaveBeenCalledExactlyOnceWith({
        ...scope,
        expected: { reviewer: starting },
        overrides: { reviewer: attempted },
      });
      expect(render().value).toEqual({ reviewer: attempted });
      first.reject(conflict());
      await vi.advanceTimersByTimeAsync(0);
      expect(fakes.confirm).toHaveBeenCalledOnce();
      expect(fakes.setOverrides).toHaveBeenCalledOnce();

      const fresh = { reviewer: concurrent, implementer: anotherRole };
      const merged = { ...fresh, reviewer: { ...concurrent, effort: "high" } };
      task = { ...task, workerAgentOverrides: fresh };
      freshRead.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(fakes.setOverrides).toHaveBeenNthCalledWith(2, {
        ...scope,
        expected: fresh,
        overrides: merged,
      });
      expect(render().value).toEqual(merged);
      if (accepted) {
        retry.resolve(undefined);
        await vi.advanceTimersByTimeAsync(0);
        expect(render().value).toEqual(merged);
        expect(fakes.errorToast).not.toHaveBeenCalled();
        task = { ...task, workerAgentOverrides: merged };
      } else {
        retry.reject(conflict());
        await vi.advanceTimersByTimeAsync(0);
        expect(fakes.confirm).toHaveBeenCalledTimes(2);
        task = { ...task, workerAgentOverrides: { implementer: alternative } };
      }
      secondRead.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(fakes.setOverrides).toHaveBeenCalledTimes(2);
      expect(render().value).toEqual(task.workerAgentOverrides);
      if (!accepted) {
        expect(render().stateForRole("reviewer")).toBe("error");
        expect(render().stateForRole("implementer")).toBe("idle");
        expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(
          "Overrides changed elsewhere — reapply your edit",
        );
      }
    },
  );

  const conflictError = () => Object.assign(new Error("Conflict"), { data: { code: "CONFLICT" } });
  const childPolicy = { kind: "collab" as const, projectId: "p1", workflowIds: ["wfA", "wfB"] };

  it("claims what a Subtasks group showed and keeps the claim on the rebased retry", async () => {
    const first = Promise.withResolvers<undefined>();
    const freshRead = Promise.withResolvers<undefined>();
    fakes.setOverrides
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => Promise.resolve(undefined));
    fakes.confirm.mockImplementationOnce(() => freshRead.promise);
    task = { ...task, workerAgentOverrides: {} };
    const frame = harness.mount();
    const render = () =>
      frame(() => useTaskWorkerOverrides({ ...scope, value: task.workerAgentOverrides }));
    // This view lists wfA/wfB and unchecks wfA from an unrestricted group.
    render().set({}, { "wfB:c": basic }, undefined, undefined, childPolicy);
    await vi.advanceTimersByTimeAsync(0);
    const claims = [{ projectId: "p1", wasUnrestricted: true, staysRestricted: true }];
    expect(fakes.setOverrides).toHaveBeenCalledExactlyOnceWith({
      ...scope,
      expected: {},
      overrides: { "wfB:c": basic },
      childPolicyKind: "collab",
      childGroups: claims,
    });
    // Another view saved a key for a workflow this view does not list; only
    // the server knows its project, so the retry carries the same claim.
    first.reject(conflictError());
    task = { ...task, workerAgentOverrides: { "wfC:c": basic } };
    freshRead.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes.setOverrides).toHaveBeenNthCalledWith(2, {
      ...scope,
      expected: { "wfC:c": basic },
      overrides: { "wfC:c": basic, "wfB:c": basic },
      childPolicyKind: "collab",
      childGroups: claims,
    });
  });

  it("refuses to re-allow a workflow another view unchecked through a stale pin edit", async () => {
    const first = Promise.withResolvers<undefined>();
    const freshRead = Promise.withResolvers<undefined>();
    fakes.setOverrides.mockImplementationOnce(() => first.promise);
    fakes.confirm.mockImplementationOnce(() => freshRead.promise);
    task = { ...task, workerAgentOverrides: { "wfA:c": basic, "wfB:c": basic } };
    const frame = harness.mount();
    const render = () =>
      frame(() => useTaskWorkerOverrides({ ...scope, value: task.workerAgentOverrides }));
    const control = render();
    // This view changes wfA's coordinator model; another view unchecked wfA.
    control.set(
      control.value,
      { "wfA:c": alternative, "wfB:c": basic },
      undefined,
      { key: "wfA:c", before: basic, after: alternative, defaults: basic },
      childPolicy,
    );
    await vi.advanceTimersByTimeAsync(0);
    first.reject(conflictError());
    task = { ...task, workerAgentOverrides: { "wfB:c": basic } };
    freshRead.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes.setOverrides).toHaveBeenCalledOnce();
    expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(
      "Subtask workflows changed elsewhere — reapply your edit",
    );
    expect(render().value).toEqual({ "wfB:c": basic });
  });

  it("writes a restrict-then-restore pair coalesced behind another write as unrestricted", async () => {
    const held = Promise.withResolvers<undefined>();
    fakes.setOverrides.mockImplementationOnce(() => held.promise);
    task = { ...task, workerAgentOverrides: { reviewer: starting } };
    const frame = harness.mount();
    const render = () =>
      frame(() => useTaskWorkerOverrides({ ...scope, value: task.workerAgentOverrides }));
    render().set({ reviewer: starting }, { reviewer: attempted }, undefined, {
      key: "reviewer",
      before: starting,
      after: attempted,
      defaults: basic,
    });
    await vi.advanceTimersByTimeAsync(0);
    // Uncheck wfB (materializing wfA), then recheck it: back to unrestricted.
    render().set({}, { "wfA:c": basic }, undefined, undefined, childPolicy);
    render().set({ "wfA:c": basic }, {}, undefined, undefined, childPolicy);
    held.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes.setOverrides).toHaveBeenNthCalledWith(2, {
      ...scope,
      expected: { reviewer: attempted },
      overrides: { reviewer: attempted },
      childPolicyKind: "collab",
      // The first edit saw the group unrestricted; the net edit leaves it so.
      childGroups: [{ projectId: "p1", wasUnrestricted: true }],
    });
    expect(fakes.errorToast).not.toHaveBeenCalled();
  });

  it("rebases a restore-to-unrestricted edit over another group's keys", async () => {
    const first = Promise.withResolvers<undefined>();
    const freshRead = Promise.withResolvers<undefined>();
    fakes.setOverrides
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => Promise.resolve(undefined));
    fakes.confirm.mockImplementationOnce(() => freshRead.promise);
    task = { ...task, workerAgentOverrides: { "wfA:c": basic } };
    const frame = harness.mount();
    const render = () =>
      frame(() => useTaskWorkerOverrides({ ...scope, value: task.workerAgentOverrides }));
    const control = render();
    control.set(control.value, {}, undefined, undefined, childPolicy);
    await vi.advanceTimersByTimeAsync(0);
    first.reject(conflictError());
    task = { ...task, workerAgentOverrides: { "wfA:c": basic, "wfX:c": basic } };
    freshRead.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes.setOverrides).toHaveBeenNthCalledWith(2, {
      ...scope,
      expected: { "wfA:c": basic, "wfX:c": basic },
      overrides: { "wfX:c": basic },
      childPolicyKind: "collab",
    });
    expect(fakes.errorToast).not.toHaveBeenCalled();
  });
});

describe("Execution pickers", () => {
  it("starts on the task's runtime pin over the viewer's preference, with the picker locked", async () => {
    runtimes = [runtime, { ...runtime, id: "pinned" }];
    task = { ...task, runtimeId: "pinned" };
    const ui = mountedSetup();
    const picker = ui.find(({ type }) => type === RuntimeSelect).props as ElementProps & {
      prefs: { runtimeId: string | null };
    };
    expect(picker.disabled).toBe(true);
    expect(picker.prefs.runtimeId).toBe("pinned");
    ui.go();
    await ui.advance();
    expect(fakes.enqueue).toHaveBeenCalledExactlyOnceWith(
      "startTask",
      expect.objectContaining({ runtimeId: "pinned" }),
      "Starting…",
    );
  });

  it("starts a collab child on the coordinator config its parent pinned", async () => {
    const pinned = { ...alternative, effort: "high" };
    task = { ...task, parentTaskId: "collab-task" };
    goalChildCoordinatorConfig = pinned;
    const ui = mountedSetup();
    await ui.advance();
    ui.go();
    await ui.advance();
    expectStart(pinned);
  });

  it("offers only runtimes the owner can run on once a teammate owns the task", async () => {
    // The viewer's saved preference is their own runtime; the teammate cannot run there.
    runtimes = [
      { ...runtime, assigneeUserId: "u-viewer" },
      { ...runtime, id: "theirs", assigneeUserId: "u-peer" },
      { ...runtime, id: "shared" },
    ];
    task = { ...task, createdBy: "u-peer" };
    const ui = mountedSetup();
    const picker = ui.find(({ type }) => type === RuntimeSelect).props as ElementProps & {
      connectedRuntimes: { id: string }[];
      prefs: { runtimeId: string | null };
    };
    expect(picker.connectedRuntimes.map(({ id }) => id)).toEqual(["theirs", "shared"]);
    expect(picker.prefs.runtimeId).toBe("theirs");
    ui.go();
    await ui.advance();
    expect(fakes.enqueue).toHaveBeenCalledExactlyOnceWith(
      "startTask",
      expect.objectContaining({ runtimeId: "theirs" }),
      "Starting…",
    );
  });

  it("explains a runtime pin the viewer cannot use and refuses Go", () => {
    task = { ...task, runtimeId: "elsewhere" };
    const ui = mountedSetup();
    expect(ui.pick("task-setup-primary").disabled).toBe(true);
    expect(ui.pick("task-setup-pinned-runtime-unavailable").children).toBe(
      "Pinned to a runtime you can't use. A member assigned to that runtime must start this task.",
    );
  });

  it("keeps a goal child's inherited branch read-only and never checks it on origin", async () => {
    const check = vi
      .spyOn(trpc.project.checkBranchExists, "useQuery")
      .mockReturnValue({ data: { exists: false } } as never);
    task = {
      ...task,
      deliveryCode: "required",
      baseBranch: "goal-branch",
      goalTaskId: "goal-task",
      runtimeId: "runtime",
    };
    const ui = mountedSetup();
    await ui.advance();
    expect(ui.branch().disabled).toBe(true);
    ui.find(({ props }) => props.children === "From the goal");
    expect(check.mock.calls.some(([, options]) => (options as { enabled: boolean }).enabled)).toBe(
      false,
    );
    expect(ui.pick("task-setup-primary").disabled).toBe(false);
  });

  it("shows a goal replacement's frozen source as its start point", async () => {
    task = {
      ...task,
      deliveryCode: "required",
      baseBranch: "goal-branch",
      goalTaskId: "goal-task",
      runtimeId: "runtime",
    };
    replacementStart = { branch: "unc/source-child", headSha: "abcdef0123456789".padEnd(40, "0") };
    const ui = mountedSetup();
    await ui.advance();
    expect(ui.branch()).toMatchObject({ disabled: true, value: "unc/source-child" });
    expect(ui.pick("task-setup-base-branch-source").children).toBe(
      "From the replaced child's Result at abcdef0",
    );
  });

  it.each([
    ["plan", false, "One fresh pass on the plan and one on the result."],
    ["direct", true, "One fresh pass on the result."],
  ] as const)(
    "shows the Validate row on an Other task (start mode %s, Result-only %s)",
    async (startMode, resultOnly, description) => {
      task = { ...task, startMode };
      loadedWorkflows = workflows.map((workflow) =>
        workflow.id === "A"
          ? { ...workflow, workerRoles: [{ isValidator: true }] as typeof workflow.workerRoles }
          : workflow,
      );
      const ui = mountedSetup();
      const control = ui.find(({ type }) => type === ValidationEffortControl);
      expect(control.props).toMatchObject({ value: "light", resultOnly });
      const row = ui.find(({ props }) => props.label === "Validate");
      expect(row.props.description).toBe(description);
      (control.props.onChange as (effort: string) => void)("full");
      await vi.advanceTimersByTimeAsync(0);
      expect(fakes.setValidation).toHaveBeenCalledExactlyOnceWith({ ...scope, effort: "full" });
    },
  );

  it("switches regular → Chat → Other with every Type and workflow offered, never disabled", async () => {
    const collab = {
      id: "C",
      name: "Collab",
      isGoalWorkflow: false,
      isCollabWorkflow: true,
      coordinatorAgent: basic,
      workerRoles: [],
    };
    workflows.push(collab);
    onTestFinished(() => {
      workflows.pop();
    });
    task = { ...task, requirePlanApproval: true };
    const ui = mountedSetup();
    const typeIds = () =>
      jsxNodes<ElementProps>(
        ui.find(({ props }) => props["data-testid"] === "task-setup-deliverable-toggle"),
      )
        .map(({ props }) => props["data-testid"])
        .filter((id) => id?.startsWith("task-setup-deliverable-") && !id.endsWith("-toggle"));
    expect(typeIds()).toEqual([
      "task-setup-deliverable-code",
      "task-setup-deliverable-answer",
      "task-setup-deliverable-collab",
    ]);
    expect(ui.workflow().workflowList?.map(({ id }) => id)).toEqual(["A", "B", "goal", "C"]);
    expect(ui.approval().checked).toBe(true);

    ui.type().onValueChange?.(["answer", "collab"]);
    await ui.advance();
    expect(fakes.setTaskKind.mock.calls).toEqual([kindWrite("answer", "C", "collab")]);
    expect(ui.type().value).toEqual(["collab"]);
    expect(ui.approval().checked).toBe(false);
    expect(ui.find(({ props }) => props.htmlFor === "setup-plan-approval").props.description).toBe(
      "The coordinator submits a plan for your approval before creating child tasks",
    );
    fakes.setApproval.mockImplementationOnce(() => {
      task = { ...task, requirePlanApproval: true, startMode: "plan" };
      return Promise.resolve(undefined);
    });
    ui.approval().onCheckedChange?.(true);
    await ui.advance();
    expect(fakes.setApproval).toHaveBeenCalledExactlyOnceWith({
      ...scope,
      requirePlanApproval: true,
    });
    expect(ui.approval().checked).toBe(true);
    expect(ui.workflow().workflowList?.map(({ id }) => id)).toEqual(["A", "B", "goal", "C"]);

    ui.workflow().onSelectWorkflow?.("B");
    await ui.advance();
    expect(fakes.setTaskKind.mock.calls).toEqual([
      kindWrite("answer", "C", "collab"),
      kindWrite("answer", "B"),
    ]);
    expect(ui.type().value).toEqual(["answer"]);
    for (const node of jsxNodes<ElementProps>(ui.find(({ type }) => type === WorkflowSelect))) {
      expect(node.props.disabled).toBeFalsy();
    }
  });

  it("renders the workflow, runtime, and base branch in font-mono text-13", () => {
    task = { ...task, deliveryCode: "required" };
    runtimes = [runtime, { ...runtime, id: "another-runtime" }];
    const ui = mountedSetup();
    const workflow = harness.mount()(() =>
      callChild(ui.find(({ type }) => type === WorkflowSelect)),
    );
    const runtimePicker = harness.mount()(() =>
      callChild(ui.find(({ type }) => type === RuntimeSelect)),
    );
    const branch = harness.mount()(() =>
      callChild(
        ui.find(({ type }) => typeof type === "function" && type.name === "BaseBranchField"),
      ),
    );
    const workflowTrigger = jsxNodes<ElementProps>(workflow).find(
      ({ props }) => props["data-testid"] === "task-setup-workflow-trigger",
    )?.props.render;
    const runtimeTrigger = jsxNodes<ElementProps>(runtimePicker).find(
      ({ props }) => props["aria-label"] === "Runtime",
    );
    const branchTrigger = jsxNodes<ElementProps>(branch).find(
      ({ props }) => props["data-testid"] === "task-setup-base-branch",
    );
    for (const trigger of [workflowTrigger, runtimeTrigger, branchTrigger]) {
      expect(trigger?.props.className).toMatch(/\bfont-mono text-13\b/);
    }
  });

  it("marks the selected collab workflow and its option with the Collab icon", () => {
    workflows.push({
      id: "C",
      name: "Discussion",
      isGoalWorkflow: false,
      isCollabWorkflow: true,
      coordinatorAgent: basic,
      workerRoles: [],
    } as (typeof workflows)[number]);
    onTestFinished(() => {
      workflows.pop();
    });
    task = { ...task, workflowId: "C", kind: "collab" };
    const ui = mountedSetup();
    const picker = harness.mount()(() => callChild(ui.find(({ type }) => type === WorkflowSelect)));
    const nodes = jsxNodes<ElementProps>(picker);
    const markersUnder = (testId: string) => {
      const node = nodes.find(({ props }) => props["data-testid"] === testId);
      if (!node) throw new Error(`${testId} not rendered`);
      return jsxNodes(node).filter(({ type }) => type === CollabWorkflowMarker).length;
    };
    expect(markersUnder("task-setup-workflow-trigger")).toBe(1);
    expect(markersUnder("task-setup-workflow-option-C")).toBe(1);
    expect(markersUnder("task-setup-workflow-option-A")).toBe(0);
    expect(nodes.some(({ props }) => props.children === "Collab")).toBe(false);
  });

  it("renders a runtime as status and name, with no Shared/Dedicated pill", () => {
    const dedicated = {
      name: "Build box",
      socketConnected: true,
      status: "connected" as const,
      kind: "dedicated" as const,
    };
    const nodes = jsxNodes<ElementProps>(
      harness.mount()(() => RuntimeValue({ runtime: dedicated })),
    );
    expect(nodes.some(({ type }) => type === StatusMarkDot)).toBe(true);
    expect(nodes.some(({ props }) => props.children === "Build box")).toBe(true);
    for (const { props } of nodes) {
      expect(props.className ?? "").not.toMatch(/\bchip\b/);
      expect(["Shared", "Dedicated"]).not.toContain(props.children);
    }
    // The dot names the status; nothing beside the name repeats it.
    expect(nodes.find(({ type }) => type === StatusMarkDot)?.props).toMatchObject({
      mark: "green",
      label: "Live",
    });
    expect(
      nodes.filter(({ type }) => type === "span").map(({ props }) => props.children),
    ).not.toContain(TOOLCHAINS_PREPARING_LABEL);
  });

  it("puts toolchain preparation on the runtime dot, not beside the name", () => {
    const runtime = { socketConnected: true, status: "connected" as const };
    expect(runtimeValueStatus(runtime, true)).toEqual({
      mark: "amber-pulse",
      label: TOOLCHAINS_PREPARING_LABEL,
    });
    expect(runtimeValueStatus(runtime, false)).toEqual({ mark: "green", label: "Live" });
    expect(runtimeValueStatus({ socketConnected: false, status: "idle" }, false).label).toBe(
      "Idle",
    );
  });
});

describe("sidebar validation effort", () => {
  it.each([
    ["plan", false],
    ["direct", true],
  ] as const)(
    "offers the dial on an Other task (start mode %s, direct start %s)",
    (startMode, startsDirect) => {
      phase = "execute";
      task = { ...task, startMode };
      queryClient.setQueryData(metaKey, { task });
      const view = harness.mount()(() => callChild(AppSidebarRight()));
      const element = jsxNodes<ElementProps & { validationEffort?: ValidationEffort | null }>(
        view,
      ).find(({ props }) => props.onValidationEffortChange);
      expect(element?.props).toMatchObject({ validationEffort: "light", startsDirect });
    },
  );

  it("shows the new value through RPC success and a stale cache write until the fenced taskMetaSlice read", async () => {
    phase = "execute";
    task = { ...task, deliveryCode: "required" };
    const ack = Promise.withResolvers<undefined>();
    const refetch = Promise.withResolvers<{ task: typeof task }>();
    const query = vi.fn(() => refetch.promise);
    const observer = new QueryObserver(queryClient, {
      queryKey: metaKey,
      queryFn: query,
      initialData: { task },
      refetchOnMount: false,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    fakes.setValidation.mockImplementationOnce(() => ack.promise);

    const frame = harness.mount();
    const settings = () => {
      const sidebar = AppSidebarRight();
      const view = frame(() => callChild(sidebar));
      const element = jsxNodes<ElementProps>(view).find(
        ({ props }) => props.onValidationEffortChange,
      );
      if (!element) throw new Error("Missing sidebar validation setting");
      return element;
    };
    const control = () => callChild(settings());
    const display = () => {
      const trigger = jsxNodes<ElementProps>(control())
        .map(({ props }) => props.render?.props.render)
        .find((button) => button?.props["data-testid"] === "task-setting-validation");
      if (!trigger) throw new Error("Missing sidebar validation trigger");
      return trigger.props;
    };

    try {
      expect(display()["aria-label"]).toBe("Validation effort: Light");
      const menu = jsxNodes<{ children?: ReactNode; onValueChange?: (value: string) => void }>(
        control(),
      ).find(({ props }) => props.onValueChange);
      expect(menu).toBeDefined();
      menu?.props.onValueChange?.("full");
      await vi.advanceTimersByTimeAsync(0);
      expect(display()["aria-label"]).toBe("Validation effort: Full");
      expect(display()["data-async"]).toBe("saving");
      expect(fakes.setValidation).toHaveBeenCalledExactlyOnceWith({ ...scope, effort: "full" });
      expect(query).not.toHaveBeenCalled();

      ack.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(query).toHaveBeenCalledOnce();
      expect(display()["data-async"]).toBe("saved");
      const stale = { ...task };
      queryClient.setQueryData(metaKey, { task: stale });
      expect(display()["aria-label"]).toBe("Validation effort: Full");

      refetch.resolve({ task: { ...task, validationEffort: "full" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(display()["aria-label"]).toBe("Validation effort: Full");

      // The confirmation retires the overlay; a later server update is visible.
      queryClient.setQueryData(metaKey, { task: { ...task, validationEffort: "medium" } });
      expect(display()["aria-label"]).toBe("Validation effort: Medium");
    } finally {
      unsubscribe();
    }
  });
});

describe("goal child validation effort control", () => {
  it("offers Default for no override and stores Light explicitly", () => {
    const onChange = vi.fn();
    const dial = (value: ValidationEffort | null) =>
      ChildWorkflowEffortControl({
        workflowName: "W",
        value,
        onChange,
        asyncState: "idle",
        disabled: false,
      }) as ReactElement<{ value: string[]; onValueChange: (values: string[]) => void }>;
    const unset = dial(null);
    expect(unset.props.value).toEqual(["default"]);
    const segments = jsxNodes<{ render?: ReactElement<{ value: string }>; children?: ReactNode }>(
      unset,
    )
      .filter(({ type }) => type === TooltipTrigger)
      .map((node) => node.props.render?.props.value);
    expect(segments).toEqual(["default", "off", "light", "medium", "full"]);
    unset.props.onValueChange(["default", "light"]);
    // Deselecting the current segment keeps it: the dial has no empty state.
    unset.props.onValueChange([]);
    unset.props.onValueChange(["default"]);
    const light = dial("light");
    expect(light.props.value).toEqual(["light"]);
    light.props.onValueChange(["light", "default"]);
    expect(onChange.mock.calls).toEqual([["light"], [null]]);
  });
});

describe("child workflows panel", () => {
  const regular: ChildWorkflowOption = {
    id: "wfR",
    name: "Regular",
    coordinatorRoleId: "cR",
    coordinatorAgent: basic,
    coordinatorName: "lead",
    coordinatorAvatarVariant: 0,
    coordinatorAvatarImage: null,
    workerRoles: [],
    hasValidator: true,
  };
  const goal: ChildWorkflowOption = {
    ...regular,
    id: "wfG",
    name: "Goal",
    coordinatorRoleId: "cG",
    isGoalWorkflow: true,
    hasValidator: false,
  };
  type Props = Parameters<typeof ChildWorkflowsSelect>[0];

  function panel(props: Omit<Props, "workflows" | "selectedRuntime">) {
    const frame = harness.mount();
    const render = () =>
      frame(() =>
        ChildWorkflowsSelect({ workflows: [regular, goal], selectedRuntime: undefined, ...props }),
      ) as ReactElement<{ onOpenChange: (open: boolean) => void }>;
    render().props.onOpenChange(true);
    const config = () => {
      const node = jsxNodes<{ hidden?: boolean; children: ReactNode[] }>(render()).find(
        ({ type }) => type === WorkflowPanelConfig,
      );
      if (!node) throw new Error("agents pane not rendered");
      return node;
    };
    const focus = (name: string) => {
      const button = jsxNodes<{
        "data-testid"?: string;
        onClick?: () => void;
        children?: ReactNode;
      }>(render()).find(({ props }) => props["data-testid"] === `child-workflow-focus-${name}`);
      if (!button?.props.onClick) throw new Error(`${name} has no focus button`);
      button.props.onClick();
    };
    return { config, focus };
  }

  it("renders agent pickers only while open, so the kept-mounted popup adds no duplicate labels", () => {
    const frame = harness.mount();
    const render = () =>
      frame(() =>
        ChildWorkflowsSelect({
          workflows: [regular, goal],
          selectedRuntime: {
            id: "runtime",
            name: "Runtime",
            socketConnected: true,
            status: "idle",
            availableAdapters: [
              { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
            ],
          },
          value: {},
          onChange: vi.fn(),
          renderValidationEffort: () => createElement("span"),
        }),
      ) as ReactElement<{ onOpenChange: (open: boolean) => void }>;
    const rows = () => jsxNodes(render()).filter(({ type }) => type === ConfigRow).length;
    expect(rows()).toBe(0);
    render().props.onOpenChange(true);
    expect(rows()).toBe(1);
    render().props.onOpenChange(false);
    expect(rows()).toBe(0);
  });

  it("keeps every effort control parked in place when focus moves to a workflow without one", () => {
    const onChange = vi.fn();
    const sentinel = createElement("span", { "data-sentinel": "wfR" });
    const { config, focus } = panel({
      value: {},
      onChange,
      renderValidationEffort: (wf) => (wf.id === "wfR" ? sentinel : null),
    });
    const parked = () => {
      const pane = config();
      const slot = pane.props.children[3] as ReactElement<{ children: ReactElement[] }>;
      const wrapper = slot.props.children.find((child) => child.key === "wfR") as
        | ReactElement<{ children: ReactNode; className: string }>
        | undefined;
      return { hidden: pane.props.hidden, wrapper };
    };
    const before = parked();
    expect(before.hidden).toBe(false);
    expect(before.wrapper?.props.children).toBe(sentinel);
    expect(before.wrapper?.props.className).toBe("contents");

    focus("Goal");
    const after = parked();
    // No runtime and no control for Goal: the pane hides, but stays mounted with
    // Regular's control under the same key at the same position.
    expect(after.hidden).toBe(true);
    expect(after.wrapper?.props.children).toBe(sentinel);
    expect(after.wrapper?.props.className).toBe("hidden");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("explains an unchecked workflow without a runtime or an effort control", () => {
    const onChange = vi.fn();
    const { config, focus } = panel({ value: { "wfR:cR": basic }, onChange });
    const explains = () =>
      jsxNodes<{ children?: ReactNode }>(config()).some(
        ({ type, props }) =>
          type === "p" &&
          typeof props.children === "string" &&
          props.children.startsWith("Not allowed"),
      );
    // Regular is allowed and has nothing to show here.
    expect(config().props.hidden).toBe(true);
    expect(explains()).toBe(false);

    focus("Goal");
    expect(config().props.hidden).toBe(false);
    expect(explains()).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("project home Getting started", () => {
  it("marks every earlier step done once a later one is, and drops the list with the last", async () => {
    const { allManagerSetupStepsDone, effectiveSetupDone } =
      await import("@/components/manager-setup-steps");
    const none = { kinds: false, memories: false, workflows: false, tasks: false };
    expect(effectiveSetupDone(none, true)).toEqual(none);
    expect(effectiveSetupDone({ ...none, workflows: true }, true)).toEqual({
      kinds: true,
      memories: true,
      workflows: true,
      tasks: false,
    });
    expect(allManagerSetupStepsDone({ ...none, workflows: true }, true)).toBe(false);
    expect(allManagerSetupStepsDone({ ...none, tasks: true }, true)).toBe(true);
    // Memory off hides the Memories step; it never reads done from a later step.
    expect(effectiveSetupDone({ ...none, workflows: true }, false)).toEqual({
      kinds: true,
      memories: false,
      workflows: true,
      tasks: false,
    });
    expect(allManagerSetupStepsDone({ ...none, tasks: true }, false)).toBe(true);
  });
});

describe("task owner picker", () => {
  it("sits in the meta row of a top-level setup task, not on a goal child", () => {
    const owner = mountedSetup().find(({ type }) => type === TaskOwnerSelect).props;
    expect(owner).toMatchObject({
      projectId: scope.projectId,
      taskId: scope.taskId,
      accountId: "account",
      ownerId: "u-viewer",
      disabled: false,
    });

    task = { ...task, goalTaskId: "goal-task" };
    expect(() => mountedSetup().find(({ type }) => type === TaskOwnerSelect)).toThrow(
      "Expected setup element",
    );
  });

  it("lists the viewer first, then teammates, and renders nothing alone in an account", async () => {
    const frame = harness.mount();
    const props = { ...scope, accountId: "account", ownerId: "u-viewer" };
    const render = () => frame(() => TaskOwnerSelect(props));
    const nodes = jsxNodes<{
      "data-testid"?: string;
      "aria-label"?: string;
      onValueChange?: (value: string) => void;
      children?: ReactNode;
    }>(render());
    const trigger = nodes.find(({ props }) => props["data-testid"] === "task-setup-owner");
    expect(trigger?.props["aria-label"]).toBe("Owner: Viola");
    const options = nodes.filter(({ props }) =>
      String(props["data-testid"]).startsWith("task-setup-owner-option-"),
    );
    expect(options.map(({ props }) => props["data-testid"])).toEqual([
      "task-setup-owner-option-u-viewer",
      "task-setup-owner-option-u-peer",
    ]);
    const group = nodes.find(({ props }) => typeof props.onValueChange === "function");
    group?.props.onValueChange?.("u-peer");
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes.setOwner).toHaveBeenCalledExactlyOnceWith({
      ...scope,
      userId: "u-peer",
    });

    accountMembers = [viewerMember];
    expect(harness.mount()(() => TaskOwnerSelect(props))).toBeNull();
  });
});
