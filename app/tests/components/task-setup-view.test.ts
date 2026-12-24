import { hashKey, QueryClient, QueryObserver } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import {
  createElement,
  isValidElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ValidationEffort } from "@/server/db/schema";
import type { AgentConfig } from "@/server/db/json-types";
import type { TaskSetupFieldUpdate } from "@/lib/task-setup-edits";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { taskEntityFixture, taskSnapshotEnvelope } from "../helpers/task-entity";
import { callChild, jsxNodes, jsxText } from "../helpers/shallow-component";

const harness = await vi.hoisted(async () => {
  const { shallowHooks } = await import("../helpers/shallow-hooks");
  return shallowHooks();
});
const fakes = vi.hoisted(() => ({
  openCommit: vi.fn(),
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
  fetchSetup: vi.fn<() => Promise<RepositorySetup>>(),
  actions: vi.fn<() => object>(),
  amend: vi.fn<(input: object) => Promise<object>>(),
  sshPush: vi.fn<(input: object) => void>(),
  publicKey: vi.fn<(input: object) => Promise<object>>(),
  seal: vi.fn<(bind: object) => void | Promise<void>>(),
}));
/** The task the route names; the setup view is always mounted on `scope`. */
const route = vi.hoisted(() => ({ projectId: "project", taskId: "task" }));
/** What the viewer may do on the task. */
const access = vi.hoisted(() => ({ canEditSettings: true }));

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
  useRouteEntities: () => ({ ...route, accountSlug: "account", projectSlug: "project" }),
}));
vi.mock("@/lib/kbs-account-key", async (original) => ({
  ...(await original<typeof import("@/lib/kbs-account-key")>()),
  getVerifiedSealingKey: () => Promise.resolve({ publicKey: "public-key", kid: "kid" }),
}));
vi.mock("@/lib/sealed-secret", async (original) => ({
  ...(await original<typeof import("@/lib/sealed-secret")>()),
  sealSecret: (_publicKey: string, kid: string, _plaintext: string, bind: object) => {
    return Promise.resolve(fakes.seal(bind)).then(() => ({
      v: 2,
      bind,
      kid,
      enc: "enc",
      ct: "ct",
    }));
  },
}));
vi.mock("@/contexts/sidebar-scope", () => ({ usePendingArchives: () => ({}) }));
vi.mock("@/components/app-sidebar-left", () => ({ useTasksPaneArchiveTarget: () => vi.fn() }));
vi.mock("@/components/task-link", () => ({ useTaskNavigate: () => vi.fn(), TaskLink: vi.fn() }));
vi.mock("@/components/prose-input", () => ({
  ProseInput: () => null,
  useProseUploads: () => ({ pending: false, onFiles: vi.fn() }),
}));
vi.mock("@/hooks/use-task-entity-cache", () => ({
  useNormalizedTaskList: () => ({ data: [] }),
  useNormalizedTaskSnapshot: () => ({
    data:
      shownCard === undefined ? undefined : { task: { version: shownCard }, taskState: { phase } },
  }),
}));
vi.mock("@/hooks/use-task-heavy-slices", () => ({
  useTaskHeavySlices: () => ({
    repository: sidebarRepository,

    data: {
      artifacts: sidebarArtifacts,
      prEventStatuses: {},
      task,
      workflowList: workflows,
      taskState: { phase, availableActions: [] },
      validationOutlook: {},
      hasValidator: true,
      agents: [],
      replacementStart,
      goalChildCoordinatorConfig,
      taskChildren: [],
    },
    slices: shownCard === undefined ? {} : { taskMeta: {}, projectSetup: {} },
  }),
}));
vi.mock("@/hooks/use-task-detail-readiness", () => ({
  useTaskDetailReadiness: () => ({
    canEditSettings: access.canEditSettings,
    canEditTitle: true,
    canControlAgents: true,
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
vi.mock("@/contexts/diff-drawer", () => ({
  useDiffDrawerContext: () => ({ openCommit: fakes.openCommit }),
}));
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
          actions: { getData: () => fakes.actions() },
          snapshot: { invalidate, getData: () => queryClient.getQueryData(snapshotKey) },
          taskMetaSlice: { invalidate, getData: () => queryClient.getQueryData(metaKey) },
          repositorySetup: {
            fetch: () => readSetup(),
            cancel: () => queryClient.cancelQueries({ queryKey: setupKey, exact: true }),
            invalidate: () => readSetupAgain(),
            getData: () => repo.cached,
          },
        },
        account: { publicKey: { fetch: (input: object) => fakes.publicKey(input) } },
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
            errorUpdatedAt: repo.errorAt,
            fetchStatus: repo.fetching ? "fetching" : "idle",
          }),
        },
        amendGoalBase: {
          useMutation: () => ({ mutateAsync: fakes.amend, reset: vi.fn(), error: null }),
        },
        goalBacklog: emptyQuery,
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
        gitPushWithSshKey: {
          useMutation: () => ({ isPending: false, mutate: fakes.sshPush }),
        },
      },
      search: { everything: { _def: () => ({ path: ["search", "everything"] }) } },
      // No branch check: a component that asked for one would throw.
      project: {
        get: {
          useQuery: () => ({
            data:
              projectSummary === "missing"
                ? undefined
                : {
                    accountId: "account",
                    repoUrl:
                      projectSummary === "no-url" ? null : "https://example.com/org/repo.git",
                    connection: { ready: projectReady },
                    defaultBranch: "main",
                  },
          }),
        },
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

import {
  AppSidebarRight,
  ArtifactRow,
  GoalModeSections,
  SidebarCommitRows,
  type SidebarArtifact,
} from "@/components/app-sidebar-right";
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
import { TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { StatusMarkDot } from "@/components/status-mark-dot";
import { ValidationEffortControl } from "@/components/validation-effort-control";
import { useTaskWorkerOverrides } from "@/hooks/use-task-worker-overrides";
import { SetupTextWriter, setupTextWritesSettled } from "@/lib/task-setup-edits";
import {
  REPOSITORY_CHANGED,
  REPOSITORY_NOT_READY,
  REPOSITORY_UNAVAILABLE,
  REPOSITORY_UNVERIFIED,
  repositoryDataOutcome,
  repositoryFileUrl,
  repositoryErrorOutcome,
  retryRepositoryRead,
  type RepositoryPairDraft,
  type RepositoryReadScope,
  type RepositorySetup,
} from "@/lib/task-repository-pair";
import type { useTaskHeavySlices } from "@/hooks/use-task-heavy-slices";
import { bumpRepositorySignal } from "@/lib/repository-signal-generation";
import { repositoryReadWitness } from "@/lib/repository-read-witness";
import { RepositoryTreeBudget } from "@/lib/repository-tree-budget";
import { repositoryAccessKey, repositoryAccessLedger } from "@/lib/repository-access-ledger";
import { resetClientCacheGeneration } from "@/lib/client-cache/generation";

const scope = { projectId: "project", taskId: "task" };
const snapshotKey = getQueryKey(trpc.task.snapshot, scope, "query");
const metaKey = getQueryKey(trpc.task.taskMetaSlice, scope, "query");
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, gcTime: Infinity } },
});
// As the app's providers do: every scoped read is seen from the first one.
vi.stubGlobal("window", {});
repositoryAccessLedger(queryClient);
repositoryReadWitness(queryClient);
vi.unstubAllGlobals();
const setupKey = [["task", "repositorySetup"], { input: scope, type: "query" }];
/**
 * A setup read through the query cache: it joins a read in flight, and a
 * cancel resolves it with the cached answer. The mounted setup query shows
 * `repo.cached`.
 */
function readSetup() {
  return queryClient.query({ queryKey: setupKey, queryFn: () => fakes.fetchSetup(), staleTime: 0 });
}
/** The mounted setup query answered `repo.cached` just now. */
function confirmSetupNow() {
  queryClient.setQueryData(setupKey, repo.cached);
  const cache = queryClient.getQueryCache();
  const query = cache.build(queryClient, { queryKey: setupKey });
  cache.notify({ type: "updated", query, action: { type: "fetch" } });
  cache.notify({
    type: "updated",
    query,
    action: { type: "success", data: repo.cached, manual: false },
  });
}
/** The query key tRPC gives a file tree read. */
function treeKey(input: object) {
  return [["project", "listRepoFiles"], { input, type: "query" }];
}
/** One file tree read through the query cache, held until it is answered. */
function heldTree(input: object) {
  const answer = Promise.withResolvers<object>();
  const done = queryClient
    .query({ queryKey: treeKey(input), queryFn: () => answer.promise })
    .catch(() => undefined);
  return {
    resolve: async (data: object) => {
      answer.resolve(data);
      await done;
    },
    fail: async (code: string, message?: string) => {
      answer.reject(rpcError(code, message));
      await done;
    },
  };
}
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
  status: "connected" as "connected" | "disconnected" | "idle" | "queued",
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
type SidebarRepository = Omit<
  NonNullable<ReturnType<typeof useTaskHeavySlices>["repository"]>,
  "forgeRepoId"
> & { forgeRepoId: string | null };
const pinnedRepository = {
  bound: true,
  remoteId: "r-origin",
  webUrl: "https://github.com/o/r",
  remoteDefaultBranch: "main",
  repoUrl: "https://github.com/o/r",
  gitProvider: "github",
  defaultBranch: "main",
  forgeRepoId: "7",
} satisfies SidebarRepository;
let sidebarRepository: SidebarRepository | null = pinnedRepository;
let sidebarArtifacts: SidebarArtifact[] = [];
let replacementStart: { branch: string; headSha: string } | null = null;
let goalChildCoordinatorConfig: AgentConfig | null = null;
let loadedWorkflows = workflows;
let uploads: string[] = [];
/** The runtimes the viewer can use; undefined until the list loads. */
let runtimes: (typeof runtime)[] | undefined = [runtime];
let projectReady = true;
/** The project summary: complete, without a scalar repository URL, or not loaded. */
let projectSummary: "full" | "no-url" | "missing" = "full";
/** The card revision the page's task snapshot shows; none by default. */
let shownCard: number | undefined;

const originRemote = {
  id: "r-origin",
  name: "origin",
  defaultBranch: "main",
  isDefault: true,
  ready: true,
  problem: null,
  webUrl: "https://github.com/org/repo",
};
const anotherRemote = {
  id: "r-another",
  name: "another",
  defaultBranch: "trunk",
  isDefault: false,
  ready: true,
  problem: null,
  webUrl: "https://github.com/org/another",
};
function taskIdentity() {
  const { kind, deliveryCode, workflowId } = task;
  return { kind, deliveryCode, workflowId };
}
const scratchSetup: RepositorySetup = {
  identity: taskIdentity(),
  cardChangeSeq: 1,
  remoteId: null,
  baseBranch: null,
  local: false,
  fixed: false,
  remotes: [],
  baseProvision: null,
};
const convertedSetup: RepositorySetup = {
  identity: { ...taskIdentity(), deliveryCode: "required" },
  cardChangeSeq: 5,
  remoteId: originRemote.id,
  baseBranch: "main",
  local: false,
  fixed: false,
  remotes: [originRemote, anotherRemote],
  baseProvision: null,
};
/** The task's repository setup as the server has it and as the query cache shows it. */
const repo = {
  server: scratchSetup,
  cached: scratchSetup as RepositorySetup | undefined,
  /** The last refetch failed; the cache keeps its previous answer. */
  failed: false,
  /** When the mounted setup query last failed. */
  errorAt: 0,
  /** A read is in flight. */
  fetching: false,
  updatedAt: 1,
};
function serveSetup() {
  repo.cached = structuredClone(repo.server);
  repo.failed = false;
  repo.updatedAt += 1;
  return Promise.resolve(repo.cached);
}
function readSetupAgain() {
  return readSetup().then(
    () => undefined,
    () => undefined,
  );
}
/** The mounted setup query's refetch fails; it keeps its previous answer. */
function failSetupRead() {
  repo.failed = true;
  repo.errorAt += 1;
}
/** The mounted setup query reads the setup again, successfully. */
function recoverSetupRead() {
  repo.failed = false;
  repo.updatedAt += 1;
  confirmSetupNow();
}
/** A repository signal, and the realtime reset reading the mounted setup again. */
function signalRepository() {
  bumpRepositorySignal(scope.projectId);
  return readSetupAgain();
}
function rpcError(code: string, message = code) {
  return Object.assign(new Error(message), { data: { code } });
}
function serveRepository(setup: RepositorySetup) {
  repo.server = { ...setup, identity: taskIdentity() };
  repo.cached = repo.server;
  confirmSetupNow();
  const taskUpdate = fakes.update.getMockImplementation();
  fakes.update.mockImplementation(
    (input: {
      baseBranch?: string;
      expectedCardChangeSeq?: number;
      remoteId?: string;
      brief?: string;
    }) => {
      if (input.expectedCardChangeSeq === undefined)
        return taskUpdate?.(input) as Promise<void> | undefined;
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
    (
      input: KindWrite & {
        expectedCardChangeSeq?: number;
        remoteId?: string;
        baseBranch?: string;
      },
    ) => {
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
                : (input.remoteId ?? remote?.id ?? null),
          baseBranch:
            input.deliverable === "answer"
              ? null
              : keeps
                ? server.baseBranch
                : (input.baseBranch ?? remote?.defaultBranch ?? null),
        };
      }
      applyKindWrite(input);
      repo.server = { ...repo.server, identity: taskIdentity() };
      return Promise.resolve();
    },
  );
}
const viewerMember = { userId: "u-viewer", name: "Viola", image: null };
const peerMember = { userId: "u-peer", name: "Ada", image: null };
let accountMembers = [viewerMember, peerMember];

