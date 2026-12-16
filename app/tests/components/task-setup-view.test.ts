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
  confirm: vi.fn(),
  enqueue: vi.fn(),
  errorToast: vi.fn(),
  fetchSetup: vi.fn<() => Promise<RepositorySetup>>(),
  checkBranch: vi.fn<(input: BranchCheckInput) => Promise<object>>(),
  branchQuery: vi.fn<(input: BranchCheckInput, options: { enabled: boolean }) => object>(),
  treeQuery: vi.fn<(input: object, options: { enabled: boolean }) => object>(),
  resetTree: vi.fn<(input: object) => Promise<void>>(),
  cancelCheck: vi.fn<(input: object) => Promise<void>>(),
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
vi.mock("@/hooks/use-task-entity-cache", () => ({
  useNormalizedTaskSnapshot: () => ({
    data: shownCard === undefined ? undefined : { task: { version: shownCard } },
  }),
}));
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
    slices: shownCard === undefined ? {} : { taskMeta: {}, projectSetup: {} },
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
          repositorySetup: {
            fetch: () => fakes.fetchSetup(),
            cancel: () => Promise.resolve(),
            invalidate: () => readSetupAgain(),
            getData: () => repo.cached,
          },
        },
        project: {
          checkBranchExists: {
            fetch: (input: BranchCheckInput) => fakes.checkBranch(input),
            cancel: (input?: object) => (input ? fakes.cancelCheck(input) : Promise.resolve()),
          },
          listRepoFiles: { reset: (input: object) => fakes.resetTree(input) },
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
        repositorySetup: {
          useQuery: () => ({
            data: repo.cached,
            isPlaceholderData: false,
            isError: repo.failed,
            dataUpdatedAt: repo.updatedAt,
            fetchStatus: repo.fetching ? "fetching" : "idle",
            refetch: () => readSetupAgain(),
          }),
        },
        update: { useMutation: () => ({ mutateAsync: fakes.update }) },
        setTaskKind: { useMutation: () => ({ mutateAsync: fakes.setTaskKind }) },
        setWorkflowId: { useMutation: () => ({ mutateAsync: fakes.setWorkflowId }) },
        setRequirePlanApproval: { useMutation: () => ({ mutateAsync: fakes.setApproval }) },
        setWorkerAgentOverrides: { useMutation: () => ({ mutateAsync: fakes.setOverrides }) },
        setRunDevServer: idleMutation,
        setValidationEffort: { useMutation: () => ({ mutateAsync: fakes.setValidation }) },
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
            data:
              projectSummary === "missing"
                ? undefined
                : {
                    repoUrl:
                      projectSummary === "no-url" ? null : "https://example.com/org/repo.git",
                    connection: { ready: projectReady },
                    defaultBranch: "main",
                  },
          }),
        },
        checkBranchExists: {
          useQuery: (input: BranchCheckInput, options: { enabled: boolean }) =>
            (fakes.branchQuery(input, options) as object | undefined) ?? {},
        },
        listRepoFiles: {
          useQuery: (input: object, options: { enabled: boolean }) =>
            (fakes.treeQuery(input, options) as object | undefined) ?? {},
        },
        listLinks: emptyQuery,
      },
      runtime: { listForProject: { useQuery: () => ({ data: runtimes }) } },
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
import {
  REPOSITORY_CHANGED,
  REPOSITORY_NOT_READY,
  REPOSITORY_UNAVAILABLE,
  REPOSITORY_UNVERIFIED,
  repositoryAccessAnswer,
  retryRepositoryRead,
  type RepositoryPairDraft,
  type RepositorySetup,
} from "@/lib/task-repository-pair";
import { bumpRepositorySignal } from "@/lib/repository-signal-generation";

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
let projectReady = true;
/** The project summary: complete, without a scalar repository URL, or not loaded. */
let projectSummary: "full" | "no-url" | "missing" = "full";
/** The card revision the page's task snapshot shows; none by default. */
let shownCard: number | undefined;

interface BranchCheckInput {
  projectId: string;
  branch: string;
  scope?: {
    taskId: string;
    expectedCardChangeSeq: number;
    remoteId: string | null;
    draft?: { deliverable: "code" | "answer"; remoteId?: string; baseBranch?: string };
  };
}
const originRemote = {
  id: "r-origin",
  name: "origin",
  defaultBranch: "main",
  isDefault: true,
  ready: true,
  webUrl: "https://github.com/org/repo",
};
const anotherRemote = {
  id: "r-another",
  name: "another",
  defaultBranch: "trunk",
  isDefault: false,
  ready: true,
  webUrl: "https://github.com/org/another",
};
const legacySetup: RepositorySetup = {
  legacy: true,
  cardChangeSeq: 1,
  remoteId: null,
  baseBranch: "main",
  local: false,
  fixed: false,
  remotes: [],
};
const convertedSetup: RepositorySetup = {
  legacy: false,
  cardChangeSeq: 5,
  remoteId: originRemote.id,
  baseBranch: "main",
  local: false,
  fixed: false,
  remotes: [originRemote, anotherRemote],
};
/**
 * The task's repository setup as the server has it and as the query cache
 * shows it, and the branches each remote has (`remoteId:branch`).
 */
const repo = {
  server: legacySetup,
  cached: legacySetup as RepositorySetup | undefined,
  /** The last refetch failed; the cache keeps its previous answer. */
  failed: false,
  /** A read is in flight. */
  fetching: false,
  updatedAt: 1,
  branches: new Set<string>(),
};
function serveSetup() {
  repo.cached = structuredClone(repo.server);
  repo.updatedAt += 1;
  return Promise.resolve(repo.cached);
}
function readSetupAgain() {
  return fakes.fetchSetup().then(
    () => undefined,
    () => undefined,
  );
}
function rpcError(code: string, message = code) {
  return Object.assign(new Error(message), { data: { code } });
}
/** What a scoped branch check answers: the existence of the pair it resolved. */
function checkAnswer(input: BranchCheckInput) {
  const { scope: readScope } = input;
  if (!readScope) return { exists: true };
  const remoteId = readScope.draft?.remoteId ?? readScope.remoteId ?? "";
  const baseBranch = readScope.draft?.baseBranch ?? input.branch;
  return { exists: repo.branches.has(`${remoteId}:${baseBranch}`), remoteId, baseBranch };
}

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
  projectReady = true;
  projectSummary = "full";
  shownCard = undefined;
  repo.server = legacySetup;
  repo.cached = legacySetup;
  repo.failed = false;
  repo.fetching = false;
  repo.updatedAt = 1;
  repo.branches = new Set([
    "r-origin:main",
    "r-origin:develop",
    "r-another:trunk",
    "r-another:main",
    "r-another:release/next",
  ]);
  fakes.fetchSetup.mockImplementation(serveSetup);
  fakes.checkBranch.mockImplementation((input: BranchCheckInput) =>
    input.scope && input.scope.expectedCardChangeSeq !== repo.server.cardChangeSeq
      ? Promise.reject(rpcError("CONFLICT"))
      : Promise.resolve(checkAnswer(input)),
  );
  fakes.branchQuery.mockImplementation((input: BranchCheckInput, { enabled }) =>
    enabled && input.scope
      ? { data: checkAnswer(input), dataUpdatedAt: 1, errorUpdatedAt: 0 }
      : { dataUpdatedAt: 0, errorUpdatedAt: 0 },
  );
  fakes.treeQuery.mockImplementation(() => ({ dataUpdatedAt: 0, errorUpdatedAt: 0 }));
  fakes.cancelCheck.mockResolvedValue(undefined);
  fakes.resetTree.mockResolvedValue(undefined);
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

describe("repository pair in a project with remotes", () => {
  interface PairFieldProps {
    remotes: { id: string }[];
    value: RepositoryPairDraft;
    disabled: boolean;
    held: boolean;
    invalid: boolean;
    onOpen: () => void;
    onChange: (next: RepositoryPairDraft, typed: boolean) => void;
    onCommit: () => void;
    onCancel: () => void;
  }
  interface EditorProps {
    repoUrl?: string;
    repoFiles?: {
      scope: BranchCheckInput["scope"];
      pair: { remoteId: string; baseBranch: string };
    };
    fileLinks?: { webUrl: string; ref: string } | "inert";
  }

  function serveRepository(setup: RepositorySetup) {
    repo.server = setup;
    repo.cached = setup;
    const legacyUpdate = fakes.update.getMockImplementation();
    fakes.update.mockImplementation(
      (input: {
        baseBranch?: string;
        expectedCardChangeSeq?: number;
        remoteId?: string;
        brief?: string;
      }) => {
        if (input.expectedCardChangeSeq === undefined)
          return legacyUpdate?.(input) as Promise<void> | undefined;
        const server = repo.server;
        if (input.expectedCardChangeSeq !== server.cardChangeSeq)
          return Promise.reject(rpcError("CONFLICT"));
        const remote = server.remotes.find(({ id }) => id === (input.remoteId ?? server.remoteId));
        if (!remote) return Promise.reject(rpcError("BAD_REQUEST"));
        const typed = input.baseBranch?.trim() ?? "";
        const baseBranch = typed === "" ? remote.defaultBranch : typed;
        repo.server = {
          ...server,
          cardChangeSeq: server.cardChangeSeq + 1,
          remoteId: remote.id,
          baseBranch,
        };
        task = { ...task, baseBranch };
        return Promise.resolve();
      },
    );
    fakes.setTaskKind.mockImplementation(
      (input: KindWrite & { expectedCardChangeSeq?: number }) => {
        if (input.expectedCardChangeSeq !== undefined) {
          const server = repo.server;
          if (input.expectedCardChangeSeq !== server.cardChangeSeq)
            return Promise.reject(rpcError("CONFLICT"));
          const keeps = input.deliverable === "code" && task.deliveryCode === "required";
          const remote = server.remotes.find(({ isDefault }) => isDefault) ?? server.remotes[0];
          repo.server = {
            ...server,
            cardChangeSeq: server.cardChangeSeq + 1,
            remoteId:
              input.deliverable === "answer"
                ? null
                : keeps
                  ? server.remoteId
                  : (remote?.id ?? null),
            baseBranch:
              input.deliverable === "answer"
                ? null
                : keeps
                  ? server.baseBranch
                  : (remote?.defaultBranch ?? null),
          };
        }
        applyKindWrite(input);
        return Promise.resolve();
      },
    );
  }

  function pairUi() {
    const ui = mountedSetup();
    const pairNodes = () =>
      jsxNodes<ElementProps>(ui.find(() => true)).filter(
        ({ type }) => typeof type === "function" && type.name === "RepositoryPairField",
      );
    const pair = () => {
      const [node] = pairNodes();
      if (!node) throw new Error("Expected the remote and branch editor");
      const props: PairFieldProps = node.props as never;
      return props;
    };
    const message = () =>
      jsxNodes<ElementProps>(ui.find(() => true)).find(
        ({ props }) => props["data-testid"] === "task-setup-base-branch-error",
      )?.props.children ?? null;
    const editor = () => ui.brief() as ElementProps & EditorProps;
    const settle = async () => {
      await ui.advance();
      await vi.advanceTimersByTimeAsync(400);
      await ui.advance();
    };
    const choose = async (next: RepositoryPairDraft, typed = true) => {
      pair().onOpen();
      pair().onChange(next, typed);
      await settle();
    };
    const commit = async () => {
      pair().onCommit();
      await settle();
    };
    const goDisabled = () => ui.pick("task-setup-primary").disabled === true;
    return { ...ui, pairNodes, pair, message, editor, settle, choose, commit, goDisabled };
  }

  const pairWrite = (baseBranch: string, expectedCardChangeSeq: number, remoteId?: string) => [
    { ...scope, baseBranch, expectedCardChangeSeq, ...(remoteId ? { remoteId } : {}) },
  ];
  const checkedPairs = () =>
    fakes.checkBranch.mock.calls.map(([input]) => {
      const answer = checkAnswer(input);
      return "remoteId" in answer ? `${answer.remoteId}:${answer.baseBranch}` : "unscoped";
    });

  beforeEach(() => {
    task = { ...task, deliveryCode: "required", baseBranch: "main" };
  });

  it("writes a single remote's branch against the card revision, with no remote control", async () => {
    serveRepository({ ...convertedSetup, remotes: [originRemote] });
    const ui = pairUi();
    await ui.settle();
    expect(ui.pairNodes()).toEqual([]);
    expect(ui.branch()).toMatchObject({ value: "main", defaultBranch: "main", disabled: false });
    ui.branch().onChange?.("develop");
    await ui.settle();
    expect(fakes.update.mock.calls).toEqual([pairWrite("develop", 5)]);
    expect(repo.server).toMatchObject({ remoteId: "r-origin", baseBranch: "develop" });
    ui.go();
    await ui.advance();
    expect(checkedPairs()).toEqual(["r-origin:develop"]);
    expectStart(basic);
  });

  it("takes the picked remote's default, resolves blank branches to it and keeps slashes", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "main" });

    await ui.choose({ remoteId: "r-another", branch: "trunk" }, false);
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([pairWrite("trunk", 5, "r-another")]);

    for (const blank of ["", "   "]) {
      await ui.choose({ remoteId: "r-another", branch: blank });
      await ui.commit();
    }
    expect(fakes.update).toHaveBeenCalledTimes(1);

    await ui.choose({ remoteId: "r-another", branch: " release/next " });
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([
      pairWrite("trunk", 5, "r-another"),
      pairWrite("release/next", 6, "r-another"),
    ]);
    expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "release/next" });
    expect(ui.message()).toBeNull();
  });

  it("writes once per settled pair and checks only the settled pair", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    fakes.branchQuery.mockClear();
    ui.pair().onOpen();
    for (const branch of ["r", "re", "release/next"]) {
      ui.pair().onChange({ remoteId: "r-another", branch }, true);
      await ui.advance();
    }
    await vi.advanceTimersByTimeAsync(400);
    await ui.advance();
    const checked = fakes.branchQuery.mock.calls
      .filter(([, options]) => options.enabled)
      .map(([input]) => input.branch);
    expect(new Set(checked)).toEqual(new Set(["release/next"]));
    await ui.commit();
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([pairWrite("release/next", 5, "r-another")]);
  });

  it.each([
    ["before the debounce", 0],
    ["after the debounce", 400],
  ])("discards an Escaped pair %s", async (_when, wait) => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    ui.pair().onOpen();
    ui.pair().onChange({ remoteId: "r-another", branch: "release/next" }, true);
    await ui.advance();
    await vi.advanceTimersByTimeAsync(wait);
    await ui.advance();
    ui.pair().onCancel();
    await ui.settle();
    expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "main" });
    ui.go();
    await ui.settle();
    expect(fakes.update).not.toHaveBeenCalled();
    expect(checkedPairs()).toEqual(["r-origin:main"]);
    expectStart(basic);
  });

  it("restores a held committed pair when an edit reopened meanwhile is Escaped", async () => {
    serveRepository(convertedSetup);
    const held = Promise.withResolvers<undefined>();
    const serve = fakes.update.getMockImplementation();
    fakes.update.mockImplementationOnce(async (input: object) => {
      await held.promise;
      return serve?.(input) as Promise<void> | undefined;
    });
    const ui = pairUi();
    await ui.settle();
    await ui.choose({ remoteId: "r-another", branch: "trunk" }, false);
    await ui.commit();
    await ui.choose({ remoteId: "r-origin", branch: "develop" });
    ui.pair().onCancel();
    await ui.settle();
    expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "trunk" });
    held.resolve(undefined);
    await ui.settle();
    expect(fakes.update.mock.calls).toEqual([pairWrite("trunk", 5, "r-another")]);
    expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "trunk" });
  });

  it("drops a draft whose saved pair changed elsewhere, unwritten", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    await ui.choose({ remoteId: "r-another", branch: "trunk" }, false);
    repo.server = { ...repo.server, cardChangeSeq: 6, baseBranch: "develop" };
    await ui.commit();
    expect(fakes.update).not.toHaveBeenCalled();
    expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "develop" });
    expect(ui.message()).toBe(REPOSITORY_CHANGED);
  });

  it("keeps the draft through a CONFLICT and writes it against the fresh revision", async () => {
    serveRepository(convertedSetup);
    const serve = fakes.update.getMockImplementation();
    fakes.update.mockImplementationOnce(() => {
      repo.server = { ...repo.server, cardChangeSeq: 6 };
      return Promise.reject(rpcError("CONFLICT", "Task changed"));
    });
    const ui = pairUi();
    await ui.settle();
    await ui.choose({ remoteId: "r-another", branch: "trunk" }, false);
    const reads = fakes.fetchSetup.mock.calls.length;
    await ui.commit();
    expect(fakes.fetchSetup.mock.calls.length).toBeGreaterThan(reads + 1);
    expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "trunk" });
    fakes.update.mockImplementation(serve as never);
    ui.go();
    await ui.settle();
    expect(fakes.update.mock.calls).toEqual([
      pairWrite("trunk", 5, "r-another"),
      pairWrite("trunk", 6, "r-another"),
    ]);
    expect(checkedPairs()).toEqual(["r-another:trunk"]);
    expectStart(basic);
  });

  it("stops Go on a failed save", async () => {
    serveRepository(convertedSetup);
    fakes.update.mockImplementationOnce(() => Promise.reject(new Error("Branch refused")));
    const ui = pairUi();
    await ui.settle();
    await ui.choose({ remoteId: "r-another", branch: "trunk" }, false);
    ui.go();
    await ui.settle();
    expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith("Branch refused");
    expect(fakes.checkBranch).not.toHaveBeenCalled();
    expect(fakes.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ["sends the refetched revision", false],
    ["refuses a pair changed in that window", true],
  ])("after Other → Code is read back, a base committed at once %s", async (_title, external) => {
    task = { ...task, deliveryCode: "not_required", baseBranch: null };
    serveRepository({ ...convertedSetup, remoteId: null, baseBranch: null });
    await observeTaskMeta();
    const ui = pairUi();
    await ui.settle();
    const readBack = Promise.withResolvers<undefined>();
    const serveKind = fakes.setTaskKind.getMockImplementation();
    fakes.setTaskKind.mockImplementationOnce(async (input: KindWrite) => {
      await serveKind?.(input);
      fakes.fetchSetup.mockImplementationOnce(async () => {
        await readBack.promise;
        return serveSetup();
      });
    });
    ui.type().onValueChange?.(["code"]);
    await ui.settle();
    expect(fakes.setTaskKind.mock.calls).toEqual([
      [{ ...kindWrite("code")[0], expectedCardChangeSeq: 5 }],
    ]);
    // The Type change is not done until the setup shows it: no pair edit yet.
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-origin", branch: "main" },
      disabled: true,
    });
    readBack.resolve(undefined);
    await ui.settle();
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-origin", branch: "main" },
      disabled: false,
    });
    if (external) repo.server = { ...repo.server, cardChangeSeq: 7, baseBranch: "develop" };
    await ui.choose({ remoteId: "r-another", branch: "trunk" }, false);
    await ui.commit();
    if (external) {
      expect(fakes.update).not.toHaveBeenCalled();
      expect(ui.message()).toBe(REPOSITORY_CHANGED);
    } else {
      expect(fakes.update.mock.calls).toEqual([pairWrite("trunk", 6, "r-another")]);
      expect(repo.server).toMatchObject({ remoteId: "r-another", baseBranch: "trunk" });
    }
  });

  it("rebases a pair edited while its predecessor was written onto that write", async () => {
    serveRepository(convertedSetup);
    const held = Promise.withResolvers<undefined>();
    const serve = fakes.update.getMockImplementation();
    fakes.update.mockImplementationOnce(async (input: object) => {
      await held.promise;
      return serve?.(input) as Promise<void> | undefined;
    });
    const ui = pairUi();
    await ui.settle();
    await ui.choose({ remoteId: "r-another", branch: "trunk" }, false);
    await ui.commit();
    await ui.choose({ remoteId: "r-another", branch: "release/next" });
    held.resolve(undefined);
    await ui.settle();
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([
      pairWrite("trunk", 5, "r-another"),
      pairWrite("release/next", 6, "r-another"),
    ]);
    expect(ui.message()).toBeNull();
    expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "release/next" });
  });

  it("previews the default pair while Other → Code is written, and hides it when refused", async () => {
    task = { ...task, deliveryCode: "not_required", baseBranch: null };
    serveRepository({ ...convertedSetup, remoteId: null, baseBranch: null });
    const ui = pairUi();
    await ui.settle();
    const held = holdType();
    ui.type().onValueChange?.(["code"]);
    await ui.settle();
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-origin", branch: "main" },
      disabled: true,
    });
    held.reject(new Error("Type refused"));
    await ui.settle();
    expect(ui.type().value).toEqual(["answer"]);
    expect(ui.pairNodes()).toEqual([]);
    expect(fakes.errorToast).toHaveBeenCalledWith("Type refused");
  });

  it("defaults the pair through Code → Other → Code once each Type is read back", async () => {
    serveRepository({ ...convertedSetup, remoteId: "r-another", baseBranch: "release/next" });
    await observeTaskMeta();
    const ui = pairUi();
    await ui.settle();
    ui.type().onValueChange?.(["answer"]);
    await ui.settle();
    expect(repo.server).toMatchObject({ remoteId: null, baseBranch: null, cardChangeSeq: 6 });
    ui.type().onValueChange?.(["code"]);
    await ui.settle();
    expect(fakes.setTaskKind.mock.calls.map(([input]) => input as object)).toEqual([
      { ...kindWrite("answer")[0], expectedCardChangeSeq: 5 },
      { ...kindWrite("code")[0], expectedCardChangeSeq: 6 },
    ]);
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-origin", branch: "main" },
      disabled: false,
    });
  });

  it("flushes the open pair before checking it, and starts from it", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    await ui.choose({ remoteId: "r-another", branch: "release/next" });
    ui.go();
    await ui.settle();
    expect(fakes.update.mock.calls).toEqual([pairWrite("release/next", 5, "r-another")]);
    expect(fakes.checkBranch.mock.calls).toEqual([
      [
        {
          projectId: scope.projectId,
          branch: "release/next",
          scope: { taskId: scope.taskId, expectedCardChangeSeq: 6, remoteId: "r-another" },
        },
      ],
    ]);
    const [write] = fakes.update.mock.invocationCallOrder;
    const [check] = fakes.checkBranch.mock.invocationCallOrder;
    const [start] = fakes.enqueue.mock.invocationCallOrder;
    expect(write).toBeLessThan(check ?? 0);
    expect(check).toBeLessThan(start ?? 0);
  });

  it.each([
    [
      "blocks a branch reported missing",
      () => Promise.resolve({ exists: false, remoteId: "r-origin", baseBranch: "main" }),
      false,
    ],
    ["proceeds when the provider times out", () => Promise.reject(rpcError("TIMEOUT")), true],
  ])("with Go's check held, %s", async (_title, answer, starts) => {
    serveRepository(convertedSetup);
    const held = Promise.withResolvers<undefined>();
    fakes.checkBranch.mockImplementationOnce(async () => {
      await held.promise;
      return answer();
    });
    const ui = pairUi();
    await ui.settle();
    ui.go();
    await ui.settle();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    held.resolve(undefined);
    await ui.settle();
    if (starts) expectStart(basic);
    else {
      expect(fakes.enqueue).not.toHaveBeenCalled();
      expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(
        'Branch "main" does not exist on origin.',
      );
    }
  });

  it("follows the selected remote's readiness, not the project's connection", async () => {
    projectReady = false;
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    expect(ui.goDisabled()).toBe(false);
    ui.go();
    await ui.settle();
    expectStart(basic);
  });

  it("holds Go back on a remote that is not ready, with no reads, though the project is connected", async () => {
    serveRepository({
      ...convertedSetup,
      remotes: [{ ...originRemote, ready: false }, anotherRemote],
    });
    const ui = pairUi();
    await ui.settle();
    expect(ui.message()).toBe(REPOSITORY_NOT_READY);
    expect(ui.pair()).toMatchObject({ value: { remoteId: "r-origin", branch: "main" } });
    expect(ui.goDisabled()).toBe(true);
    expect(ui.editor()).toMatchObject({ repoFiles: null, fileLinks: "inert" });
    expect(fakes.branchQuery.mock.calls.some(([, options]) => options.enabled)).toBe(false);
    // Switching to a ready remote is the user's choice, and recovers.
    await ui.choose({ remoteId: "r-another", branch: "trunk" }, false);
    expect(ui.message()).toBeNull();
    expect(ui.goDisabled()).toBe(false);
  });

  it("blocks a goal's missing branch, keeping the typed intent until the pair changes", async () => {
    task = { ...task, kind: "goal", workflowId: "goal" };
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    const intent = () =>
      jsxNodes<ElementProps & { "data-goal-base-intent"?: string }>(ui.find(() => true)).some(
        ({ props }) => props["data-goal-base-intent"] === "typed",
      );
    await ui.choose({ remoteId: "r-another", branch: "goal/new" });
    expect(ui.message()).toBe('Branch "goal/new" does not exist on another.');
    expect(ui.goDisabled()).toBe(true);
    expect(intent()).toBe(true);
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([pairWrite("goal/new", 5, "r-another")]);
    expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "goal/new" });
    expect(intent()).toBe(true);
    expect(ui.goDisabled()).toBe(true);

    harness.dispose();
    const fresh = pairUi();
    await fresh.settle();
    expect(fresh.pair().value).toEqual({ remoteId: "r-another", branch: "goal/new" });
    expect(
      jsxNodes<ElementProps & { "data-goal-base-intent"?: string }>(fresh.find(() => true)).some(
        ({ props }) => props["data-goal-base-intent"] === "typed",
      ),
    ).toBe(false);
    expect(fresh.message()).toBe('Branch "goal/new" does not exist on another.');
    expect(fresh.goDisabled()).toBe(true);
  });

  it("shows a pin with no remote left disabled, and starts no read", async () => {
    serveRepository({ ...convertedSetup, remoteId: "r-gone", baseBranch: "legacy", remotes: [] });
    const ui = pairUi();
    await ui.settle();
    expect(ui.pairNodes()).toEqual([]);
    expect(ui.branch()).toMatchObject({ value: "legacy", disabled: true });
    expect(ui.message()).toBe(REPOSITORY_UNAVAILABLE);
    expect(ui.goDisabled()).toBe(true);
    expect(fakes.branchQuery.mock.calls.some(([, options]) => options.enabled)).toBe(false);
  });

  it("lets a pin that left the options recover on another remote, without rewriting it on load", async () => {
    serveRepository({
      ...convertedSetup,
      remoteId: "r-gone",
      baseBranch: "legacy",
      remotes: [originRemote],
    });
    const ui = pairUi();
    await ui.settle();
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-gone", branch: "legacy" },
      disabled: false,
    });
    expect(ui.message()).toBe(REPOSITORY_UNAVAILABLE);
    expect(ui.goDisabled()).toBe(true);
    expect(fakes.update).not.toHaveBeenCalled();
    await ui.choose({ remoteId: "r-origin", branch: "main" }, false);
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([pairWrite("main", 5, "r-origin")]);
    expect(ui.message()).toBeNull();
  });

  it("shows no Base branch row without remotes or a pin", async () => {
    serveRepository({ ...convertedSetup, remoteId: null, baseBranch: null, remotes: [] });
    const ui = pairUi();
    await ui.settle();
    expect(ui.pairNodes()).toEqual([]);
    expect(() => ui.branch()).toThrow("Expected setup element");
  });

  it.each([
    ["with remotes", convertedSetup],
    ["without remotes", legacySetup],
  ])("fails closed until the setup is read (%s), and Go waits for it", async (_title, setup) => {
    repo.server = setup;
    repo.cached = undefined;
    const held = Promise.withResolvers<undefined>();
    fakes.fetchSetup.mockImplementation(async () => {
      await held.promise;
      return serveSetup();
    });
    const ui = pairUi();
    await ui.settle();
    expect(ui.branch().disabled).toBe(true);
    expect(ui.editor()).toMatchObject({ repoFiles: null, fileLinks: "inert" });
    expect(ui.editor().repoUrl).toBeUndefined();
    ui.go();
    await ui.settle();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    held.resolve(undefined);
    await ui.settle();
    expectStart(basic);
  });

  it.each([
    [
      "setup",
      () => fakes.fetchSetup.mockImplementationOnce(() => Promise.reject(rpcError("NOT_FOUND"))),
    ],
    [
      "check",
      () => fakes.checkBranch.mockImplementationOnce(() => Promise.reject(rpcError("NOT_FOUND"))),
    ],
  ])("ends Go recoverably when the %s read loses access", async (_title, lose) => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    lose();
    ui.go();
    await ui.settle();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(REPOSITORY_UNVERIFIED);
    expect(ui.goDisabled()).toBe(false);
    ui.go();
    await ui.settle();
    expectStart(basic);
  });

  it.each([
    ["success", () => Promise.resolve({ exists: true, remoteId: "r-origin", baseBranch: "main" })],
    ["error", () => Promise.reject(rpcError("BAD_REQUEST", "Provider refused"))],
  ])("discards a late %s verdict for a pair committed during Go", async (_title, verdict) => {
    serveRepository(convertedSetup);
    const held = Promise.withResolvers<undefined>();
    fakes.checkBranch.mockImplementationOnce(async () => {
      await held.promise;
      return verdict();
    });
    const ui = pairUi();
    await ui.settle();
    ui.go();
    await ui.settle();
    await ui.choose({ remoteId: "r-another", branch: "main" });
    await ui.commit();
    held.resolve(undefined);
    await ui.settle();
    expect(fakes.errorToast).not.toHaveBeenCalled();
    expect(fakes.update.mock.calls).toEqual([pairWrite("main", 5, "r-another")]);
    expect(checkedPairs()).toEqual(["r-origin:main", "r-another:main"]);
    const [, recheck] = fakes.checkBranch.mock.invocationCallOrder;
    const [write] = fakes.update.mock.invocationCallOrder;
    expect(write).toBeLessThan(recheck ?? 0);
    expectStart(basic);
  });

  it("restarts Go on a readiness-only repository signal during the check", async () => {
    serveRepository(convertedSetup);
    const held = Promise.withResolvers<undefined>();
    fakes.checkBranch.mockImplementationOnce(async () => {
      await held.promise;
      return { exists: false, remoteId: "r-origin", baseBranch: "main" };
    });
    const ui = pairUi();
    await ui.settle();
    ui.go();
    await ui.settle();
    bumpRepositorySignal(scope.projectId);
    held.resolve(undefined);
    await ui.settle();
    expect(fakes.errorToast).not.toHaveBeenCalled();
    expect(checkedPairs()).toEqual(["r-origin:main", "r-origin:main"]);
    expectStart(basic);
  });

  it("discards a verdict once the page shows a newer card, before the setup is read again", async () => {
    serveRepository(convertedSetup);
    shownCard = convertedSetup.cardChangeSeq;
    const held = Promise.withResolvers<undefined>();
    fakes.checkBranch.mockImplementationOnce(async () => {
      await held.promise;
      return { exists: true, remoteId: "r-origin", baseBranch: "main" };
    });
    const ui = pairUi();
    await ui.settle();
    ui.go();
    await ui.settle();
    // Another tab retargets the task; this page receives its card first.
    repo.server = { ...repo.server, cardChangeSeq: 6, remoteId: "r-another", baseBranch: "main" };
    const setupRead = Promise.withResolvers<undefined>();
    fakes.fetchSetup.mockImplementation(async () => {
      await setupRead.promise;
      return serveSetup();
    });
    shownCard = 6;
    await ui.advance();
    held.resolve(undefined);
    await ui.settle();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    setupRead.resolve(undefined);
    await ui.settle();
    expect(fakes.errorToast).not.toHaveBeenCalled();
    expect(checkedPairs()).toEqual(["r-origin:main", "r-another:main"]);
    expectStart(basic);
  });

  it("writes text typed while the check is held before it starts", async () => {
    serveRepository(convertedSetup);
    const held = Promise.withResolvers<undefined>();
    fakes.checkBranch.mockImplementationOnce(async () => {
      await held.promise;
      return { exists: true, remoteId: "r-origin", baseBranch: "main" };
    });
    const ui = pairUi();
    await ui.settle();
    const typeInBrief = ui.liveBrief(task.brief);
    ui.go();
    await ui.settle();
    typeInBrief("Typed while the branch was checked");
    held.resolve(undefined);
    await ui.settle();
    expect(fakes.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...scope, brief: "Typed while the branch was checked" }),
    );
    const [write] = fakes.update.mock.invocationCallOrder;
    const [, recheck] = fakes.checkBranch.mock.invocationCallOrder;
    expect(write).toBeLessThan(recheck ?? 0);
    expectStart(basic);
  });

  it("keeps the pair on screen but not editable after a failed setup refresh", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-origin", branch: "main" },
      disabled: false,
    });
    repo.failed = true;
    await ui.advance();
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-origin", branch: "main" },
      disabled: false,
      held: true,
    });
    expect(ui.editor()).toMatchObject({ repoFiles: null, fileLinks: "inert" });
    serveRepository({ ...convertedSetup, remotes: [originRemote] });
    await ui.advance();
    expect(ui.branch()).toMatchObject({ disabled: false, held: true });
    repo.failed = false;
    await ui.advance();
    expect(ui.branch()).toMatchObject({ disabled: false, held: false });
  });

  it("asks the provider again at Go over a cached positive check", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    expect(ui.message()).toBeNull();
    repo.branches.delete("r-origin:main");
    ui.go();
    await ui.settle();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(
      'Branch "main" does not exist on origin.',
    );
  });

  it("ignores a check answered for another pair", async () => {
    serveRepository(convertedSetup);
    fakes.branchQuery.mockImplementation((_input: BranchCheckInput, { enabled }) =>
      enabled ? { data: { exists: false, remoteId: "r-origin", baseBranch: "develop" } } : {},
    );
    const ui = pairUi();
    await ui.settle();
    expect(ui.message()).toBeNull();
    expect(ui.goDisabled()).toBe(false);
  });

  it("reads the setup before a Type write, and writes it against the card revision", async () => {
    task = { ...task, deliveryCode: "not_required", baseBranch: null };
    serveRepository({ ...convertedSetup, remoteId: null, baseBranch: null });
    repo.cached = undefined;
    const held = Promise.withResolvers<undefined>();
    fakes.fetchSetup.mockImplementationOnce(async () => {
      await held.promise;
      return serveSetup();
    });
    await observeTaskMeta();
    const ui = pairUi();
    await ui.settle();
    ui.type().onValueChange?.(["code"]);
    await ui.settle();
    expect(fakes.setTaskKind).not.toHaveBeenCalled();
    held.resolve(undefined);
    await ui.settle();
    expect(fakes.setTaskKind.mock.calls).toEqual([
      [{ ...kindWrite("code")[0], expectedCardChangeSeq: 5 }],
    ]);
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-origin", branch: "main" },
      disabled: false,
    });
  });

  it("sends no Type write when the setup cannot be read, and reverts the control", async () => {
    task = { ...task, deliveryCode: "not_required", baseBranch: null };
    serveRepository({ ...convertedSetup, remoteId: null, baseBranch: null });
    repo.cached = undefined;
    fakes.fetchSetup.mockImplementation(() => Promise.reject(rpcError("NOT_FOUND")));
    const ui = pairUi();
    await ui.settle();
    ui.type().onValueChange?.(["code"]);
    await ui.settle();
    expect(fakes.setTaskKind).not.toHaveBeenCalled();
    expect(ui.type().value).toEqual(["answer"]);
    expect(fakes.errorToast).toHaveBeenCalledWith(REPOSITORY_UNVERIFIED);
  });

  it.each(["no-url", "missing"] as const)(
    "drives the row and Go from the task setup when the project summary is %s",
    async (summary) => {
      projectSummary = summary;
      serveRepository(convertedSetup);
      const ui = pairUi();
      await ui.settle();
      expect(ui.pair()).toMatchObject({ value: { remoteId: "r-origin", branch: "main" } });
      expect(ui.editor()).toMatchObject({
        fileLinks: { webUrl: "https://github.com/org/repo", ref: "main" },
      });
      ui.go();
      await ui.settle();
      expect(checkedPairs()).toEqual(["r-origin:main"]);
      expectStart(basic);
    },
  );

  it("holds Go on a remote that is not ready while the project summary is not loaded", async () => {
    projectSummary = "missing";
    serveRepository({ ...convertedSetup, remotes: [{ ...originRemote, ready: false }] });
    const ui = pairUi();
    await ui.settle();
    expect(ui.message()).toBe(REPOSITORY_NOT_READY);
    expect(ui.goDisabled()).toBe(true);
    expect(ui.editor()).toMatchObject({ repoFiles: null, fileLinks: "inert" });
  });

  it("explains a pin with no remote left whatever the project summary says", async () => {
    projectSummary = "no-url";
    serveRepository({ ...convertedSetup, remotes: [] });
    const ui = pairUi();
    await ui.settle();
    expect(ui.branch()).toMatchObject({ value: "main", disabled: true });
    expect(ui.message()).toBe(REPOSITORY_UNAVAILABLE);
    expect(ui.goDisabled()).toBe(true);
  });

  it("keeps the last pair locked with a retry when a reset read fails", async () => {
    serveRepository({ ...convertedSetup, remoteId: "r-another", baseBranch: "release/next" });
    const ui = pairUi();
    await ui.settle();
    // A project change drops the cached setup; the read that replaces it fails.
    repo.cached = undefined;
    repo.failed = true;
    await ui.advance();
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-another", branch: "release/next" },
      disabled: false,
      held: true,
    });
    expect(ui.editor()).toMatchObject({ repoFiles: null, fileLinks: "inert" });
    const unverified = ui.pick("task-setup-base-branch-unverified");
    const retry = [unverified.children]
      .flat()
      .flatMap((child) => jsxNodes<ElementProps>(child))
      .find(({ props }) => typeof props.onClick === "function");
    expect(retry).toBeDefined();
    const reads = fakes.fetchSetup.mock.calls.length;
    repo.failed = false;
    retry?.props.onClick?.();
    await ui.settle();
    expect(fakes.fetchSetup.mock.calls.length).toBe(reads + 1);
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-another", branch: "release/next" },
      disabled: false,
      held: false,
    });
  });

  it("shows a saved switch whose read-back failed, not the older cached pair", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    await ui.choose({ remoteId: "r-another", branch: "main" }, false);
    // The read before the write succeeds; the read-back after it fails.
    fakes.fetchSetup.mockImplementationOnce(serveSetup).mockImplementationOnce(() => {
      repo.failed = true;
      return Promise.reject(rpcError("INTERNAL_SERVER_ERROR"));
    });
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([pairWrite("main", 5, "r-another")]);
    expect(repo.cached).toMatchObject({ remoteId: "r-origin", cardChangeSeq: 5 });
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-another", branch: "main" },
      held: true,
    });
    expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
    repo.failed = false;
    await serveSetup();
    await ui.settle();
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-another", branch: "main" },
      disabled: false,
      held: false,
    });
  });

  it("keeps a cleared branch empty while the user types, and skips a blank commit", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    ui.pair().onOpen();
    ui.pair().onChange({ remoteId: "r-origin", branch: "" }, true);
    await ui.advance();
    expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "" });
    ui.pair().onChange({ remoteId: "r-origin", branch: "d" }, true);
    await ui.advance();
    expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "d" });
    ui.pair().onChange({ remoteId: "r-origin", branch: "" }, true);
    await ui.advance();
    await ui.commit();
    expect(fakes.update).not.toHaveBeenCalled();
    expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "main" });
    await ui.choose({ remoteId: "r-origin", branch: "" });
    ui.pair().onChange({ remoteId: "r-origin", branch: "develop" }, true);
    await ui.advance();
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([pairWrite("develop", 5, "r-origin")]);
  });

  describe("access to the saved pair", () => {
    const live = { webUrl: "https://github.com/org/another", ref: "main" };
    const answer = { exists: true, remoteId: "r-another", baseBranch: "main" };
    const listed = { files: [{ path: "README.md" }], remoteId: "r-another", baseBranch: "main" };
    const treeInput = {
      projectId: scope.projectId,
      scope: { taskId: scope.taskId, expectedCardChangeSeq: 5, remoteId: "r-another" },
      ref: "main",
    };
    const checkInput = { projectId: scope.projectId, branch: "main", scope: treeInput.scope };
    /** The branch check and the # tree as the page observes them; each read is a step. */
    function reads() {
      const recheck = vi.fn(() => Promise.resolve());
      const state = {
        check: { data: answer, dataUpdatedAt: 1, errorUpdatedAt: 0 } as object,
        tree: { dataUpdatedAt: 0, errorUpdatedAt: 0 } as object,
      };
      fakes.branchQuery.mockImplementation((_input, { enabled }) =>
        enabled ? { ...state.check, refetch: recheck } : {},
      );
      fakes.treeQuery.mockImplementation(() => state.tree);
      return { state, recheck };
    }
    const refused = (code: string, at: number, message = "The provider refused access") => ({
      data: answer,
      dataUpdatedAt: 1,
      error: rpcError(code, message),
      errorUpdatedAt: at,
    });

    beforeEach(() => {
      serveRepository({ ...convertedSetup, remoteId: "r-another", baseBranch: "main" });
    });

    it("withdraws links on a refusal until a later read succeeds", async () => {
      const { state, recheck } = reads();
      state.tree = { data: listed, dataUpdatedAt: 1, errorUpdatedAt: 0 };
      const ui = pairUi();
      await ui.settle();
      expect(ui.editor()).toMatchObject({ fileLinks: live });
      // A timeout is advice: access still stands.
      state.check = refused("TIMEOUT", 2);
      await ui.advance();
      expect(ui.editor()).toMatchObject({ fileLinks: live });
      expect(fakes.resetTree).not.toHaveBeenCalled();
      // The provider refuses the pair the setup still reports as ready: links
      // go inert, Go is held back, and the tree listed before is dropped.
      state.check = refused("BAD_REQUEST", 3);
      await ui.advance();
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
      expect(ui.goDisabled()).toBe(true);
      expect(ui.message()).toBe("The provider refused access");
      expect(fakes.resetTree.mock.calls).toEqual([[treeInput]]);
      expect(recheck).not.toHaveBeenCalled();
      // A tree listed after the refusal restores links, and checks the branch again.
      state.tree = { data: listed, dataUpdatedAt: 4, errorUpdatedAt: 0 };
      await ui.advance();
      expect(ui.editor()).toMatchObject({ fileLinks: live });
      expect(recheck).toHaveBeenCalledTimes(1);
      state.check = { data: answer, dataUpdatedAt: 5, errorUpdatedAt: 3 };
      await ui.advance();
      expect(ui.goDisabled()).toBe(false);
      // A refused tree refresh withdraws access again and cancels a check in flight.
      state.tree = { ...refused("FORBIDDEN", 6), data: listed, dataUpdatedAt: 4 };
      await ui.advance();
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
      expect(ui.goDisabled()).toBe(true);
      expect(fakes.cancelCheck.mock.calls).toEqual([[checkInput]]);
      expect(fakes.resetTree).toHaveBeenCalledTimes(1);
    });

    it("drops a tree still in flight at a refusal, even one never answered", async () => {
      const { state } = reads();
      state.tree = { dataUpdatedAt: 0, errorUpdatedAt: 0, fetchStatus: "fetching" };
      const ui = pairUi();
      await ui.settle();
      state.check = refused("BAD_REQUEST", 3);
      await ui.advance();
      expect(fakes.resetTree.mock.calls).toEqual([[treeInput]]);
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
    });

    it("lets no answer from before a refusal grant access again", async () => {
      const { state } = reads();
      state.check = { dataUpdatedAt: 0, errorUpdatedAt: 0, fetchStatus: "fetching" };
      const ui = pairUi();
      await ui.settle();
      // The tree is refused while the branch check is still in flight.
      state.tree = refused("BAD_REQUEST", 3, "Tree refused");
      await ui.advance();
      expect(fakes.cancelCheck.mock.calls).toEqual([[checkInput]]);
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
      expect(ui.goDisabled()).toBe(true);
      expect(ui.message()).toBe("Tree refused");
      // An answer stamped no later than the refusal grants nothing.
      state.check = { data: answer, dataUpdatedAt: 3, errorUpdatedAt: 0 };
      await ui.advance();
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
      expect(ui.goDisabled()).toBe(true);
      state.check = { data: answer, dataUpdatedAt: 4, errorUpdatedAt: 0 };
      await ui.advance();
      expect(ui.editor()).toMatchObject({ fileLinks: live });
      expect(ui.goDisabled()).toBe(false);
    });

    it("holds Go on a signed-commit rule while links and the listed tree stay", async () => {
      const { state, recheck } = reads();
      const signed = 'Branch "main" requires signed commits. unc cannot push to it.';
      state.check = refused("BAD_REQUEST", 2, signed);
      state.tree = { data: listed, dataUpdatedAt: 3, errorUpdatedAt: 0 };
      const ui = pairUi();
      for (let pass = 0; pass < 5; pass += 1) await ui.settle();
      expect(ui.message()).toBe(signed);
      expect(ui.goDisabled()).toBe(true);
      expect(ui.editor()).toMatchObject({ fileLinks: live });
      expect(recheck).not.toHaveBeenCalled();
      expect(fakes.resetTree).not.toHaveBeenCalled();
      expect(fakes.cancelCheck).not.toHaveBeenCalled();
    });

    it("checks again once when a check and a tree disagree", async () => {
      const { state, recheck } = reads();
      state.check = refused("BAD_REQUEST", 2);
      const ui = pairUi();
      await ui.settle();
      state.tree = { data: listed, dataUpdatedAt: 3, errorUpdatedAt: 0 };
      await ui.advance();
      expect(recheck).toHaveBeenCalledTimes(1);
      // The check refuses again and the tree is listed again: no further check.
      state.check = refused("BAD_REQUEST", 4);
      await ui.advance();
      expect(fakes.resetTree).toHaveBeenCalledTimes(2);
      state.tree = { data: listed, dataUpdatedAt: 5, errorUpdatedAt: 0 };
      for (let pass = 0; pass < 5; pass += 1) await ui.settle();
      expect(recheck).toHaveBeenCalledTimes(1);
      expect(fakes.resetTree).toHaveBeenCalledTimes(2);
      expect(ui.goDisabled()).toBe(true);
    });
  });

  it("keeps the pair, its open draft and its editor while a reset setup is read again", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    ui.pair().onOpen();
    ui.pair().onChange({ remoteId: "r-another", branch: "release/next" }, true);
    await ui.advance();
    // A reconnect resets the setup; the replacement read is in flight.
    repo.cached = undefined;
    repo.fetching = true;
    await ui.advance();
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-another", branch: "release/next" },
      disabled: false,
      held: false,
    });
    expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
    repo.fetching = false;
    await serveSetup();
    await ui.settle();
    expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "release/next" });
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([pairWrite("release/next", 5, "r-another")]);
  });

  it.each(["no-url", "missing"] as const)(
    "shows the row disabled with a retry when the first setup read fails and the project summary is %s",
    async (summary) => {
      projectSummary = summary;
      serveRepository(convertedSetup);
      repo.cached = undefined;
      repo.failed = true;
      const ui = pairUi();
      await ui.settle();
      expect(ui.branch()).toMatchObject({ disabled: true });
      expect(ui.pick("task-setup-base-branch-unverified")).toBeDefined();
      repo.failed = false;
      await serveSetup();
      await ui.settle();
      expect(ui.pair()).toMatchObject({ value: { remoteId: "r-origin", branch: "main" } });
    },
  );

  it("opens file references on the saved, confirmed pair only", async () => {
    serveRepository({ ...convertedSetup, remoteId: "r-another", baseBranch: "release/next" });
    const ui = pairUi();
    await ui.settle();
    expect(ui.editor()).toMatchObject({
      fileLinks: { webUrl: "https://github.com/org/another", ref: "release/next" },
      repoFiles: {
        scope: { taskId: scope.taskId, expectedCardChangeSeq: 5, remoteId: "r-another" },
        pair: { remoteId: "r-another", baseBranch: "release/next" },
      },
    });
    expect(ui.editor().repoUrl).toBeUndefined();
    await ui.choose({ remoteId: "r-origin", branch: "develop" });
    expect(ui.editor()).toMatchObject({
      fileLinks: "inert",
      repoFiles: {
        scope: {
          expectedCardChangeSeq: 5,
          remoteId: "r-origin",
          draft: { deliverable: "code", remoteId: "r-origin", baseBranch: "develop" },
        },
        pair: { remoteId: "r-origin", baseBranch: "develop" },
      },
    });
  });

  it("keeps a goal child's inherited base read-only, unchecked and its file references inert", async () => {
    task = { ...task, goalTaskId: "goal-task", runtimeId: "runtime", baseBranch: "goal-branch" };
    serveRepository({ ...convertedSetup, baseBranch: "goal-branch", local: true });
    const ui = pairUi();
    await ui.settle();
    expect(ui.pairNodes()).toEqual([]);
    expect(ui.branch()).toMatchObject({ value: "goal-branch", disabled: true });
    expect(ui.editor()).toMatchObject({ repoFiles: null, fileLinks: "inert" });
    expect(fakes.branchQuery.mock.calls.some(([, options]) => options.enabled)).toBe(false);
    ui.go();
    await ui.settle();
    expect(fakes.checkBranch).not.toHaveBeenCalled();
    expectStart(basic);
  });

  it("keeps a locked target's pair disabled", async () => {
    serveRepository({ ...convertedSetup, fixed: true });
    const ui = pairUi();
    await ui.settle();
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-origin", branch: "main" },
      disabled: true,
    });
  });

  it("keeps the project repository for editors in a project without remotes", async () => {
    const ui = pairUi();
    await ui.settle();
    expect(ui.editor()).toMatchObject({
      repoUrl: "https://example.com/org/repo.git",
      defaultBranch: "main",
    });
    expect(ui.editor().fileLinks).toBeUndefined();
    ui.branch().onChange?.("develop");
    await ui.settle();
    expect(fakes.update.mock.calls).toEqual([[{ ...scope, baseBranch: "develop" }]]);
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

describe("scoped repository reads", () => {
  const pair = { remoteId: "r-origin", baseBranch: "main" };
  const read = (error: Error | null, data?: object) => ({
    data,
    error,
    dataUpdatedAt: 1,
    errorUpdatedAt: 2,
  });

  it("reads access from an answer: a policy grants, a refusal denies, a timeout says nothing", () => {
    expect(repositoryAccessAnswer(read(null, { exists: true, ...pair }), pair)).toEqual({
      at: 1,
      granted: true,
      message: null,
    });
    expect(repositoryAccessAnswer(read(null, { exists: true, ...pair, remoteId: "x" }), pair)).toBe(
      null,
    );
    const signed = 'Branch "main" requires signed commits. unc cannot push to it.';
    expect(repositoryAccessAnswer(read(rpcError("BAD_REQUEST", signed)), pair)).toEqual({
      at: 2,
      granted: true,
      message: null,
    });
    expect(repositoryAccessAnswer(read(rpcError("FORBIDDEN", "No access")), pair)).toEqual({
      at: 2,
      granted: false,
      message: "No access",
    });
    expect(repositoryAccessAnswer(read(rpcError("TIMEOUT")), pair)).toBe(null);
    expect(repositoryAccessAnswer(read(rpcError("CONFLICT")), pair)).toBe(null);
  });

  it("retries transient failures only", () => {
    expect(retryRepositoryRead(0, rpcError("TIMEOUT"))).toBe(true);
    expect(retryRepositoryRead(0, new Error("Failed to fetch"))).toBe(true);
    expect(retryRepositoryRead(3, rpcError("TIMEOUT"))).toBe(false);
    for (const code of ["BAD_REQUEST", "FORBIDDEN", "NOT_FOUND", "PRECONDITION_FAILED", "CONFLICT"])
      expect(retryRepositoryRead(0, rpcError(code))).toBe(false);
  });
});