beforeEach(() => {
  vi.useFakeTimers();
  entityCache = new TaskEntityCache();
  phase = "setup";
  Object.assign(route, scope);
  access.canEditSettings = true;
  task = { ...initial, workerAgentOverrides: {} };
  sidebarRepository = pinnedRepository;
  sidebarArtifacts = [];
  replacementStart = null;
  goalChildCoordinatorConfig = null;
  loadedWorkflows = workflows;
  uploads = [];
  runtimes = [runtime];
  projectReady = true;
  projectSummary = "full";
  shownCard = undefined;
  repo.server = { ...scratchSetup, identity: taskIdentity() };
  repo.cached = repo.server;
  repo.failed = false;
  repo.errorAt = 0;
  repo.fetching = false;
  repo.updatedAt = 1;
  fakes.fetchSetup.mockImplementation(serveSetup);
  confirmSetupNow();
  fakes.actions.mockImplementation(() => ({ availableActions: [startAction] }));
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
    repo.server = { ...repo.server, identity: taskIdentity() };
    return Promise.resolve();
  });
  serveRepository(repo.server);
  fakes.confirm.mockResolvedValue(undefined);
});
afterEach(() => {
  harness.dispose();
  queryClient.clear();
  // A sign-out's reset: the access ledger forgets every pair.
  resetClientCacheGeneration();
  vi.unstubAllGlobals();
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
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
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

/** The element the setup line's Retry renders as, and a press hands its handler. */
const retryButton: HTMLElement = { focus: vi.fn() } as never;

function mountedSetup(withRemote = false) {
  if (withRemote) {
    const pinned = task.deliveryCode === "required";
    const local = task.goalTaskId !== null;
    serveRepository({
      ...scratchSetup,
      remotes: [originRemote],
      remoteId: pinned ? originRemote.id : null,
      baseBranch: pinned ? (task.baseBranch ?? originRemote.defaultBranch) : null,
      fixed: local,
      local,
    });
  }
  const frame = harness.mount();
  // Retry mounts and unmounts with its line: its effect hands focus on as the
  // line goes.
  let retry: ReturnType<typeof harness.mount> | null = null;
  const syncRetry = (tree: ReactNode) => {
    const node = jsxNodes<ElementProps>(tree).find(
      ({ type }) => typeof type === "function" && type.name === "BaseBranchRetry",
    );
    if (!node) {
      retry?.unmount();
      retry = null;
      return;
    }
    retry ??= harness.mount();
    retry(() => {
      const button = callChild(node) as ReactElement<{ ref?: { current: object | null } }>;
      if (button.props.ref) button.props.ref.current = retryButton;
      return button;
    });
  };
  const view = () => {
    const tree = frame(() => callChild(TaskSetupView(scope)));
    syncRetry(tree);
    return tree;
  };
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
  const save = fakes.setTaskKind.getMockImplementation();
  fakes.setTaskKind.mockImplementationOnce(async (input: KindWrite) => {
    await write.promise;
    await save?.(input);
  });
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
      expectedCardChangeSeq: repo.server.cardChangeSeq,
    },
    "Starting…",
  );
}

describe("TaskSetupView write barrier", () => {
  it.each([true, false])(
    "waits for Type before dispatching Goal and Go (Type accepted: %s)",
    async (accepted) => {
      const ui = mountedSetup(true);
      const type = holdType();
      ui.type().onValueChange?.(["code"]);
      await ui.advance();
      expect(fakes.setTaskKind).toHaveBeenCalledExactlyOnceWith({
        ...kindWrite("code")[0],
        expectedCardChangeSeq: 1,
        remoteId: originRemote.id,
        baseBranch: "main",
      });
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
      expect(fakes.setTaskKind).toHaveBeenLastCalledWith({
        ...kindWrite("code", "goal", "goal")[0],
        expectedCardChangeSeq: accepted ? 2 : 1,
        ...(!accepted ? { remoteId: originRemote.id, baseBranch: "main" } : {}),
      });
      expect(ui.type().value).toEqual(["code"]);
      if (accepted) expectStart(alternative);
      else {
        // A write refused while Go waited stops that Go.
        expect(fakes.enqueue).not.toHaveBeenCalled();
        expect(fakes.errorToast).toHaveBeenCalledWith("Type refused");
      }
    },
  );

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
    const ui = mountedSetup(true);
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
    repo.server = {
      ...repo.server,
      identity: taskIdentity(),
      cardChangeSeq: 2,
      remoteId: originRemote.id,
      baseBranch: "main",
    };
    await signalRepository();
    await ui.advance();

    expect(queryClient.getQueryData(snapshotKey)).toBe(envelope);
    expect(ui.type().value).toEqual(["code"]);
    expect(ui.branch().value).toBe("main");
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
    expect(fakes.setTaskKind).toHaveBeenCalledExactlyOnceWith({
      ...kindWrite("answer", "B")[0],
      expectedCardChangeSeq: 1,
    });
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
      const ui = mountedSetup(true);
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

  it("waits for the runtime render matching the acknowledged owner before Go", async () => {
    runtimes = [
      { ...runtime, assigneeUserId: "u-viewer" },
      { ...runtime, id: "shared" },
    ];
    const write = Promise.withResolvers<undefined>();
    fakes.setOwner.mockReturnValueOnce(write.promise);
    const ui = mountedSetup();
    ui.find(({ type }) => type === TaskOwnerSelect).props.onChange?.("u-peer");
    ui.go();
    await ui.advance();
    expect(fakes.setOwner).toHaveBeenCalledExactlyOnceWith({ ...scope, userId: "u-peer" });
    expect(fakes.enqueue).not.toHaveBeenCalled();

    // Let the queue settle without publishing another render to the barrier.
    write.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes.enqueue).not.toHaveBeenCalled();
    await ui.advance();
    expect(fakes.enqueue).toHaveBeenCalledExactlyOnceWith(
      "startTask",
      expect.objectContaining({ runtimeId: "shared" }),
      "Starting…",
    );
  });

  it("explains a runtime pin the viewer cannot use and refuses Go", () => {
    task = { ...task, runtimeId: "elsewhere" };
    const ui = mountedSetup();
    expect(ui.pick("task-setup-primary").disabled).toBe(true);
    expect(ui.pick("task-setup-runtime-notice").children).toBe(
      "Pinned to a runtime you can't use. A member assigned to that runtime must start this task.",
    );
  });

  it("shows no runtime line for a connected runtime or while the list loads", () => {
    const line = (ui: ReturnType<typeof mountedSetup>) =>
      jsxNodes<ElementProps>(ui.find(() => true)).find(
        ({ props }) => props["data-testid"] === "task-setup-runtime-notice",
      );
    expect(line(mountedSetup())).toBeUndefined();
    harness.dispose();
    runtimes = undefined;
    expect(line(mountedSetup())).toBeUndefined();
  });

  it.each([
    ["idle", "Runtime is idle. The task starts when it wakes.", true],
    ["queued", "Runtime is queued. The task starts when capacity frees up.", true],
    ["disconnected", "Runtime offline. Connect the selected runtime to run this task.", false],
    [null, "No runtime available. Connect a runtime to run this task.", false],
  ] as const)(
    "says beside the picker and on Go why it waits or cannot run (runtime: %s)",
    async (status, text, starts) => {
      runtimes = status ? [{ ...runtime, socketConnected: false, status }] : [];
      task = { ...task, deliveryCode: "required", baseBranch: "main" };
      const ui = mountedSetup(true);
      await ui.advance();
      const line = ui.pick("task-setup-runtime-notice");
      expect(line.children).toBe(text);
      expect(line.className).toContain(starts ? "text-t3" : "text-[var(--tone-error)]");
      expect(ui.find(({ type }) => type === TooltipContent).props.children).toBe(text);
      expect(
        jsxNodes<ElementProps>(ui.find(() => true)).some(
          ({ type }) => typeof type === "function" && type.name === "BaseBranchRetry",
        ),
      ).toBe(false);
      expect(ui.pick("task-setup-primary").disabled).toBe(!starts);
      if (!starts) return;
      ui.go();
      await ui.advance();
      expectStart(basic);
    },
  );

  it("keeps a goal child's inherited branch read-only and starts from it", async () => {
    task = {
      ...task,
      deliveryCode: "required",
      baseBranch: "goal-branch",
      goalTaskId: "goal-task",
      runtimeId: "runtime",
    };
    const ui = mountedSetup(true);
    await ui.advance();
    expect(ui.branch().disabled).toBe(true);
    ui.find(({ props }) => props.children === "From the goal");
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
    const ui = mountedSetup(true);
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
    const ui = mountedSetup(true);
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
    expect(fakes.setTaskKind).toHaveBeenCalledExactlyOnceWith({
      ...kindWrite("answer", "C", "collab")[0],
      expectedCardChangeSeq: 1,
    });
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
      [{ ...kindWrite("answer", "C", "collab")[0], expectedCardChangeSeq: 1 }],
      [{ ...kindWrite("answer", "B")[0], expectedCardChangeSeq: 2 }],
    ]);
    expect(ui.type().value).toEqual(["answer"]);
    for (const node of jsxNodes<ElementProps>(ui.find(({ type }) => type === WorkflowSelect))) {
      expect(node.props.disabled).toBeFalsy();
    }
  });

  it("renders the workflow, runtime, and base branch in font-mono text-13", () => {
    task = { ...task, deliveryCode: "required" };
    runtimes = [runtime, { ...runtime, id: "another-runtime" }];
    const ui = mountedSetup(true);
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
    onOpen: () => void;
    onChange: (next: RepositoryPairDraft) => void;
    /** `explicit` is Enter; leaving the group is not. */
    onCommit: (explicit: boolean) => void;
    onCancel: () => void;
  }
  interface RetryProps {
    pending: boolean;
    onRetry: (button: HTMLElement) => Promise<void>;
  }
  interface EditorProps {
    repoUrl?: string;
    repoFiles?: {
      scope: RepositoryReadScope;
      pair: { remoteId: string; baseBranch: string };
    };
    fileLinks?: { webUrl: string; ref: string } | "inert";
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
    const message = () => {
      const line = jsxNodes<ElementProps>(ui.find(() => true)).find(
        ({ props }) => props["data-testid"] === "task-setup-base-branch-error",
      );
      return line ? jsxText(line) : null;
    };
    const editor = () => ui.brief() as ElementProps & EditorProps;
    const settle = async () => {
      await ui.advance();
      await vi.advanceTimersByTimeAsync(400);
      await ui.advance();
    };
    const choose = async (next: RepositoryPairDraft) => {
      pair().onOpen();
      pair().onChange(next);
      await settle();
    };
    /** Enter in the open group. */
    const commit = async () => {
      pair().onCommit(true);
      await settle();
    };
    /** Focus leaves the open group. */
    const leave = async () => {
      pair().onCommit(false);
      await settle();
    };
    const goDisabled = () => ui.pick("task-setup-primary").disabled === true;
    const retry = () => {
      const node = jsxNodes<ElementProps>(ui.find(() => true)).find(
        ({ type }) => typeof type === "function" && type.name === "BaseBranchRetry",
      );
      return node ? (node.props as never as RetryProps) : null;
    };
    /** Press the setup line's Retry; resolves once its read settled. */
    const pressRetry = () => {
      const control = retry();
      if (!control) throw new Error("Expected Retry");
      return control.onRetry(retryButton);
    };
    // Where focus is, for a Retry handing it back; and what the Base branch
    // control receives.
    const focus = { activeElement: null as object | null, baseBranch: { focus: vi.fn() } };
    vi.stubGlobal("document", focus);
    const baseRow = () => {
      const { ref }: { ref: { current: object | null } } = ui.find(
        ({ props }) => props.className?.includes("sm:flex-row-reverse") ?? false,
      ).props as never;
      ref.current = { querySelector: () => focus.baseBranch };
    };
    return {
      ...ui,
      pairNodes,
      pair,
      message,
      editor,
      settle,
      choose,
      commit,
      leave,
      goDisabled,
      retry,
      pressRetry,
      focus,
      baseRow,
    };
  }

  const pairWrite = (baseBranch: string, expectedCardChangeSeq: number, remoteId?: string) => [
    { ...scope, baseBranch, expectedCardChangeSeq, remoteId: remoteId ?? "r-origin" },
  ];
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
    expectStart(basic);
  });

  it("takes the picked remote's default, resolves blank branches to it and keeps slashes", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "main" });

    await ui.choose({ remoteId: "r-another", branch: "trunk" });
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

  it("writes once per settled pair and reads only the settled pair's tree", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    ui.pair().onOpen();
    for (const branch of ["r", "re", "release/next"]) {
      ui.pair().onChange({ remoteId: "r-another", branch });
      await ui.advance();
      expect(ui.editor()).toMatchObject({ repoFiles: null });
    }
    await vi.advanceTimersByTimeAsync(400);
    await ui.advance();
    expect(ui.editor()).toMatchObject({
      repoFiles: { pair: { remoteId: "r-another", baseBranch: "release/next" } },
    });
    await ui.commit();
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([pairWrite("release/next", 5, "r-another")]);
  });

  it("discards an Escaped pair after the debounce", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    ui.pair().onOpen();
    ui.pair().onChange({ remoteId: "r-another", branch: "release/next" });
    await ui.advance();
    await vi.advanceTimersByTimeAsync(400);
    await ui.advance();
    ui.pair().onCancel();
    await ui.settle();
    expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "main" });
    ui.go();
    await ui.settle();
    expect(fakes.update).not.toHaveBeenCalled();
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
    await ui.choose({ remoteId: "r-another", branch: "trunk" });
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
    await ui.choose({ remoteId: "r-another", branch: "trunk" });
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
    await ui.choose({ remoteId: "r-another", branch: "trunk" });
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
    expectStart(basic);
  });

  it("stops Go on a failed save, and starts once the pair is restored to the saved one", async () => {
    serveRepository(convertedSetup);
    fakes.update.mockImplementationOnce(() => Promise.reject(new Error("Branch refused")));
    const ui = pairUi();
    await ui.settle();
    await ui.choose({ remoteId: "r-another", branch: "trunk" });
    ui.go();
    await ui.settle();
    expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith("Branch refused");
    expect(fakes.enqueue).not.toHaveBeenCalled();
    await ui.choose({ remoteId: "r-origin", branch: "main" });
    ui.go();
    await ui.settle();
    expectStart(basic);
    expect(fakes.update).toHaveBeenCalledOnce();
  });

  it("after Other → Code is read back, a base committed at once sends the refetched revision", async () => {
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
      [
        {
          ...kindWrite("code")[0],
          remoteId: "r-origin",
          baseBranch: "main",
          expectedCardChangeSeq: 5,
        },
      ],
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
    await ui.choose({ remoteId: "r-another", branch: "trunk" });
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([pairWrite("trunk", 6, "r-another")]);
    expect(repo.server).toMatchObject({ remoteId: "r-another", baseBranch: "trunk" });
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
    await ui.choose({ remoteId: "r-another", branch: "trunk" });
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

  it("checks the Type returned by Go's setup read even for a null pair against a competing Collab", async () => {
    task = { ...task, deliveryCode: "not_required", baseBranch: null };
    serveRepository({ ...convertedSetup, remoteId: null, baseBranch: null });
    const ui = pairUi();
    await ui.settle();
    const release = Promise.withResolvers<undefined>();
    fakes.fetchSetup.mockImplementationOnce(async () => {
      await release.promise;
      return serveSetup();
    });
    ui.go();
    await ui.advance();
    expect(fakes.fetchSetup).toHaveBeenCalledOnce();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    // Another tab advances the card before the read, without a metadata update here.
    repo.server = {
      ...repo.server,
      cardChangeSeq: 6,
      identity: { ...taskIdentity(), kind: "collab", workflowId: "C" },
    };
    release.resolve(undefined);
    await ui.settle();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    expect(fakes.errorToast).toHaveBeenCalledWith(
      "Task type or workflow changed; reload and retry.",
    );
  });

  it.each(["before dispatch", "unchanged"])(
    "binds workflow to the displayed Code predecessor (%s)",
    async (when) => {
      serveRepository({ ...convertedSetup, baseBranch: "develop" });
      await observeTaskMeta();
      const ui = pairUi();
      await ui.settle();
      const held = Promise.withResolvers<undefined>();
      if (when === "before dispatch") {
        fakes.setApproval.mockImplementationOnce(() => held.promise);
        ui.approval().onCheckedChange?.(true);
        await ui.settle();
        expect(fakes.setApproval).toHaveBeenCalledOnce();
      } else {
        fakes.fetchSetup.mockImplementationOnce(async () => {
          await held.promise;
          return serveSetup();
        });
      }
      ui.workflow().onSelectWorkflow?.("B");
      await ui.settle();
      expect(fakes.fetchSetup).toHaveBeenCalledTimes(when === "before dispatch" ? 0 : 1);
      if (when !== "unchanged") {
        repo.server = {
          ...repo.server,
          cardChangeSeq: 6,
          remoteId: null,
          baseBranch: null,
          identity: { ...taskIdentity(), deliveryCode: "not_required" },
        };
        if (when === "before dispatch") {
          task = { ...task, deliveryCode: "not_required", baseBranch: null };
          queryClient.setQueryData(metaKey, { task });
          await serveSetup();
          await ui.settle();
        }
      }
      held.resolve(undefined);
      await ui.settle();
      if (when === "unchanged") {
        expect(fakes.setTaskKind).toHaveBeenCalledOnce();
        expect(repo.server).toMatchObject({
          remoteId: "r-origin",
          baseBranch: "develop",
          identity: { workflowId: "B" },
        });
      } else {
        expect(fakes.setTaskKind).not.toHaveBeenCalled();
        expect(fakes.errorToast).toHaveBeenCalledWith(
          "Task type or workflow changed; reload and retry.",
        );
        expect(repo.server).toMatchObject({
          remoteId: null,
          baseBranch: null,
          identity: { deliveryCode: "not_required" },
        });
      }
    },
  );

  it.each(["competing pin", "local Other in flight"])(
    "keeps the predecessor across a workflow refinement of pending Other (%s)",
    async (scenario) => {
      serveRepository({ ...convertedSetup, baseBranch: "develop" });
      await observeTaskMeta();
      const ui = pairUi();
      await ui.settle();
      expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "develop" });
      const held = Promise.withResolvers<undefined>();
      const local = scenario === "local Other in flight";
      if (local) {
        const save = fakes.setTaskKind.getMockImplementation();
        fakes.setTaskKind.mockImplementationOnce(async (input: KindWrite) => {
          await held.promise;
          await save?.(input);
        });
      } else {
        fakes.setApproval.mockImplementationOnce(() => held.promise);
        ui.approval().onCheckedChange?.(true);
        await ui.settle();
        expect(fakes.setApproval).toHaveBeenCalledOnce();
      }
      ui.type().onValueChange?.(["answer"]);
      await ui.settle();
      expect(ui.type().value).toEqual(["answer"]);
      expect(ui.pairNodes()).toEqual([]);
      if (scenario === "competing pin") {
        repo.server = {
          ...repo.server,
          cardChangeSeq: 6,
          remoteId: "r-another",
          baseBranch: "main",
        };
        await serveSetup();
        await ui.settle();
      }
      expect(ui.pairNodes()).toEqual([]);
      ui.workflow().onSelectWorkflow?.("B");
      await ui.settle();
      expect(ui.pairNodes()).toEqual([]);
      expect(fakes.setTaskKind).toHaveBeenCalledTimes(local ? 1 : 0);
      if (scenario === "competing pin") {
        ui.go();
        await ui.settle();
      }
      held.resolve(undefined);
      await ui.settle();
      if (scenario === "competing pin") {
        expect(fakes.setTaskKind).not.toHaveBeenCalled();
        expect(fakes.errorToast).toHaveBeenCalledWith(REPOSITORY_CHANGED);
        expect(fakes.update).not.toHaveBeenCalled();
        expect(fakes.enqueue).not.toHaveBeenCalled();
        expect(repo.server).toMatchObject({
          remoteId: "r-another",
          baseBranch: "main",
          identity: { deliveryCode: "required" },
        });
      } else {
        expect(fakes.setTaskKind).toHaveBeenCalledTimes(local ? 2 : 1);
        expect(fakes.setTaskKind).toHaveBeenLastCalledWith({
          ...kindWrite("answer")[0],
          workflowId: "B",
          expectedCardChangeSeq: local ? 6 : 5,
        });
        expect(repo.server).toMatchObject({
          remoteId: null,
          baseBranch: null,
          identity: { workflowId: "B", deliveryCode: "not_required" },
        });
      }
    },
  );

  it("uses the visible replacement pin for a fresh explicit Type choice", async () => {
    serveRepository({ ...convertedSetup, baseBranch: "develop" });
    await observeTaskMeta();
    const ui = pairUi();
    await ui.settle();
    const held = Promise.withResolvers<undefined>();
    fakes.setApproval.mockImplementationOnce(() => held.promise);
    ui.approval().onCheckedChange?.(true);
    await ui.settle();
    expect(fakes.setApproval).toHaveBeenCalledOnce();
    ui.workflow().onSelectWorkflow?.("B");
    await ui.settle();
    expect(ui.type().value).toEqual(["code"]);
    expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "develop" });
    repo.server = { ...repo.server, cardChangeSeq: 6, remoteId: "r-another", baseBranch: "main" };
    await serveSetup();
    await ui.settle();
    expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "main" });
    ui.type().onValueChange?.(["answer"]);
    await ui.settle();
    expect(ui.pairNodes()).toEqual([]);
    expect(fakes.setTaskKind).not.toHaveBeenCalled();
    held.resolve(undefined);
    await ui.settle();
    expect(fakes.errorToast).not.toHaveBeenCalledWith(REPOSITORY_CHANGED);
    expect(fakes.setTaskKind).toHaveBeenCalledExactlyOnceWith({
      ...kindWrite("answer")[0],
      workflowId: "B",
      expectedCardChangeSeq: 6,
    });
  });

  it.each(["refused", "accepted then replaced"])(
    "binds Other to the displayed draft across a held blur save (%s)",
    async (scenario) => {
      serveRepository({ ...convertedSetup, baseBranch: "develop" });
      await observeTaskMeta();
      const ui = pairUi();
      await ui.settle();
      const draft = { remoteId: "r-origin", branch: "typed-feature" };
      await ui.choose(draft);
      expect(ui.pair().value).toEqual(draft);
      const replacePin = () => {
        repo.server = {
          ...repo.server,
          cardChangeSeq: repo.server.cardChangeSeq + 1,
          remoteId: "r-another",
          baseBranch: "main",
        };
      };
      expect(ui.pair().value).toEqual(draft);
      const blurRead = Promise.withResolvers<undefined>();
      fakes.fetchSetup.mockImplementationOnce(async () => {
        await blurRead.promise;
        return serveSetup();
      });
      if (scenario === "refused") {
        fakes.update.mockImplementationOnce(() => Promise.reject(new Error("Branch refused")));
      } else {
        const save = fakes.update.getMockImplementation();
        fakes.update.mockImplementationOnce(async (input: object) => {
          await save?.(input);
          replacePin();
        });
      }
      await ui.leave();
      expect(fakes.fetchSetup).toHaveBeenCalledOnce();
      expect(ui.pair().value).toEqual(draft);
      ui.type().onValueChange?.(["answer"]);
      await ui.settle();
      expect(fakes.setTaskKind).not.toHaveBeenCalled();
      ui.go();
      await ui.settle();
      blurRead.resolve(undefined);
      await ui.settle();
      expect(fakes.enqueue).not.toHaveBeenCalled();
      expect(fakes.update.mock.calls).toEqual([pairWrite(draft.branch, 5)]);
      if (scenario === "accepted then replaced") {
        expect(fakes.setTaskKind).not.toHaveBeenCalled();
        expect(repo.server).toMatchObject({
          remoteId: "r-another",
          baseBranch: "main",
          identity: { deliveryCode: "required" },
        });
      } else {
        expect(fakes.setTaskKind).toHaveBeenCalledExactlyOnceWith({
          ...kindWrite("answer")[0],
          expectedCardChangeSeq: 5,
        });
        expect(repo.server).toMatchObject({ remoteId: null, baseBranch: null });
      }
    },
  );

  it("lets a queued Other clear this editor's acknowledged replacement pin", async () => {
    serveRepository({ ...convertedSetup, baseBranch: "develop" });
    const ui = pairUi();
    await ui.settle();
    const held = Promise.withResolvers<undefined>();
    const update = fakes.update.getMockImplementation();
    fakes.update.mockImplementationOnce(async (input: object) => {
      await held.promise;
      return update?.(input) as Promise<void> | undefined;
    });
    await ui.choose({ remoteId: "r-another", branch: "main" });
    await ui.commit();
    expect(fakes.update).toHaveBeenCalledOnce();
    ui.type().onValueChange?.(["answer"]);
    await ui.settle();
    expect(fakes.setTaskKind).not.toHaveBeenCalled();
    held.resolve(undefined);
    await ui.settle();
    expect(fakes.setTaskKind).toHaveBeenCalledExactlyOnceWith({
      ...kindWrite("answer")[0],
      expectedCardChangeSeq: 6,
    });
    expect(repo.server).toMatchObject({ remoteId: null, baseBranch: null });
  });

  it("does not clear another tab's replacement pin when choosing Other", async () => {
    serveRepository({ ...convertedSetup, baseBranch: "develop" });
    const ui = pairUi();
    await ui.settle();
    const held = Promise.withResolvers<undefined>();
    fakes.fetchSetup.mockImplementationOnce(async () => {
      await held.promise;
      return serveSetup();
    });
    ui.type().onValueChange?.(["answer"]);
    await ui.settle();
    expect(fakes.fetchSetup).toHaveBeenCalledOnce();
    repo.server = { ...repo.server, cardChangeSeq: 6, remoteId: "r-another", baseBranch: "main" };
    held.resolve(undefined);
    await ui.settle();
    expect(fakes.setTaskKind).not.toHaveBeenCalled();
    expect(fakes.errorToast).toHaveBeenCalledWith(REPOSITORY_CHANGED);
    expect(repo.server).toMatchObject({ remoteId: "r-another", baseBranch: "main" });
  });

  it("pins the Type preview even if Make Default overlaps its refresh", async () => {
    task = { ...task, deliveryCode: "not_required", baseBranch: null };
    serveRepository({ ...convertedSetup, remoteId: null, baseBranch: null });
    await observeTaskMeta();
    const ui = pairUi();
    await ui.settle();
    const held = Promise.withResolvers<undefined>();
    fakes.fetchSetup.mockImplementationOnce(async () => {
      await held.promise;
      return serveSetup();
    });
    ui.type().onValueChange?.(["code"]);
    await ui.settle();
    expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "main" });
    repo.server = {
      ...repo.server,
      remotes: repo.server.remotes.map((r) => ({ ...r, isDefault: !r.isDefault })),
    };
    held.resolve(undefined);
    await ui.settle();
    expect(fakes.setTaskKind).toHaveBeenCalledExactlyOnceWith({
      ...kindWrite("code")[0],
      remoteId: "r-origin",
      baseBranch: "main",
      expectedCardChangeSeq: 5,
    });
    expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "main" });
  });

  it("withholds the Type preview when Make Default signals before the Code choice", async () => {
    task = { ...task, deliveryCode: "not_required", baseBranch: null };
    serveRepository({ ...convertedSetup, remoteId: null, baseBranch: null });
    await observeTaskMeta();
    const ui = pairUi();
    await ui.settle();
    const refresh = Promise.withResolvers<undefined>();
    fakes.fetchSetup.mockImplementationOnce(async () => {
      await refresh.promise;
      return serveSetup();
    });
    repo.server = {
      ...repo.server,
      remotes: repo.server.remotes.map((r) => ({ ...r, isDefault: !r.isDefault })),
    };
    bumpRepositorySignal(scope.projectId);
    await ui.advance();
    expect(ui.pick("task-setup-deliverable-code").disabled).toBe(false);
    const write = Promise.withResolvers<undefined>();
    const save = fakes.setTaskKind.getMockImplementation();
    fakes.setTaskKind.mockImplementationOnce(async (input: KindWrite) => {
      await write.promise;
      await save?.(input);
    });
    ui.type().onValueChange?.(["code"]);
    await ui.settle();
    expect(fakes.setTaskKind).not.toHaveBeenCalled();
    expect(ui.pairNodes()).toEqual([]);
    expect(() => ui.branch()).toThrow("Expected setup element");
    refresh.resolve(undefined);
    await ui.settle();
    expect(fakes.setTaskKind).not.toHaveBeenCalled();
    expect(ui.type().value).toEqual(["answer"]);
    ui.type().onValueChange?.(["code"]);
    await ui.settle();
    expect(fakes.setTaskKind).toHaveBeenCalledExactlyOnceWith({
      ...kindWrite("code")[0],
      remoteId: "r-another",
      baseBranch: "trunk",
      expectedCardChangeSeq: 5,
    });
    // A further refresh cannot replace the preview of the explicit second choice.
    repo.server = { ...repo.server, remotes: convertedSetup.remotes };
    await signalRepository();
    await ui.settle();
    expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "trunk" });
    write.resolve(undefined);
    await ui.settle();
    expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "trunk" });
  });

  it("pins a cleared branch to the displayed default across a refresh", async () => {
    serveRepository({ ...convertedSetup, baseBranch: "develop" });
    const ui = pairUi();
    await ui.settle();
    await ui.choose({ remoteId: "r-origin", branch: "" });
    repo.server = {
      ...repo.server,
      remotes: repo.server.remotes.map((r) => ({ ...r, defaultBranch: "changed" })),
    };
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([pairWrite("main", 5, "r-origin")]);
    expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "main" });
  });

  it("refuses Code when the last remote is retired", async () => {
    task = { ...task, deliveryCode: "not_required", baseBranch: null };
    serveRepository({ ...convertedSetup, remoteId: null, baseBranch: null, remotes: [] });
    const ui = pairUi();
    await ui.settle();
    expect(ui.pick("task-setup-deliverable-code").disabled).toBe(true);
    ui.type().onValueChange?.(["code"]);
    await ui.settle();
    expect(fakes.setTaskKind).not.toHaveBeenCalled();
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

  it.each([true, false])(
    "withholds the pin when Code is reselected during Other (Other accepted: %s)",
    async (accepted) => {
      task = { ...task, baseBranch: "develop" };
      serveRepository({ ...convertedSetup, baseBranch: "develop" });
      await observeTaskMeta();
      const ui = pairUi();
      await ui.settle();
      expect(ui.pair().value).toEqual({ remoteId: "r-origin", branch: "develop" });
      const other = Promise.withResolvers<undefined>();
      const save = fakes.setTaskKind.getMockImplementation();
      fakes.setTaskKind.mockImplementationOnce(async (input: KindWrite) => {
        await other.promise;
        await save?.(input);
      });
      ui.type().onValueChange?.(["answer"]);
      await ui.settle();
      expect(ui.pick("task-setup-deliverable-code").disabled).toBe(false);
      ui.type().onValueChange?.(["code"]);
      await ui.settle();
      expect(ui.type().value).toEqual(["code"]);
      expect(fakes.setTaskKind).toHaveBeenCalledExactlyOnceWith({
        ...kindWrite("answer")[0],
        expectedCardChangeSeq: 5,
      });
      expect(ui.pairNodes()).toEqual([]);
      expect(() => ui.branch()).toThrow("Expected setup element");

      if (accepted) other.resolve(undefined);
      else other.reject(new Error("Other refused"));
      await ui.settle();
      expect(fakes.setTaskKind).toHaveBeenCalledTimes(2);
      expect(fakes.setTaskKind).toHaveBeenLastCalledWith({
        ...kindWrite("code")[0],
        expectedCardChangeSeq: accepted ? 6 : 5,
        ...(accepted ? { remoteId: "r-origin", baseBranch: "main" } : {}),
      });
      expect(ui.pair().value).toEqual({
        remoteId: "r-origin",
        branch: accepted ? "main" : "develop",
      });
    },
  );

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
      {
        ...kindWrite("code")[0],
        remoteId: "r-origin",
        baseBranch: "main",
        expectedCardChangeSeq: 6,
      },
    ]);
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-origin", branch: "main" },
      disabled: false,
    });
  });

  it("writes the open pair before the setup read that Go starts from", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    await ui.choose({ remoteId: "r-another", branch: "release/next" });
    ui.go();
    await ui.settle();
    expect(fakes.update.mock.calls).toEqual([pairWrite("release/next", 5, "r-another")]);
    const [write] = fakes.update.mock.invocationCallOrder;
    const read = fakes.fetchSetup.mock.invocationCallOrder.at(-1);
    const [start] = fakes.enqueue.mock.invocationCallOrder;
    expect(write).toBeLessThan(read ?? 0);
    expect(read).toBeLessThan(start ?? 0);
    expectStart(basic);
  });

  it("holds Go back on a remote that is not ready, though the project is connected", async () => {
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
    // Switching to a ready remote is the user's choice, and recovers.
    await ui.choose({ remoteId: "r-another", branch: "trunk" });
    expect(ui.message()).toBeNull();
    expect(ui.goDisabled()).toBe(false);
  });

  it("shows a pin with no remote left disabled, and holds Go", async () => {
    serveRepository({ ...convertedSetup, remoteId: "r-gone", baseBranch: "legacy", remotes: [] });
    const ui = pairUi();
    await ui.settle();
    expect(ui.pairNodes()).toEqual([]);
    expect(ui.branch()).toMatchObject({ value: "legacy", disabled: true });
    expect(ui.message()).toBe(REPOSITORY_UNAVAILABLE);
    expect(ui.goDisabled()).toBe(true);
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
    await ui.choose({ remoteId: "r-origin", branch: "main" });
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
    ["without remotes", scratchSetup],
  ])("does not bind Go to an unseen selection (%s)", async (title, setup) => {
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
    expect(fakes.fetchSetup).toHaveBeenCalled();
    held.resolve(undefined);
    await ui.settle();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    expect(fakes.errorToast).toHaveBeenCalledWith(
      title === "without remotes"
        ? "Task type or workflow changed; reload and retry."
        : REPOSITORY_CHANGED,
    );
    if (setup.remotes.length !== 0)
      expect(ui.pair().value).toEqual({ remoteId: repo.server.remoteId, branch: "main" });
    if (title === "without remotes") {
      task = { ...task, deliveryCode: "not_required", baseBranch: null };
      await observeTaskMeta();
      await ui.settle();
    }
    expect(ui.goDisabled()).toBe(false);
    ui.go();
    await ui.settle();
    expectStart(basic);
  });

  it("ends Go recoverably when the setup read loses access", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    fakes.fetchSetup.mockImplementationOnce(() => Promise.reject(rpcError("NOT_FOUND")));
    ui.go();
    await ui.settle();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(REPOSITORY_UNVERIFIED);
    expect(ui.goDisabled()).toBe(false);
    ui.go();
    await ui.settle();
    expectStart(basic);
  });

  it("starts from a pair committed while Go's setup read is out", async () => {
    serveRepository(convertedSetup);
    const held = Promise.withResolvers<undefined>();
    fakes.fetchSetup.mockImplementationOnce(async () => {
      await held.promise;
      throw rpcError("BAD_REQUEST", "Provider refused");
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
    expectStart(basic);
  });

  it.each(["while the setup is read", "before the start is queued"])(
    "reads the setup again for Go on a repository signal %s",
    async (moment) => {
      serveRepository(convertedSetup);
      const ui = pairUi();
      await ui.settle();
      let readsAtSignal = Infinity;
      const signal = () => {
        readsAtSignal = fakes.fetchSetup.mock.calls.length;
        bumpRepositorySignal(scope.projectId);
      };
      if (moment === "while the setup is read") {
        fakes.fetchSetup.mockImplementationOnce(() => {
          signal();
          return serveSetup();
        });
      } else {
        fakes.actions.mockImplementationOnce(() => {
          signal();
          return { availableActions: [startAction] };
        });
      }
      ui.go();
      await ui.settle();
      expect(fakes.errorToast).not.toHaveBeenCalled();
      expect(fakes.fetchSetup.mock.calls.length).toBeGreaterThan(readsAtSignal);
      expectStart(basic);
    },
  );

  it.each(["before", "after"])(
    "stops Go when a competing pair refresh finishes %s its held setup read",
    async (order) => {
      serveRepository(convertedSetup);
      shownCard = convertedSetup.cardChangeSeq;
      const outdated = repo.server;
      const held = Promise.withResolvers<undefined>();
      const ui = pairUi();
      await ui.settle();
      fakes.fetchSetup.mockImplementationOnce(async () => {
        await held.promise;
        return outdated;
      });
      ui.go();
      await ui.settle();
      // Another tab retargets the task; this page receives its card first.
      repo.server = { ...repo.server, cardChangeSeq: 6, remoteId: "r-another", baseBranch: "main" };
      if (order === "before") {
        await serveSetup();
        shownCard = 6;
        await ui.advance();
        expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "main" });
      } else {
        // The card arrives, but not yet the setup read it asks for.
        shownCard = 6;
        await ui.advance();
      }
      held.resolve(undefined);
      await ui.settle();
      expect(fakes.errorToast).toHaveBeenCalledWith(REPOSITORY_CHANGED);
      expect(fakes.enqueue).not.toHaveBeenCalled();
      expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "main" });
      ui.go();
      await ui.advance();
      expectStart(basic);
    },
  );

  it("writes text typed while Go's setup read is held before it starts", async () => {
    serveRepository(convertedSetup);
    const held = Promise.withResolvers<undefined>();
    const ui = pairUi();
    await ui.settle();
    fakes.fetchSetup.mockImplementationOnce(async () => {
      await held.promise;
      return serveSetup();
    });
    const typeInBrief = ui.liveBrief(task.brief);
    ui.go();
    await ui.settle();
    typeInBrief("Typed while the setup was read");
    held.resolve(undefined);
    await ui.settle();
    expect(fakes.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...scope, brief: "Typed while the setup was read" }),
    );
    const [write] = fakes.update.mock.invocationCallOrder;
    const [start] = fakes.enqueue.mock.invocationCallOrder;
    expect(write).toBeLessThan(start ?? 0);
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
    failSetupRead();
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
    recoverSetupRead();
    await ui.advance();
    expect(ui.branch()).toMatchObject({ disabled: false, held: false });
  });

  it("offers Code from the default remote's setup readiness, never the project's connection", async () => {
    projectReady = false;
    task = { ...task, deliveryCode: "not_required", baseBranch: null };
    serveRepository({ ...convertedSetup, remoteId: null, baseBranch: null });
    const ui = pairUi();
    await ui.settle();
    const line = () =>
      jsxNodes<ElementProps>(ui.find(() => true)).find(
        ({ props }) => props["data-testid"] === "task-setup-code-unavailable",
      ) ?? null;
    // The project's scalar connection is not ready; origin is, in the setup.
    expect(ui.pick("task-setup-deliverable-code")).toMatchObject({ disabled: false });
    expect(line()).toBeNull();
    ui.type().onValueChange?.(["code"]);
    await ui.settle();
    expect(fakes.setTaskKind.mock.calls).toEqual([
      [
        {
          ...kindWrite("code")[0],
          remoteId: "r-origin",
          baseBranch: "main",
          expectedCardChangeSeq: 5,
        },
      ],
    ]);
  });

  it("disables Code while the default remote is not ready, naming it, and sends nothing (project connection ready)", async () => {
    task = { ...task, deliveryCode: "not_required", baseBranch: null };
    const problem = "No eligible credential. Check repository coverage in Integrations.";
    serveRepository({
      ...convertedSetup,
      remoteId: null,
      baseBranch: null,
      remotes: [{ ...originRemote, ready: false, problem }, anotherRemote],
    });
    const ui = pairUi();
    await ui.settle();
    const line = () =>
      jsxNodes<ElementProps & { id?: string }>(ui.find(() => true)).find(
        ({ props }) => props["data-testid"] === "task-setup-code-unavailable",
      ) ?? null;
    const code = ui.pick("task-setup-deliverable-code") as ElementProps & {
      disabled?: boolean;
      "aria-describedby"?: string;
    };
    expect(code.disabled).toBe(true);
    expect(line()?.props.children).toBe(`Code needs origin: ${problem}`);
    expect(code["aria-describedby"]).toBe(line()?.props.id);
    ui.type().onValueChange?.(["code"]);
    await ui.settle();
    expect(fakes.setTaskKind).not.toHaveBeenCalled();
    // The default switched to a ready remote, confirmed: Code is enabled.
    serveRepository({
      ...convertedSetup,
      remoteId: null,
      baseBranch: null,
      remotes: [
        { ...originRemote, ready: false, problem, isDefault: false },
        { ...anotherRemote, isDefault: true },
      ],
    });
    await ui.settle();
    expect(ui.pick("task-setup-deliverable-code")).toMatchObject({ disabled: false });
    expect(line()).toBeNull();
  });

  it("keeps Code on a task pinned to a ready remote while the default is not ready, and Go follows the pin", async () => {
    serveRepository({
      ...convertedSetup,
      remoteId: "r-another",
      baseBranch: "trunk",
      remotes: [
        { ...originRemote, ready: false, problem: "No eligible credential." },
        anotherRemote,
      ],
    });
    const ui = pairUi();
    await ui.settle();
    expect(ui.pick("task-setup-deliverable-code")).toMatchObject({ disabled: false });
    expect(
      jsxNodes<ElementProps>(ui.find(() => true)).some(
        ({ props }) => props["data-testid"] === "task-setup-code-unavailable",
      ),
    ).toBe(false);
    expect(ui.message()).toBeNull();
    ui.go();
    await ui.settle();
    expectStart(basic);
  });

  it("holds Go on a selected remote that is not ready, with the default healthy, until a signal reads it ready", async () => {
    serveRepository({
      ...convertedSetup,
      remoteId: "r-another",
      baseBranch: "trunk",
      remotes: [originRemote, { ...anotherRemote, ready: false }],
    });
    const ui = pairUi();
    await ui.settle();
    expect(ui.message()).toBe(REPOSITORY_NOT_READY);
    expect(ui.goDisabled()).toBe(true);
    repo.server = { ...repo.server, remotes: [originRemote, anotherRemote] };
    await signalRepository();
    await ui.settle();
    expect(ui.message()).toBeNull();
    expect(ui.goDisabled()).toBe(false);
    ui.go();
    await ui.settle();
    expectStart(basic);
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

  it("drives the row and Go from the task setup when the project summary is missing", async () => {
    projectSummary = "missing";
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    expect(ui.pair()).toMatchObject({ value: { remoteId: "r-origin", branch: "main" } });
    expect(ui.editor()).toMatchObject({
      fileLinks: { webUrl: "https://github.com/org/repo", ref: "main" },
    });
    ui.go();
    await ui.settle();
    expectStart(basic);
  });

  it("keeps the last pair locked with a retry when a reset read fails", async () => {
    serveRepository({ ...convertedSetup, remoteId: "r-another", baseBranch: "release/next" });
    const ui = pairUi();
    await ui.settle();
    // A project change drops the cached setup; the read that replaces it fails.
    repo.cached = undefined;
    failSetupRead();
    await ui.advance();
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-another", branch: "release/next" },
      disabled: false,
      held: true,
    });
    expect(ui.editor()).toMatchObject({ repoFiles: null, fileLinks: "inert" });
    const reads = fakes.fetchSetup.mock.calls.length;
    repo.failed = false;
    void ui.pressRetry();
    await ui.settle();
    expect(fakes.fetchSetup.mock.calls.length).toBe(reads + 1);
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-another", branch: "release/next" },
      disabled: false,
      held: false,
    });
  });

  it("keeps the unverified line and hold through a setup Retry canceled by Go whose read fails", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    failSetupRead();
    await ui.settle();
    expect(ui.retry()).toMatchObject({ pending: false });
    const retryRead = Promise.withResolvers<undefined>();
    const goRead = Promise.withResolvers<undefined>();
    fakes.fetchSetup
      .mockImplementationOnce(async () => {
        await retryRead.promise;
        return serveSetup();
      })
      .mockImplementationOnce(async () => {
        await goRead.promise;
        throw rpcError("INTERNAL_SERVER_ERROR");
      });
    const retrying = ui.pressRetry();
    await ui.advance();
    // Go's read cancels the Retry's, which resolves with the cached setup:
    // no answer, so the Retry joins Go's read instead.
    ui.go();
    await ui.advance();
    retryRead.resolve(undefined);
    await ui.advance();
    expect(ui.retry()).toMatchObject({ pending: true });
    expect(ui.pair()).toMatchObject({ held: true });
    expect(fakes.enqueue).not.toHaveBeenCalled();
    goRead.resolve(undefined);
    await retrying;
    await ui.settle();
    expect(ui.retry()).toMatchObject({ pending: false });
    expect(ui.pair()).toMatchObject({ held: true });
    expect(fakes.update).not.toHaveBeenCalled();
    expect(fakes.enqueue).not.toHaveBeenCalled();
  });

  it("holds the pair through a kept setup whose Retry is pending, and writes nothing", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    const draft = { remoteId: "r-another", branch: "release/next" };
    ui.pair().onOpen();
    ui.pair().onChange(draft);
    failSetupRead();
    await ui.settle();
    expect(ui.pair()).toMatchObject({ value: draft, held: true });
    const held = Promise.withResolvers<undefined>();
    fakes.fetchSetup.mockImplementationOnce(async () => {
      await held.promise;
      return serveSetup();
    });
    const retrying = ui.pressRetry();
    await ui.settle();
    expect(ui.retry()).toMatchObject({ pending: true });
    expect(ui.pair()).toMatchObject({ value: draft, held: true });
    // Enter and leaving the group write nothing while held.
    await ui.commit();
    await ui.leave();
    expect(fakes.update).not.toHaveBeenCalled();
    held.resolve(undefined);
    await retrying;
    await ui.settle();
    expect(ui.retry()).toBeNull();
    expect(ui.pair()).toMatchObject({ value: draft, held: false });
    expect(fakes.update).not.toHaveBeenCalled();
    // Recovered, the draft still waits for an explicit commit: Tab away
    // writes nothing, Enter writes it once.
    await ui.leave();
    expect(ui.pair()).toMatchObject({ value: draft, held: false });
    expect(fakes.update).not.toHaveBeenCalled();
    ui.pair().onOpen();
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([pairWrite("release/next", 5, "r-another")]);
    // A draft typed after recovery saves when the group is left.
    ui.pair().onOpen();
    ui.pair().onChange({ remoteId: "r-another", branch: "main" });
    await ui.settle();
    await ui.leave();
    expect(fakes.update.mock.calls).toEqual([
      pairWrite("release/next", 5, "r-another"),
      pairWrite("main", 6, "r-another"),
    ]);
  });

  it("discards a recovered draft on Escape after the group was left, and Go writes nothing", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    const draft = { remoteId: "r-another", branch: "release/next" };
    ui.pair().onOpen();
    ui.pair().onChange(draft);
    repo.cached = undefined;
    failSetupRead();
    await ui.settle();
    expect(ui.pair()).toMatchObject({ value: draft, held: true });
    await ui.pressRetry();
    await ui.settle();
    expect(ui.pair()).toMatchObject({ value: draft, held: false });
    // Left unwritten, reopened, then Escape: the saved pair is back.
    await ui.leave();
    ui.pair().onOpen();
    ui.pair().onCancel();
    await ui.settle();
    expect(ui.pair()).toMatchObject({ value: { remoteId: "r-origin", branch: "main" } });
    ui.go();
    await ui.settle();
    expect(fakes.update).not.toHaveBeenCalled();
    expectStart(basic);
  });

  describe("one remote's draft held through a setup read", () => {
    const single = () => {
      serveRepository({ ...convertedSetup, remotes: [originRemote] });
      return pairUi();
    };
    const field = (ui: ReturnType<typeof pairUi>) => {
      const { pair } = ui.branch() as ElementProps & {
        pair?: { onOpen: () => void; onCommit: () => void };
      };
      if (!pair) throw new Error("Expected the one remote's branch editor");
      return pair;
    };
    /** Type `develop`, then fail the setup read before the autosave debounce. */
    const heldDraft = async () => {
      const ui = single();
      await ui.settle();
      field(ui).onOpen();
      ui.branch().onChange?.("develop");
      await ui.advance();
      failSetupRead();
      await ui.settle();
      expect(ui.branch()).toMatchObject({ value: "develop", held: true });
      expect(fakes.update).not.toHaveBeenCalled();
      await ui.pressRetry();
      await ui.settle();
      expect(ui.branch()).toMatchObject({ value: "develop", held: false });
      await ui.settle();
      expect(fakes.update).not.toHaveBeenCalled();
      return ui;
    };

    it("saves a draft held through a failed read at Go", async () => {
      const ui = await heldDraft();
      ui.go();
      await ui.settle();
      expect(fakes.update.mock.calls).toEqual([pairWrite("develop", 5)]);
      expectStart(basic);
    });

    it("holds a draft typed before it, the debounce ending while it is out", async () => {
      const ui = single();
      await ui.settle();
      const held = Promise.withResolvers<undefined>();
      fakes.fetchSetup.mockImplementationOnce(async () => {
        await held.promise;
        return serveSetup();
      });
      field(ui).onOpen();
      ui.branch().onChange?.("develop");
      await ui.advance();
      // The cache keeps the setup read before the signal; nothing failed.
      void signalRepository();
      await ui.settle();
      expect(fakes.fetchSetup).toHaveBeenCalledTimes(1);
      expect(ui.branch()).toMatchObject({ value: "develop", held: true });
      expect(fakes.update).not.toHaveBeenCalled();
      held.resolve(undefined);
      await ui.settle();
      await ui.settle();
      expect(ui.branch()).toMatchObject({ value: "develop", held: false });
      expect(fakes.update).not.toHaveBeenCalled();
      field(ui).onCommit();
      await ui.settle();
      expect(fakes.update.mock.calls).toEqual([pairWrite("develop", 5)]);
    });
  });

  it("reads a held setup first at Go: a failure writes nothing, a success starts", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    ui.pair().onOpen();
    ui.pair().onChange({ remoteId: "r-another", branch: "release/next" });
    failSetupRead();
    await ui.settle();
    fakes.fetchSetup.mockRejectedValueOnce(rpcError("INTERNAL_SERVER_ERROR"));
    ui.go();
    await ui.settle();
    expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(REPOSITORY_UNVERIFIED);
    expect(fakes.update).not.toHaveBeenCalled();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    ui.go();
    await ui.settle();
    expect(fakes.update.mock.calls).toEqual([pairWrite("release/next", 5, "r-another")]);
    expectStart(basic);
  });

  it("shows a saved switch whose read-back failed, not the older cached pair", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    await ui.choose({ remoteId: "r-another", branch: "main" });
    // The read before the write succeeds; the read-back after it fails.
    fakes.fetchSetup.mockImplementationOnce(serveSetup).mockImplementationOnce(() => {
      failSetupRead();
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

  describe("access to the saved pair", () => {
    const live = { webUrl: "https://github.com/org/another", ref: "main" };
    const listed = { files: [{ path: "README.md" }], remoteId: "r-another", baseBranch: "main" };
    const treeInput = {
      projectId: scope.projectId,
      scope: { taskId: scope.taskId, expectedCardChangeSeq: 5, remoteId: "r-another" },
      ref: "main",
    };

    beforeEach(() => {
      serveRepository({ ...convertedSetup, remoteId: "r-another", baseBranch: "main" });
    });

    it("opens file references until a file tree is refused; Go never waits for one", async () => {
      const ui = pairUi();
      await ui.settle();
      expect(ui.editor()).toMatchObject({ fileLinks: live });
      await heldTree(treeInput).fail("FORBIDDEN", "No access");
      await ui.settle();
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
      expect(ui.message()).toBeNull();
      expect(ui.goDisabled()).toBe(false);
      // The refusal stands through a repository signal, until a tree grants.
      await signalRepository();
      await ui.settle();
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
      await heldTree(treeInput).resolve(listed);
      await ui.settle();
      expect(ui.editor()).toMatchObject({ fileLinks: live });
    });

    it("withdraws even a captured setup link during a local readiness refresh", async () => {
      // The mounted observer exposes the cache's structurally shared answer.
      repo.cached = queryClient.getQueryData<RepositorySetup>(setupKey);
      const ui = pairUi();
      await ui.settle();
      const link = ui.editor().fileLinks;
      if (!link || link === "inert") throw new Error("Missing file link");
      expect(repositoryFileUrl(link, "README.md")).toBe(live.webUrl + "/blob/main/README.md");
      void queryClient.invalidateQueries({ queryKey: setupKey });
      expect(repositoryFileUrl(link, "README.md")).toBeNull();
      repo.fetching = true;
      await ui.settle();
      expect(ui.editor().fileLinks).toBe("inert");
      repo.fetching = false;
      serveRepository({
        ...repo.server,
        remotes: repo.server.remotes.map((r) =>
          r.id === "r-another" ? { ...r, ready: false } : r,
        ),
      });
      await ui.settle();
      expect(ui.editor().fileLinks).toBe("inert");
      expect(repositoryFileUrl(link, "README.md")).toBeNull();
    });

    it.each([
      ["hands focus to the Base branch control as a focused Retry's line goes", true],
      ["does not hand focus to the Base branch control once focus moved on", false],
    ])("%s", async (_title, stays) => {
      const ui = pairUi();
      await ui.settle();
      failSetupRead();
      await ui.settle();
      ui.baseRow();
      const held = Promise.withResolvers<undefined>();
      fakes.fetchSetup.mockImplementationOnce(async () => {
        await held.promise;
        return serveSetup();
      });
      ui.focus.activeElement = retryButton;
      const retrying = ui.pressRetry();
      await ui.advance();
      if (!stays) ui.focus.activeElement = { other: true };
      held.resolve(undefined);
      await retrying;
      await ui.settle();
      expect(ui.retry()).toBeNull();
      expect(ui.focus.baseBranch.focus).toHaveBeenCalledTimes(stays ? 1 : 0);
    });
  });

  describe("goal base creation consent", () => {
    type SetupUi = ReturnType<typeof pairUi>;
    const grant = { remoteId: "r-another", branch: "feat/x-y", sourceRef: "trunk" };
    const grantLine = "If missing, it will be created from trunk when the goal starts.";
    const consentWrite = [{ ...scope, expectedCardChangeSeq: 5, goalBaseProvision: grant }];

    /** The server's consent: a grant at the card revision, from the remote's default now. */
    const serveConsent = () => {
      const pairWrites = fakes.update.getMockImplementation();
      fakes.update.mockImplementation(
        (input: {
          expectedCardChangeSeq?: number;
          goalBaseProvision?: RepositorySetup["baseProvision"];
        }) => {
          const consent = input.goalBaseProvision;
          if (!consent) return pairWrites?.(input) as Promise<void>;
          const server = repo.server;
          if (input.expectedCardChangeSeq !== server.cardChangeSeq)
            return Promise.reject(rpcError("CONFLICT", "Repository selection changed"));
          repo.server = {
            ...server,
            cardChangeSeq: server.cardChangeSeq + 1,
            baseProvision: consent,
          };
          return Promise.resolve();
        },
      );
    };
    const createButton = (ui: SetupUi) =>
      jsxNodes<ElementProps & { "aria-disabled"?: boolean }>(ui.find(() => true)).find(
        ({ props }) => props["data-testid"] === "task-setup-base-branch-create",
      ) ?? null;
    /** A standalone goal saved on another's `feat/x-y`, at revision 5. */
    const savedGoal = async (
      setup: Partial<RepositorySetup> = {},
      override: Partial<typeof task> = {},
    ) => {
      task = { ...task, kind: "goal", workflowId: "goal", baseBranch: "feat/x-y", ...override };
      serveRepository({
        ...convertedSetup,
        remoteId: "r-another",
        baseBranch: "feat/x-y",
        ...setup,
      });
      serveConsent();
      const ui = pairUi();
      await ui.settle();
      return ui;
    };

    it("offers to create a goal's saved base, says so once consented, and starts", async () => {
      const ui = await savedGoal();
      expect(jsxText(createButton(ui))).toBe("Create from trunk if missing");
      expect(ui.message()).toBeNull();
      // The start needs no consent: the branch may exist.
      expect(ui.goDisabled()).toBe(false);
      createButton(ui)?.props.onClick?.();
      await ui.settle();
      expect(fakes.update.mock.calls).toEqual([consentWrite]);
      expect(createButton(ui)).toBeNull();
      expect(ui.message()).toBe(grantLine);
      ui.go();
      await ui.settle();
      expectStart(alternative);
    });

    it("starts a goal without the consent, sending none", async () => {
      const ui = await savedGoal();
      ui.go();
      await ui.settle();
      expect(fakes.update).not.toHaveBeenCalled();
      expectStart(alternative);
    });

    it("starts with a consent still saving as Go is pressed", async () => {
      const ui = await savedGoal();
      const held = Promise.withResolvers<undefined>();
      const save = fakes.update.getMockImplementation();
      fakes.update.mockImplementationOnce(async (input: object) => {
        await held.promise;
        await save?.(input);
      });
      createButton(ui)?.props.onClick?.();
      await ui.advance();
      expect(createButton(ui)?.props["aria-disabled"]).toBe(true);
      ui.go();
      await ui.settle();
      expect(fakes.enqueue).not.toHaveBeenCalled();
      held.resolve(undefined);
      await ui.settle();
      expect(fakes.update.mock.calls).toEqual([consentWrite]);
      expect(repo.server).toMatchObject({ cardChangeSeq: 6, baseProvision: grant });
      expectStart(alternative);
    });

    it("sends no start when the consent Go waits for fails, and offers it again", async () => {
      const ui = await savedGoal();
      const held = Promise.withResolvers<undefined>();
      fakes.update.mockImplementationOnce(async () => {
        await held.promise;
        throw rpcError("CONFLICT", "Repository selection changed");
      });
      createButton(ui)?.props.onClick?.();
      await ui.advance();
      ui.go();
      await ui.settle();
      held.resolve(undefined);
      await ui.settle();
      expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith("Repository selection changed");
      expect(fakes.enqueue).not.toHaveBeenCalled();
      expect(createButton(ui)).not.toBeNull();
      ui.go();
      await ui.settle();
      expectStart(alternative);
    });

    it("sends no consent for a source that changed since the offer", async () => {
      const ui = await savedGoal();
      repo.server = {
        ...repo.server,
        remotes: [originRemote, { ...anotherRemote, defaultBranch: "develop" }],
      };
      createButton(ui)?.props.onClick?.();
      await ui.settle();
      expect(fakes.update).not.toHaveBeenCalled();
      expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(REPOSITORY_CHANGED);
      expect(jsxText(createButton(ui))).toBe("Create from develop if missing");
    });

    it("takes no consent while a start is being prepared", async () => {
      const ui = await savedGoal();
      const held = Promise.withResolvers<undefined>();
      fakes.fetchSetup.mockImplementationOnce(async () => {
        await held.promise;
        return serveSetup();
      });
      ui.go();
      await ui.advance();
      expect(createButton(ui)?.props["aria-disabled"]).toBe(true);
      createButton(ui)?.props.onClick?.();
      held.resolve(undefined);
      await ui.settle();
      expect(fakes.update).not.toHaveBeenCalled();
      expectStart(alternative);
    });

    it.each<[string, () => Promise<SetupUi>]>([
      ["the remote's default branch", () => savedGoal({ baseBranch: "trunk" })],
      ["a regular task", () => savedGoal({}, { kind: "regular", workflowId: "A" })],
      ["a goal under another task", () => savedGoal({}, { parentTaskId: "parent" })],
      ["a fixed pair", () => savedGoal({ fixed: true })],
      ["a creation already granted", () => savedGoal({ baseProvision: grant })],
      [
        "a remote that is not ready",
        () => savedGoal({ remotes: [originRemote, { ...anotherRemote, ready: false }] }),
      ],
      [
        "a locked task",
        () => {
          access.canEditSettings = false;
          return savedGoal();
        },
      ],
      [
        "a branch being edited",
        async () => {
          const ui = await savedGoal();
          await ui.choose({ remoteId: "r-another", branch: "feat/other" });
          return ui;
        },
      ],
      [
        "an unverified setup",
        async () => {
          const ui = await savedGoal();
          failSetupRead();
          await ui.settle();
          return ui;
        },
      ],
    ])("offers no creation for %s", async (_case, run) => {
      expect(createButton(await run())).toBeNull();
    });
  });

  describe("goal sidebar on the task's repository", () => {
    interface InputProps {
      placeholder?: string;
      value?: string;
      "aria-invalid"?: boolean;
      onChange?: (event: { target: { value: string } }) => void;
    }
    /** Every element in a tree, through the props that hold elements too. */
    const deepNodes = (node: ReactNode): ReactElement<ElementProps>[] => {
      if (Array.isArray(node)) return node.flatMap((child: ReactNode) => deepNodes(child));
      if (!isValidElement<ElementProps>(node)) return [];
      return [
        node,
        ...Object.values(node.props as Record<string, ReactNode>).flatMap((value) =>
          deepNodes(value),
        ),
      ];
    };
    /** B on another host than A, the project's default. */
    const gitlabRemote = { ...anotherRemote, webUrl: "https://gitlab.com/org/another" };
    const pinnedToB = {
      ...pinnedRepository,
      repoUrl: gitlabRemote.webUrl,
      webUrl: gitlabRemote.webUrl,
      gitProvider: "gitlab",
      remoteId: gitlabRemote.id,
      defaultBranch: gitlabRemote.defaultBranch,
      remoteDefaultBranch: gitlabRemote.defaultBranch,
    } satisfies SidebarRepository;
    const goalTask = () => {
      task = {
        ...task,
        kind: "goal",
        workflowId: "goal",
        deliveryCode: "required",
        baseBranch: null,
      };
    };
    function sidebarUi() {
      const frame = harness.mount();
      const goalFrame = harness.mount();
      /** The task panel, shown once the task has started. */
      const render = () => {
        const shown = phase;
        phase = "execute";
        try {
          return frame(() => callChild(AppSidebarRight()));
        } finally {
          phase = shown;
        }
      };
      const goal = () => {
        const node = deepNodes(render()).find(({ type }) => type === GoalModeSections);
        if (!node) throw new Error("Expected the goal sections");
        const sections: ReactElement<ComponentProps<typeof GoalModeSections>> = node as never;
        return sections;
      };
      const popover = (node = goal()) => {
        const nodes = deepNodes(goalFrame(() => callChild(node)));
        const pick = (testId: string) => {
          const found = nodes.find(({ props }) => props["data-testid"] === testId);
          if (!found) throw new Error(`Expected ${testId}`);
          return found;
        };
        const label = deepNodes(pick("goal-base-branch-trigger")).find(
          ({ type, props }) => type === "span" && props.className === "font-mono",
        )?.props.children;
        const input: InputProps = pick("goal-base-branch-input").props as never;
        return {
          label,
          input,
          save: pick("goal-base-branch-save").props,
          error: nodes.find(
            ({ type, props }) =>
              type === "div" &&
              typeof props.className === "string" &&
              props.className.startsWith("text-13"),
          )?.props.children,
        };
      };
      const keyField = () =>
        deepNodes(render()).find(({ props }) => props["aria-label"] === "SSH private key");
      const ssh = {
        /** Open the SSH push dialog from the git menu. */
        open: async () => {
          const item = deepNodes(render()).find(
            ({ props }) =>
              props.onClick !== undefined &&
              Array.isArray(props.children) &&
              props.children.includes("Push with SSH key…"),
          );
          if (!item) throw new Error("Expected the Push with SSH key item");
          item.props.onClick?.();
          await vi.advanceTimersByTimeAsync(0);
        },
        paste: (key: string) => {
          const { onChange } = (keyField()?.props ?? {}) as InputProps;
          onChange?.({ target: { value: key } });
        },
        /** The dialog is open, and the key it holds. */
        shown: () => {
          const dialog = deepNodes(render()).find(
            ({ props }) =>
              typeof props.onOpenChange === "function" &&
              deepNodes(props.children).some(
                ({ props: inner }) => inner["aria-label"] === "SSH private key",
              ),
          );
          return { open: dialog?.props.open, key: keyField()?.props.value };
        },
        cancel: () => {
          const cancel = deepNodes(render()).find(
            ({ props }) => props.onClick !== undefined && props.children === "Cancel",
          );
          if (!cancel) throw new Error("Expected the SSH Cancel button");
          cancel.props.onClick?.();
        },
      };
      /** Open the SSH push dialog, paste a key, and press Push. */
      const pushWithKey = async (key: string) => {
        await ssh.open();
        ssh.paste(key);
        await pressPush();
      };
      const pressPush = async () => {
        const push = deepNodes(render()).find(
          ({ props }) =>
            props.onClick !== undefined &&
            Array.isArray(props.children) &&
            props.children.includes("Push"),
        );
        if (!push) throw new Error("Expected the SSH Push button");
        push.props.onClick?.();
        await vi.advanceTimersByTimeAsync(0);
      };
      return {
        render,
        goal,
        popover,
        ssh,
        pressPush,
        pushWithKey,
      };
    }

    beforeEach(() => {
      fakes.amend.mockResolvedValue({});
      fakes.publicKey.mockResolvedValue({ publicKey: "public-key", kid: "kid" });
    });

    it("shows B's default for a blank amendment of a goal pinned to B, and sends it by name", async () => {
      goalTask();
      sidebarRepository = pinnedToB;
      const ui = sidebarUi();
      const shown = ui.popover();
      expect(shown.label).toBe("trunk");
      expect(shown.input.placeholder).toBe("trunk");
      expect(shown.save.disabled).toBe(false);
      shown.save.onClick?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(fakes.amend).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...scope, baseBranch: "trunk" }),
      );
    });

    it("sends a typed base over the default, and reads no repository setup", async () => {
      goalTask();
      sidebarRepository = pinnedToB;
      const ui = sidebarUi();
      ui.popover().input.onChange?.({ target: { value: " feat/typed " } });
      ui.popover().save.onClick?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(fakes.amend).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...scope, baseBranch: "feat/typed" }),
      );
      expect(fakes.fetchSetup).not.toHaveBeenCalled();
    });

    it("disables a blank amendment while the repository's default is unknown", () => {
      goalTask();
      sidebarRepository = pinnedToB;
      const ui = sidebarUi();
      const node = ui.goal();
      const unknownDefault = createElement(GoalModeSections, {
        ...node.props,
        remoteDefault: null,
      });
      const shown = ui.popover(unknownDefault);
      expect(shown).toMatchObject({ label: "base", input: { placeholder: "default" } });
      expect(shown.save.disabled).toBe(true);
      shown.input.onChange?.({ target: { value: "feat/typed" } });
      expect(ui.popover(unknownDefault).save.disabled).toBe(false);
    });

    it("does not offer a branch amendment with no attached repository", () => {
      goalTask();
      sidebarRepository = null;
      expect(sidebarUi().goal().props).toMatchObject({ remoteDefault: null, hasRepo: false });
    });

    describe("SSH push", () => {
      const sshBinding = (target: string) => ({ purpose: "ssh-key", target, label: "" });

      it("seals for B's host and names B as the expected route, with no setup read", async () => {
        task = { ...task, deliveryCode: "required" };
        sidebarRepository = pinnedToB;
        const ui = sidebarUi();
        await ui.pushWithKey("-----BEGIN OPENSSH PRIVATE KEY-----");
        expect(fakes.seal).toHaveBeenCalledExactlyOnceWith(sshBinding("ssh://gitlab.com"));
        expect(fakes.publicKey).toHaveBeenCalledExactlyOnceWith({ accountId: "account" });
        expect(fakes.sshPush).toHaveBeenCalledOnce();
        expect(fakes.sshPush.mock.calls[0]?.[0]).toMatchObject({
          ...scope,
          sshPrivateKey: { bind: sshBinding("ssh://gitlab.com") },
          expectedRoute: { remoteId: pinnedToB.remoteId, webUrl: pinnedToB.webUrl },
        });
        expect(fakes.fetchSetup).not.toHaveBeenCalled();
      });

      it("refuses to open the SSH dialog for a repository with no address, and seals or sends nothing", async () => {
        task = { ...task, deliveryCode: "required" };
        sidebarRepository = { ...pinnedToB, webUrl: null };
        const ui = sidebarUi();
        await ui.ssh.open();
        expect(ui.ssh.shown().open).toBe(false);
        expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith("Task repository is unavailable");
        expect(fakes.publicKey).not.toHaveBeenCalled();
        expect(fakes.sshPush).not.toHaveBeenCalled();
      });

      const TEST_KEY = "test-only-key";

      it.each(["double", "cancel", "task switch"] as const)(
        "claims and fences a pending SSH seal: %s",
        async (action) => {
          task = { ...task, deliveryCode: "required" };
          sidebarRepository = pinnedToB;
          const held = Promise.withResolvers<undefined>();
          if (action === "double")
            fakes.publicKey.mockReturnValueOnce(held.promise.then(() => ({})));
          else fakes.seal.mockReturnValueOnce(held.promise);
          const ui = sidebarUi();
          await ui.pushWithKey(TEST_KEY);
          expect(fakes.publicKey).toHaveBeenCalledOnce();
          switch (action) {
            case "double":
              await ui.pressPush();
              break;
            case "cancel":
              ui.ssh.cancel();
              await ui.ssh.open();
              break;
            case "task switch":
              Object.assign(route, { ...scope, taskId: "task-2" });
              void ui.render();
              break;
          }
          held.resolve(undefined);
          await vi.advanceTimersByTimeAsync(0);
          expect(fakes.publicKey).toHaveBeenCalledOnce();
          expect(fakes.seal).toHaveBeenCalledOnce();
          expect(fakes.sshPush).toHaveBeenCalledTimes(action === "double" ? 1 : 0);
        },
      );

      it("discards a pasted key when Back leaves the task it was opened for, and seals nothing for the next", async () => {
        task = { ...task, deliveryCode: "required" };
        sidebarRepository = pinnedToB;
        const ui = sidebarUi();
        await ui.ssh.open();
        ui.ssh.paste(TEST_KEY);
        expect(ui.ssh.shown()).toEqual({ open: true, key: TEST_KEY });
        Object.assign(route, { ...scope, taskId: "task-2" });
        expect(ui.ssh.shown()).toEqual({ open: false, key: "" });
        Object.assign(route, scope);
        expect(ui.ssh.shown()).toEqual({ open: false, key: "" });
        await ui.ssh.open();
        expect(ui.ssh.shown()).toEqual({ open: true, key: "" });
        expect(fakes.seal).not.toHaveBeenCalled();
        expect(fakes.sshPush).not.toHaveBeenCalled();
      });

      it("discards a pasted key on Cancel, and a reopened dialog starts empty", async () => {
        task = { ...task, deliveryCode: "required" };
        sidebarRepository = pinnedToB;
        const ui = sidebarUi();
        await ui.ssh.open();
        ui.ssh.paste(TEST_KEY);
        ui.ssh.cancel();
        expect(ui.ssh.shown()).toEqual({ open: false, key: "" });
        await ui.ssh.open();
        expect(ui.ssh.shown()).toEqual({ open: true, key: "" });
        expect(fakes.sshPush).not.toHaveBeenCalled();
      });
    });
  });

  it("keeps the pair, its open draft and its editor while a reset setup is read again", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    ui.pair().onOpen();
    ui.pair().onChange({ remoteId: "r-another", branch: "release/next" });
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

  it("shows the row disabled with a retry when the first setup read fails and the project summary is no-url", async () => {
    projectSummary = "no-url";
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
  });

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

  it("keeps a goal child's inherited base read-only and its file references inert", async () => {
    task = { ...task, goalTaskId: "goal-task", runtimeId: "runtime", baseBranch: "goal-branch" };
    serveRepository({ ...convertedSetup, baseBranch: "goal-branch", local: true });
    const ui = pairUi();
    await ui.settle();
    expect(ui.pairNodes()).toEqual([]);
    expect(ui.branch()).toMatchObject({ value: "goal-branch", disabled: true });
    expect(ui.editor()).toMatchObject({ repoFiles: null, fileLinks: "inert" });
    ui.go();
    await ui.settle();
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

  it("does not borrow a project repository for a task without a pin", async () => {
    const ui = pairUi();
    await ui.settle();
    expect(ui.editor()).toMatchObject({ repoFiles: null, fileLinks: "inert" });
    expect(ui.editor().repoUrl).toBeUndefined();
    expect(fakes.update).not.toHaveBeenCalled();
  });
});

it.each(["missing pin witness", "legacy repoint"])(
  "keeps an unbound PR beside the live branch and the local diff: %s",
  (scenario) => {
    phase = "execute";
    task = { ...task, deliveryCode: "required" };
    const common = { agentId: 1, createdAt: new Date(), prNumber: null, prUrl: null };
    const pr: SidebarArtifact = {
      ...common,
      id: "pr",
      type: "pr",
      title: "History",
      prNumber: 1,
      prUrl: "https://github.com/o/r/pull/1",
      seq: 3,
      refData: { ci_test: "failure" },
    };
    sidebarArtifacts = [
      pr,
      {
        ...common,
        id: "branch",
        type: "branch-pushed",
        title: "work",
        seq: 2,
        refData: { branch: "work" },
      },
      {
        ...common,
        id: "commit",
        type: "commit",
        title: "Fix",
        seq: 1,
        refData: { sha: "a".repeat(40) },
      },
    ];
    const frame = harness.mount();
    const render = () => frame(() => callChild(AppSidebarRight()));
    const rows = (view: ReactNode) =>
      jsxNodes<ComponentProps<typeof ArtifactRow> & { children?: ReactNode }>(view)
        .filter(({ type }) => type === ArtifactRow)
        .map((row) => row.props);
    if (scenario === "legacy repoint") {
      sidebarRepository = {
        ...pinnedRepository,
        repoUrl: "http://github.com/o/r.git",
        forgeRepoId: null,
      };
      expect(rows(render())).toMatchObject([{ artifact: { id: "pr" }, prStatus: { mark: "red" } }]);
      sidebarRepository = { ...sidebarRepository, repoUrl: "http://github.com/o/replacement" };
    }
    const view = render();
    expect(rows(view)).toMatchObject([
      { artifact: { id: "pr" }, prStatus: undefined, ciProgress: null, ciHandoff: null },
      { artifact: { id: "branch" }, historicalBranchOwner: scope },
    ]);
    jsxNodes<ComponentProps<typeof SidebarCommitRows> & { children?: ReactNode }>(view)
      .find(({ type }) => type === SidebarCommitRows)
      ?.props.onCommitClick?.("commit");
    expect(fakes.openCommit).toHaveBeenCalledExactlyOnceWith({ ...scope, artifactId: "commit" });
    if (scenario === "legacy repoint") return;
    pr.refData = {
      ...pr.refData,
      repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
    };
    expect(rows(render())).toMatchObject([{ artifact: { id: "pr" }, prStatus: { mark: "red" } }]);
  },
);

it("keeps the task commit drawer after a pin conflict despite a healthy project default", () => {
  phase = "execute";
  task = { ...task, deliveryCode: "required" };
  sidebarArtifacts = [
    {
      id: "stored",
      type: "commit",
      title: "Fix",
      refData: { sha: "a".repeat(40) },
      prNumber: null,
      prUrl: null,
      seq: 1,
      agentId: 1,
      createdAt: new Date(),
    },
  ];
  const frame = harness.mount();
  const rows = () => {
    const view = frame(() => callChild(AppSidebarRight()));
    return jsxNodes<ComponentProps<typeof SidebarCommitRows> & { children?: ReactNode }>(view).find(
      ({ type }) => type === SidebarCommitRows,
    )?.props;
  };
  expect(rows()?.commits).toEqual(sidebarArtifacts);
  sidebarRepository = null;
  const retained = rows();
  expect(retained?.commits).toEqual(sidebarArtifacts);
  retained?.onCommitClick?.("stored");
  expect(fakes.openCommit).toHaveBeenCalledExactlyOnceWith({ ...scope, artifactId: "stored" });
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
  const treeAt = (expectedCardChangeSeq: number) => ({
    projectId: "project",
    scope: { taskId: "task", expectedCardChangeSeq, remoteId: "r-origin" },
    ref: "main",
  });
  const treeInput = treeAt(5);
  /** Another read of the same pair. */
  const otherTree = treeAt(4);
  const key = repositoryAccessKey("project", "task", pair);
  const ledger = () => repositoryAccessLedger(queryClient);
  const grant = { files: ["README.md"], ...pair };

  it("classifies each answer: a matching answer grants, a refusal denies", () => {
    expect(repositoryDataOutcome(grant, pair)).toBe("grant");
    expect(repositoryDataOutcome({ ...grant, remoteId: "x" }, pair)).toBe(null);
    for (const code of [
      "BAD_REQUEST",
      "UNAUTHORIZED",
      "FORBIDDEN",
      "NOT_FOUND",
      "PRECONDITION_FAILED",
    ])
      expect(repositoryErrorOutcome(rpcError(code, "No access"))).toBe("refusal");
    for (const code of ["TIMEOUT", "CONFLICT", "INTERNAL_SERVER_ERROR"])
      expect(repositoryErrorOutcome(rpcError(code))).toBe(null);
    expect(repositoryErrorOutcome(new Error("Failed to fetch"))).toBe(null);
  });

  it("lets no grant asked before a refusal lift it, whenever it arrives", async () => {
    const early = heldTree(otherTree);
    const refused = heldTree(treeInput);
    await refused.fail("FORBIDDEN", "No access");
    expect(ledger().pair(key)).toBe("denied");
    await early.resolve(grant);
    expect(ledger().pair(key)).toBe("denied");
    expect(ledger().read(otherTree)).toBe("stale");
    await heldTree(treeInput).resolve(grant);
    expect(ledger().pair(key)).toBe("granted");
    // An answer that says nothing about access leaves the grant standing.
    for (const code of ["TIMEOUT", "INTERNAL_SERVER_ERROR", "CONFLICT"]) {
      await heldTree(otherTree).fail(code);
      expect(ledger().pair(key)).toBe("granted");
    }
  });

  it("expires grants at a repository signal, and keeps a standing refusal", async () => {
    await heldTree(otherTree).resolve(grant);
    bumpRepositorySignal("project");
    expect(ledger().pair(key)).toBe("unknown");
    expect(ledger().read(otherTree)).toBe("stale");
    // A grant asked before the signal and answered after it grants nothing.
    const early = heldTree(otherTree);
    bumpRepositorySignal("project");
    await early.resolve(grant);
    expect(ledger().pair(key)).toBe("unknown");
    await heldTree(treeInput).fail("NOT_FOUND", "Gone");
    bumpRepositorySignal("project");
    expect(ledger().pair(key)).toBe("denied");
    await heldTree(otherTree).fail("TIMEOUT");
    expect(ledger().pair(key)).toBe("denied");
  });

  it("forgets every pair at an auth reset, and ignores answers asked before it", async () => {
    await heldTree(treeInput).fail("FORBIDDEN", "No access");
    const late = heldTree(otherTree);
    resetClientCacheGeneration();
    expect(ledger().pair(key)).toBe("unknown");
    await late.resolve(grant);
    expect(ledger().pair(key)).toBe("unknown");
    await heldTree(otherTree).resolve(grant);
    const lateRefusal = heldTree(treeInput);
    resetClientCacheGeneration();
    expect(ledger().pair(key)).toBe("unknown");
    await lateRefusal.fail("FORBIDDEN", "No access");
    expect(ledger().pair(key)).toBe("unknown");
    await heldTree(otherTree).fail("TIMEOUT");
    expect(ledger().pair(key)).toBe("unknown");
  });

  describe("file picker budget", () => {
    const listed = { files: ["README.md"], ...pair };
    /**
     * The `#` picker's scoped tree query on the real cache, wired as the
     * popover wires it. `requests` counts what reaches the fetch layer; each
     * request is held until the test answers it.
     */
    function picker(input: object = treeInput) {
      const budget = new RepositoryTreeBudget(queryClient);
      onTestFinished(budget.observe());
      const held: PromiseWithResolvers<object>[] = [];
      const queryFn = vi.fn(() => {
        const request = Promise.withResolvers<object>();
        held.push(request);
        return request.promise;
      });
      let tree = treeKey(input);
      let open = false;
      const options = () => ({
        queryKey: tree,
        queryFn,
        staleTime: 10_000,
        ...budget.queryOptions(hashKey(tree), open),
      });
      const sync = () => {
        budget.sync(hashKey(tree), open);
        observer.setOptions(options());
      };
      const observer = new QueryObserver(queryClient, options());
      budget.sync(hashKey(tree), open);
      onTestFinished(observer.subscribe(() => undefined));
      const settle = () => vi.advanceTimersByTimeAsync(60_000);
      return {
        requests: () => queryFn.mock.calls.length,
        open: () => {
          open = true;
          sync();
        },
        close: () => {
          open = false;
          sync();
        },
        rekey: (next: object) => {
          tree = treeKey(next);
          sync();
        },
        /** What the popover does while its tree is outdated and idle. */
        recover: () => {
          budget.recover(hashKey(tree), () => observer.refetch());
        },
        answer: async (data: object) => {
          held.at(-1)?.resolve(data);
          await settle();
        },
        fail: async (code: string) => {
          held.at(-1)?.reject(rpcError(code));
          await settle();
        },
        /** The realtime reset after a repository signal. */
        signal: async () => {
          bumpRepositorySignal("project");
          await queryClient.cancelQueries({ queryKey: tree });
          // The reset's own read stays held until the test answers it.
          void queryClient.resetQueries({ queryKey: tree }).catch(() => undefined);
          await vi.advanceTimersByTimeAsync(0);
        },
      };
    }

    it("sends one recovery request per opening of a fresh cached tree", async () => {
      await heldTree(treeInput).resolve(listed);
      const ui = picker();
      ui.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(ui.requests()).toBe(0);
      await heldTree(otherTree).fail("FORBIDDEN", "No access");
      expect(ledger().read(treeInput)).toBe("stale");
      ui.recover();
      expect(ui.requests()).toBe(1);
      // A refetch while it is out replaces nothing.
      await queryClient.invalidateQueries({ queryKey: treeKey(treeInput) });
      expect(ui.requests()).toBe(1);
      await ui.fail("TIMEOUT");
      expect(ui.requests()).toBe(1);
      await ui.signal();
      ui.recover();
      expect(ui.requests()).toBe(1);
      ui.rekey(treeAt(6));
      await vi.advanceTimersByTimeAsync(0);
      ui.recover();
      expect(ui.requests()).toBe(1);
      ui.close();
      ui.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(ui.requests()).toBe(2);
    });

    it("spends the opening's request on a reset's read, which does not retry", async () => {
      await heldTree(treeInput).resolve(listed);
      const ui = picker();
      ui.open();
      await ui.signal();
      expect(ui.requests()).toBe(1);
      await ui.fail("TIMEOUT");
      expect(ui.requests()).toBe(1);
      await heldTree(otherTree).fail("FORBIDDEN", "No access");
      ui.recover();
      await vi.advanceTimersByTimeAsync(0);
      expect(ui.requests()).toBe(1);
    });

    it("retries a cold opening's first read, then allows one more request", async () => {
      const ui = picker();
      ui.open();
      await vi.advanceTimersByTimeAsync(0);
      // Every transient failure of the first read is retried, as any first read.
      let sent = 0;
      while (ui.requests() > sent) {
        sent = ui.requests();
        await ui.fail("TIMEOUT");
      }
      expect(sent).toBe(4);
      await ui.signal();
      expect(ui.requests()).toBe(5);
      await ui.fail("TIMEOUT");
      expect(ui.requests()).toBe(5);
      await ui.signal();
      expect(ui.requests()).toBe(5);
    });

    it("sends nothing over a read still out from an earlier opening", async () => {
      await heldTree(treeInput).resolve(listed);
      const ui = picker();
      ui.open();
      await ui.signal();
      await ui.answer(listed);
      ui.recover();
      await heldTree(otherTree).fail("FORBIDDEN", "No access");
      ui.close();
      ui.open();
      ui.recover();
      expect(ui.requests()).toBe(2);
      ui.close();
      ui.open();
      // An invalidation would cancel the read out and send another uncounted.
      await queryClient.invalidateQueries({ queryKey: treeKey(treeInput) });
      ui.recover();
      expect(ui.requests()).toBe(2);
      await ui.fail("TIMEOUT");
      ui.recover();
      expect(ui.requests()).toBe(3);
      await ui.fail("TIMEOUT");
      ui.recover();
      expect(ui.requests()).toBe(3);
    });

    it("keeps each read's retry policy after # closes", async () => {
      const ui = picker();
      ui.open();
      await vi.advanceTimersByTimeAsync(0);
      ui.close();
      await ui.fail("TIMEOUT");
      expect(ui.requests()).toBe(2);
      await ui.answer(listed);
      ui.open();
      await ui.signal();
      expect(ui.requests()).toBe(3);
      ui.close();
      await ui.fail("TIMEOUT");
      expect(ui.requests()).toBe(3);
    });
  });

  it("retries transient failures only", () => {
    expect(retryRepositoryRead(0, rpcError("TIMEOUT"))).toBe(true);
    expect(retryRepositoryRead(0, new Error("Failed to fetch"))).toBe(true);
    expect(retryRepositoryRead(3, rpcError("TIMEOUT"))).toBe(false);
    for (const code of ["BAD_REQUEST", "FORBIDDEN", "NOT_FOUND", "PRECONDITION_FAILED", "CONFLICT"])
      expect(retryRepositoryRead(0, rpcError(code))).toBe(false);
  });
});

describe("task owner picker", () => {
  it("sits in the meta row of a top-level setup task, not on a goal child", () => {
    const owner = mountedSetup().find(({ type }) => type === TaskOwnerSelect).props;
    expect(owner).toMatchObject({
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
    const owner = mountedSetup().find(({ type }) => type === TaskOwnerSelect);
    const render = () => frame(() => callChild(owner));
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
    expect(harness.mount()(() => callChild(owner))).toBeNull();
  });
});
