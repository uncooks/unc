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
  confirm: vi.fn(),
  enqueue: vi.fn(),
  errorToast: vi.fn(),
  fetchSetup: vi.fn<() => Promise<RepositorySetup>>(),
  checkBranch: vi.fn<(input: BranchCheckInput) => Promise<object>>(),
  /** What the mounted branch check reads when it has no answer cached. */
  mountedCheck: vi.fn<(input: BranchCheckInput) => Promise<object>>(),
  branchQuery: vi.fn<(input: BranchCheckInput, options: { enabled: boolean }) => void>(),
  cancelCheck: vi.fn<(input: object) => Promise<void>>(),
  actions: vi.fn<() => object>(),
  /** Another task's setup read, as its mounted query fetches it. */
  fetchOtherSetup: vi.fn<(input: { projectId: string; taskId: string }) => Promise<object>>(),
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
        project: {
          checkBranchExists: {
            fetch: (input: BranchCheckInput, options?: { staleTime?: number }) =>
              queryClient.query({
                queryKey: readKey("checkBranchExists", input),
                queryFn: () => fakes.checkBranch(input),
                staleTime: options?.staleTime ?? 0,
              }),
            cancel: async (input?: object) => {
              if (!input) return;
              await fakes.cancelCheck(input);
              await queryClient.cancelQueries({
                queryKey: readKey("checkBranchExists", input),
                exact: true,
              });
            },
          },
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
          useQuery: (
            input: { projectId: string; taskId: string },
            options: { enabled?: boolean },
          ) =>
            input.projectId === scope.projectId && input.taskId === scope.taskId
              ? {
                  data: repo.cached,
                  isPlaceholderData: false,
                  isError: repo.failed,
                  dataUpdatedAt: repo.updatedAt,
                  errorUpdatedAt: repo.errorAt,
                  fetchStatus: repo.fetching ? "fetching" : "idle",
                }
              : otherSetupQuery(input, options.enabled ?? true),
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
        checkBranchExists: {
          useQuery: (input: BranchCheckInput, options: { enabled: boolean }) => {
            fakes.branchQuery(input, options);
            return cachedRead("checkBranchExists", input, options.enabled, () =>
              fakes.mountedCheck(input),
            );
          },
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
  repositoryDataOutcome,
  repositoryFileUrl,
  repositoryErrorOutcome,
  retryRepositoryRead,
  type RepositoryPairDraft,
  type RepositorySetup,
} from "@/lib/task-repository-pair";
import { bumpRepositorySignal } from "@/lib/repository-signal-generation";
import { repositoryReadWitness } from "@/lib/repository-read-witness";
import { RepositoryTreeBudget } from "@/lib/repository-tree-budget";
import { repositoryAccessKey, repositoryAccessLedger } from "@/lib/repository-access-ledger";
import { resetClientCacheGeneration } from "@/lib/client-cache/generation";
import { signedCommitsBaseMessage } from "@/lib/connection-label";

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
/** The query key tRPC gives a scoped repository read. */
function readKey(procedure: "checkBranchExists" | "listRepoFiles", input: object) {
  return [["project", procedure], { input, type: "query" }];
}
/** One scoped read through the query cache, held until it is answered. */
function heldRead(procedure: "checkBranchExists" | "listRepoFiles", input: object) {
  const answer = Promise.withResolvers<object>();
  const done = queryClient
    .query({ queryKey: readKey(procedure, input), queryFn: () => answer.promise })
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
/**
 * A refusal the cache records at once, as its fetch and error dispatches
 * notify: for a moment no promise can reach.
 */
function refuseAtOnce(input: object, message: string) {
  const cache = queryClient.getQueryCache();
  const query = cache.build(queryClient, { queryKey: readKey("listRepoFiles", input) });
  cache.notify({ type: "updated", query, action: { type: "fetch" } });
  cache.notify({
    type: "updated",
    query,
    action: { type: "error", error: rpcError("FORBIDDEN", message) },
  });
}
/** What a sign-out or sign-in does to repository reads: reset, then dropped. */
function resetAuth() {
  resetClientCacheGeneration();
  queryClient.removeQueries({ queryKey: [["project"]] });
}
/**
 * A mounted read backed by the query cache, as `useQuery` reports it: it
 * reads when enabled with nothing cached (first, or after a reset), and shows
 * whatever the cache holds for its key, imperative reads included.
 */
function cachedRead(
  procedure: "checkBranchExists" | "listRepoFiles",
  input: object,
  enabled: boolean,
  read: () => Promise<object>,
) {
  const queryKey = readKey(procedure, input);
  const cached = queryClient.getQueryState(queryKey);
  if (enabled && (!cached || (cached.status === "pending" && cached.fetchStatus === "idle")))
    void queryClient.query({ queryKey, queryFn: read }).catch(() => undefined);
  const state = queryClient.getQueryState(queryKey);
  return {
    data: state?.data,
    error: state?.error ?? null,
    isError: state?.status === "error",
    dataUpdatedAt: state?.dataUpdatedAt ?? 0,
    errorUpdatedAt: state?.errorUpdatedAt ?? 0,
    fetchStatus: state?.fetchStatus ?? "idle",
  };
}
/**
 * Another task's mounted setup query on the real cache: it reads when enabled
 * with nothing cached, and shows only what the cache holds for its own key.
 */
function otherSetupQuery(input: { projectId: string; taskId: string }, enabled: boolean) {
  const queryKey = [["task", "repositorySetup"], { input, type: "query" }];
  const cached = queryClient.getQueryState(queryKey);
  if (enabled && !cached)
    void queryClient
      .query({ queryKey, queryFn: () => fakes.fetchOtherSetup(input) })
      .catch(() => undefined);
  const state = queryClient.getQueryState(queryKey);
  return {
    data: state?.data,
    isPlaceholderData: false,
    isError: state?.status === "error",
    dataUpdatedAt: state?.dataUpdatedAt ?? 0,
    errorUpdatedAt: state?.errorUpdatedAt ?? 0,
    fetchStatus: state?.fetchStatus ?? "idle",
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
const pinnedRepository = {
  bound: true,
  repoUrl: "https://github.com/o/r",
  gitProvider: "github",
  forgeRepoId: "7" as string | null,
};
let sidebarRepository: typeof pinnedRepository | null = pinnedRepository;
let sidebarArtifacts: SidebarArtifact[] = [];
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
  policyEvidence?: "missing" | "recheck";
}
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
const legacySetup: RepositorySetup = {
  identity: taskIdentity(),
  legacy: true,
  cardChangeSeq: 1,
  remoteId: null,
  baseBranch: "main",
  local: false,
  fixed: false,
  remotes: [],
  baseProvision: null,
};
const convertedSetup: RepositorySetup = {
  identity: { ...taskIdentity(), deliveryCode: "required" },
  legacy: false,
  cardChangeSeq: 5,
  remoteId: originRemote.id,
  baseBranch: "main",
  local: false,
  fixed: false,
  remotes: [originRemote, anotherRemote],
  baseProvision: null,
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
  /** When the mounted setup query last failed. */
  errorAt: 0,
  /** A read is in flight. */
  fetching: false,
  updatedAt: 1,
  branches: new Set<string>(),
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
/** What a scoped branch check answers: the existence of the pair it resolved. */
function checkAnswer(input: BranchCheckInput) {
  const { scope: readScope } = input;
  if (!readScope) return { exists: true };
  const remoteId = readScope.draft?.remoteId ?? readScope.remoteId ?? "";
  const baseBranch = readScope.draft?.baseBranch ?? input.branch;
  const exists = repo.branches.has(`${remoteId}:${baseBranch}`);
  // An existing branch's rule reads as none; a missing one's only through
  // the policy evidence of a saved pair.
  const observed = exists || (input.policyEvidence !== undefined && !readScope.draft);
  return {
    exists,
    remoteId,
    baseBranch,
    requiresSignedCommits: observed ? false : null,
    signingRuleObserved: observed,
  };
}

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
  repo.server = legacySetup;
  repo.cached = legacySetup;
  repo.failed = false;
  repo.errorAt = 0;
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
  confirmSetupNow();
  fakes.checkBranch.mockImplementation((input: BranchCheckInput) =>
    input.scope && input.scope.expectedCardChangeSeq !== repo.server.cardChangeSeq
      ? Promise.reject(rpcError("CONFLICT"))
      : Promise.resolve(checkAnswer(input)),
  );
  fakes.mountedCheck.mockImplementation((input: BranchCheckInput) =>
    Promise.resolve(checkAnswer(input)),
  );
  fakes.cancelCheck.mockResolvedValue(undefined);
  fakes.actions.mockImplementation(() => ({ availableActions: [startAction] }));
  fakes.update.mockImplementation(
    (input: TaskSetupFieldUpdate & { deliverable?: "code" | "answer"; baseBranch?: string }) => {
      if (input.deliverable === "code") task = { ...task, deliveryCode: "required" };
      if (input.deliverable === "answer")
        task = { ...task, deliveryCode: "not_required", baseBranch: null };
      if (input.baseBranch !== undefined) task = { ...task, baseBranch: input.baseBranch || null };
      if (input.brief !== undefined) task = { ...task, brief: input.brief };
      return Promise.resolve({ repositoryPairRevision: null });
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

/** The element the check line's Retry renders as, and a press hands its handler. */
const retryButton: HTMLElement = { focus: vi.fn() } as never;
/** The element the setup line's Retry renders as. */
const setupRetryButton: HTMLElement = { focus: vi.fn() } as never;

function mountedSetup() {
  const frame = harness.mount();
  // Retry controls mount and unmount with their lines, by kind: their
  // effects hand focus on as a line goes.
  const retries = new Map<string, ReturnType<typeof harness.mount>>();
  const syncRetries = (tree: ReactNode) => {
    const nodes = new Map(
      jsxNodes<ElementProps>(tree)
        .filter(({ type }) => typeof type === "function" && type.name === "BaseBranchRetry")
        .map((node) => [(node.props as { testId?: string }).testId ?? "setup", node] as const),
    );
    for (const [kind, retry] of retries) {
      if (nodes.has(kind)) continue;
      retry.unmount();
      retries.delete(kind);
    }
    for (const [kind, node] of nodes) {
      let retry = retries.get(kind);
      if (!retry) {
        retry = harness.mount();
        retries.set(kind, retry);
      }
      retry(() => {
        const button = callChild(node) as ReactElement<{ ref?: { current: object | null } }>;
        if (button.props.ref)
          button.props.ref.current = kind === "setup" ? setupRetryButton : retryButton;
        return button;
      });
    }
  };
  const view = () => {
    const tree = frame(() => callChild(TaskSetupView(scope)));
    syncRetries(tree);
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
      ...(repo.server.legacy ? {} : { expectedCardChangeSeq: repo.server.cardChangeSeq }),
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
    /** `explicit` is Enter; leaving the group is not. */
    onCommit: (explicit: boolean) => void;
    onCancel: () => void;
  }
  interface RetryProps {
    pending: boolean;
    onRetry: (button: HTMLElement) => Promise<void>;
    testId?: string;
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
    repo.server = { ...setup, identity: taskIdentity() };
    repo.cached = repo.server;
    confirmSetupNow();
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
        const pairChanged = remote.id !== server.remoteId || baseBranch !== server.baseBranch;
        repo.server = {
          ...server,
          cardChangeSeq: server.cardChangeSeq + 1,
          remoteId: remote.id,
          baseBranch,
        };
        task = { ...task, baseBranch };
        return Promise.resolve({
          repositoryPairRevision: pairChanged ? server.cardChangeSeq + 1 : null,
        });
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
    const choose = async (next: RepositoryPairDraft, typed = true) => {
      pair().onOpen();
      pair().onChange(next, typed);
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
    const retry = (kind: "setup" | "check") =>
      jsxNodes<ElementProps>(ui.find(() => true))
        .filter(({ type }) => typeof type === "function" && type.name === "BaseBranchRetry")
        .map(({ props }) => {
          const retryProps: RetryProps = props as never;
          return retryProps;
        })
        .find(({ testId }) =>
          kind === "check" ? testId === "task-setup-base-branch-retry" : testId === undefined,
        ) ?? null;
    /** Press a line's Retry, as `retryButton`; resolves once its read settled. */
    const pressRetry = (kind: "setup" | "check") => {
      const control = retry(kind);
      if (!control) throw new Error(`Expected the ${kind} Retry`);
      return control.onRetry(kind === "setup" ? setupRetryButton : retryButton);
    };
    // Where focus is, for a Retry handing it back; and what the Base branch
    // control receives.
    const focus = { activeElement: null as object | null, baseBranch: { focus: vi.fn() } };
    vi.stubGlobal("document", focus);
    const baseRow = () => {
      const { ref }: { ref: { current: object | null } } = ui.find(
        ({ props }) => "data-goal-base-intent" in props,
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

  it.each([true, false])(
    "checks the Type returned by Go's setup read even for a null pair (competing Collab: %s)",
    async (competing) => {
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
        identity: competing
          ? { ...taskIdentity(), kind: "collab", workflowId: "C" }
          : taskIdentity(),
      };
      release.resolve(undefined);
      await ui.settle();
      if (competing) {
        expect(fakes.enqueue).not.toHaveBeenCalled();
        expect(fakes.errorToast).toHaveBeenCalledWith(
          "Task type or workflow changed; reload and retry.",
        );
      } else expectStart(basic);
    },
  );

  it.each(["before dispatch", "during refresh", "unchanged"])(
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

  it.each(["competing pin", "unchanged", "local Other in flight"])(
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

  it.each([
    "competing pin",
    "accepted",
    "refused",
    "refused then replaced",
    "accepted then replaced",
  ])("binds Other to the displayed draft across a held blur save (%s)", async (scenario) => {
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
    if (scenario === "competing pin") {
      replacePin();
      await serveSetup();
      await ui.settle();
    }
    expect(ui.pair().value).toEqual(draft);
    const blurRead = Promise.withResolvers<undefined>();
    fakes.fetchSetup.mockImplementationOnce(async () => {
      await blurRead.promise;
      return serveSetup();
    });
    if (scenario.startsWith("refused")) {
      fakes.update.mockImplementationOnce(() => {
        if (scenario === "refused then replaced") replacePin();
        return Promise.reject(new Error("Branch refused"));
      });
    } else if (scenario === "accepted then replaced") {
      const save = fakes.update.getMockImplementation();
      fakes.update.mockImplementationOnce(async (input: object) => {
        const result = await (save?.(input) as Promise<{ repositoryPairRevision: number | null }>);
        replacePin();
        return result;
      });
    }
    await ui.leave();
    expect(fakes.fetchSetup).toHaveBeenCalledOnce();
    expect(ui.pair().value).toEqual(draft);
    ui.type().onValueChange?.(["answer"]);
    await ui.settle();
    expect(fakes.setTaskKind).not.toHaveBeenCalled();
    if (scenario !== "accepted") {
      ui.go();
      await ui.settle();
    }
    blurRead.resolve(undefined);
    await ui.settle();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    if (scenario === "competing pin") expect(fakes.update).not.toHaveBeenCalled();
    else expect(fakes.update.mock.calls).toEqual([pairWrite(draft.branch, 5)]);
    if (scenario === "competing pin" || scenario.endsWith("then replaced")) {
      expect(fakes.setTaskKind).not.toHaveBeenCalled();
      expect(repo.server).toMatchObject({
        remoteId: "r-another",
        baseBranch: "main",
        identity: { deliveryCode: "required" },
      });
    } else {
      expect(fakes.setTaskKind).toHaveBeenCalledExactlyOnceWith({
        ...kindWrite("answer")[0],
        expectedCardChangeSeq: scenario === "accepted" ? 6 : 5,
      });
      expect(repo.server).toMatchObject({ remoteId: null, baseBranch: null });
    }
  });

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
    await ui.choose({ remoteId: "r-another", branch: "main" }, false);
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

  it("offers Create for a written typed missing branch and consents at the intent's revision", async () => {
    task = { ...task, kind: "goal", workflowId: "goal" };
    serveRepository(convertedSetup);
    const consent = fakes.update.getMockImplementation();
    fakes.update.mockImplementation(
      (input: { expectedCardChangeSeq?: number; goalBaseProvision?: object }) => {
        if (!input.goalBaseProvision) return consent?.(input) as Promise<object>;
        const server = repo.server;
        if (input.expectedCardChangeSeq !== server.cardChangeSeq)
          return Promise.reject(rpcError("CONFLICT"));
        repo.server = {
          ...server,
          cardChangeSeq: server.cardChangeSeq + 1,
          baseProvision: input.goalBaseProvision as RepositorySetup["baseProvision"],
        };
        return Promise.resolve({ repositoryPairRevision: null });
      },
    );
    const ui = pairUi();
    await ui.settle();
    const create = () =>
      jsxNodes<ElementProps & { onClick?: () => void }>(ui.find(() => true)).find(
        ({ props }) => props["data-testid"] === "task-setup-base-branch-create",
      ) ?? null;
    await ui.choose({ remoteId: "r-another", branch: "goal/x-y" });
    // A draft is never consented for.
    expect(create()).toBeNull();
    await ui.commit();
    expect(fakes.update.mock.calls).toEqual([pairWrite("goal/x-y", 5, "r-another")]);
    // The written intent's check asks the policy a missing branch would get.
    expect(fakes.mountedCheck.mock.lastCall?.[0]).toMatchObject({
      branch: "goal/x-y",
      policyEvidence: "missing",
    });
    expect(ui.message()).toBe('Branch "goal/x-y" does not exist on another.');
    expect(ui.goDisabled()).toBe(true);
    const button = create();
    expect(jsxText(button)).toBe("Create from trunk");
    button?.props.onClick?.();
    await ui.settle();
    expect(fakes.update.mock.calls.at(-1)).toEqual([
      {
        ...scope,
        expectedCardChangeSeq: 6,
        goalBaseProvision: { remoteId: "r-another", branch: "goal/x-y", sourceRef: "trunk" },
      },
    ]);
    // The setup reports the grant: the line says so, and Go reads the
    // consented check and starts on a missing branch.
    await ui.settle();
    expect(create()).toBeNull();
    expect(ui.message()).toBe("Will be created from trunk when the goal starts.");
    expect(ui.goDisabled()).toBe(false);
    ui.go();
    await ui.settle();
    expect(fakes.checkBranch.mock.lastCall?.[0]).toMatchObject({
      branch: "goal/x-y",
      policyEvidence: "missing",
    });
    expect(fakes.enqueue).toHaveBeenCalledOnce();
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

  it.each([
    ["Escape after typing another branch", "escape"],
    ["retyping the saved branch", "retype"],
  ] as const)(
    "records no typed intent for a goal's saved missing branch on %s",
    async (_case, edit) => {
      task = { ...task, kind: "goal", workflowId: "goal", baseBranch: "goal/saved" };
      serveRepository({ ...convertedSetup, baseBranch: "goal/saved", remotes: [originRemote] });
      const ui = pairUi();
      await ui.settle();
      const intent = () =>
        jsxNodes<ElementProps & { "data-goal-base-intent"?: string }>(ui.find(() => true)).some(
          ({ props }) => props["data-goal-base-intent"] === "typed",
        );
      const { pair } = ui.branch() as ElementProps & {
        pair?: { onOpen: () => void; onCancel: (openedWith: string) => void };
      };
      if (!pair) throw new Error("Expected the one remote's branch editor");
      expect(ui.message()).toBe('Branch "goal/saved" does not exist on origin.');
      expect(intent()).toBe(false);
      pair.onOpen();
      if (edit === "escape") {
        ui.branch().onChange?.("goal/other");
        await ui.advance();
        (ui.branch() as { pair: typeof pair }).pair.onCancel("goal/saved");
      } else {
        ui.branch().onChange?.("goal/save");
        await ui.advance();
        ui.branch().onChange?.("goal/saved");
      }
      await ui.settle();
      expect(ui.branch()).toMatchObject({ value: "goal/saved" });
      expect(intent()).toBe(false);
      expect(fakes.update).not.toHaveBeenCalled();
      // A reopened saved branch reads no policy, and offers no Create.
      expect(fakes.branchQuery.mock.calls.some(([input]) => input.policyEvidence)).toBe(false);
      expect(
        jsxNodes<ElementProps>(ui.find(() => true)).some(
          ({ props }) => props["data-testid"] === "task-setup-base-branch-create",
        ),
      ).toBe(false);
    },
  );

  it.each([
    ["released after Escape", "escape"],
    ["released after retyping its branch", "retype"],
    ["with no pair revision", "unrevised"],
  ] as const)(
    "records no typed intent from a goal's held autosave reply %s",
    async (_case, edit) => {
      task = { ...task, kind: "goal", workflowId: "goal", baseBranch: "goal/saved" };
      serveRepository({ ...convertedSetup, baseBranch: "goal/saved", remotes: [originRemote] });
      const save = Promise.withResolvers<undefined>();
      const pairWrites = fakes.update.getMockImplementation();
      fakes.update.mockImplementationOnce(async (input: object) => {
        await save.promise;
        const reply = (await pairWrites?.(input)) as object;
        return edit === "unrevised" ? { repositoryPairRevision: null } : reply;
      });
      const ui = pairUi();
      await ui.settle();
      const intent = () =>
        jsxNodes<ElementProps & { "data-goal-base-intent"?: string }>(ui.find(() => true)).some(
          ({ props }) => props["data-goal-base-intent"] === "typed",
        );
      const field = () => {
        const { pair } = ui.branch() as ElementProps & {
          pair?: { onOpen: () => void; onCancel: (openedWith: string) => void };
        };
        if (!pair) throw new Error("Expected the one remote's branch editor");
        return pair;
      };
      field().onOpen();
      ui.branch().onChange?.("goal/other");
      await ui.settle();
      // The autosave is out, held.
      expect(fakes.update).toHaveBeenCalledOnce();
      expect(intent()).toBe(true);
      if (edit === "escape") field().onCancel("goal/saved");
      if (edit === "retype") {
        ui.branch().onChange?.("goal/othe");
        await ui.advance();
        ui.branch().onChange?.("goal/other");
      }
      await ui.advance();
      save.resolve(undefined);
      await ui.settle();
      await ui.settle();
      if (edit === "retype") expect(fakes.update).toHaveBeenCalledOnce();
      // Escape ends the typed intent; otherwise it stays typed, never written.
      expect(intent()).toBe(edit !== "escape");
      expect(fakes.branchQuery.mock.calls.some(([input]) => input.policyEvidence)).toBe(false);
      expect(
        jsxNodes<ElementProps>(ui.find(() => true)).some(
          ({ props }) => props["data-testid"] === "task-setup-base-branch-create",
        ),
      ).toBe(false);
    },
  );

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
    ["with a competing pin", { ...convertedSetup, baseBranch: "develop" }],
    ["without remotes", legacySetup],
  ])("does not bind Go to an unseen converted selection (%s)", async (title, setup) => {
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
    if (title === "with a competing pin")
      repo.server = { ...repo.server, cardChangeSeq: 6, remoteId: "r-another", baseBranch: "main" };
    held.resolve(undefined);
    await ui.settle();
    if (!setup.legacy) {
      expect(fakes.enqueue).not.toHaveBeenCalled();
      expect(fakes.errorToast).toHaveBeenCalledWith(REPOSITORY_CHANGED);
      expect(ui.pair().value).toEqual({ remoteId: repo.server.remoteId, branch: "main" });
      expect(ui.goDisabled()).toBe(false);
      ui.go();
      await ui.settle();
    }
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

  it("holds Go back after its check is refused, until a check Retry grants", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    fakes.checkBranch.mockImplementationOnce(() =>
      Promise.reject(rpcError("NOT_FOUND", "Repository not found")),
    );
    ui.go();
    await ui.settle();
    expect(fakes.enqueue).not.toHaveBeenCalled();
    expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(REPOSITORY_UNVERIFIED);
    expect(ui.goDisabled()).toBe(true);
    expect(ui.message()).toBe("Repository not found");
    await ui.pressRetry("check");
    await ui.settle();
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

  it.each(["before", "after"])(
    "stops Go when a competing pair refresh finishes %s the held verdict",
    async (order) => {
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
      if (order === "before") {
        setupRead.resolve(undefined);
        await serveSetup();
      }
      await ui.advance();
      if (order === "before")
        expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "main" });
      held.resolve(undefined);
      await ui.settle();
      expect(fakes.enqueue).not.toHaveBeenCalled();
      if (order === "after") setupRead.resolve(undefined);
      await ui.settle();
      expect(fakes.errorToast).toHaveBeenCalledWith(
        "Repository selection changed; reload and retry.",
      );
      expect(fakes.enqueue).not.toHaveBeenCalled();
      expect(checkedPairs()).toEqual(["r-origin:main"]);
      expect(ui.pair().value).toEqual({ remoteId: "r-another", branch: "main" });
      ui.go();
      await ui.advance();
      expect(checkedPairs()).toEqual(["r-origin:main", "r-another:main"]);
      expectStart(basic);
    },
  );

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
    fakes.mountedCheck.mockResolvedValue({
      exists: false,
      remoteId: "r-origin",
      baseBranch: "develop",
    });
    const ui = pairUi();
    await ui.settle();
    expect(ui.message()).toBeNull();
    expect(ui.goDisabled()).toBe(false);
  });

  it("requires an explicit Code choice after the first converted setup appears", async () => {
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
    expect(fakes.setTaskKind).not.toHaveBeenCalled();
    expect(ui.type().value).toEqual(["answer"]);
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
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-origin", branch: "main" },
      disabled: false,
    });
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

  it.each([
    ["ready", true],
    ["warning about another branch's signing rule", false],
  ])(
    "disables Code while the default remote is not ready, naming it, and sends nothing (project connection %s)",
    async (_connection, connected) => {
      projectReady = connected;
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
    },
  );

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
    expect(checkedPairs()).toEqual(["r-another:trunk"]);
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
    void ui.pressRetry("setup");
    await ui.settle();
    expect(fakes.fetchSetup.mock.calls.length).toBe(reads + 1);
    expect(ui.pair()).toMatchObject({
      value: { remoteId: "r-another", branch: "release/next" },
      disabled: false,
      held: false,
    });
  });

  it.each([
    ["answers", true],
    ["fails", false],
  ] as const)(
    "keeps the unverified line and hold through a setup Retry canceled by Go whose read %s",
    async (_shape, answers) => {
      serveRepository(convertedSetup);
      const ui = pairUi();
      await ui.settle();
      failSetupRead();
      await ui.settle();
      expect(ui.retry("setup")).toMatchObject({ pending: false });
      const retryRead = Promise.withResolvers<undefined>();
      const goRead = Promise.withResolvers<undefined>();
      fakes.fetchSetup
        .mockImplementationOnce(async () => {
          await retryRead.promise;
          return serveSetup();
        })
        .mockImplementationOnce(async () => {
          await goRead.promise;
          if (!answers) throw rpcError("INTERNAL_SERVER_ERROR");
          return serveSetup();
        });
      const retrying = ui.pressRetry("setup");
      await ui.advance();
      // Go's read cancels the Retry's, which resolves with the cached setup:
      // no answer, so the Retry joins Go's read instead.
      ui.go();
      await ui.advance();
      retryRead.resolve(undefined);
      await ui.advance();
      expect(ui.retry("setup")).toMatchObject({ pending: true });
      expect(ui.pair()).toMatchObject({ held: true });
      expect(fakes.enqueue).not.toHaveBeenCalled();
      goRead.resolve(undefined);
      await retrying;
      await ui.settle();
      if (answers) {
        expect(ui.retry("setup")).toBeNull();
        expect(ui.pair()).toMatchObject({ held: false });
      } else {
        expect(ui.retry("setup")).toMatchObject({ pending: false });
        expect(ui.pair()).toMatchObject({ held: true });
        expect(fakes.update).not.toHaveBeenCalled();
        expect(fakes.enqueue).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["a reset setup", true],
    ["a kept setup", false],
  ])(
    "holds the pair through %s whose Retry is pending, and writes nothing",
    async (_shape, reset) => {
      serveRepository(convertedSetup);
      const ui = pairUi();
      await ui.settle();
      const draft = { remoteId: "r-another", branch: "release/next" };
      ui.pair().onOpen();
      ui.pair().onChange(draft, true);
      if (reset) repo.cached = undefined;
      failSetupRead();
      await ui.settle();
      expect(ui.pair()).toMatchObject({ value: draft, held: true });
      const held = Promise.withResolvers<undefined>();
      fakes.fetchSetup.mockImplementationOnce(async () => {
        await held.promise;
        return serveSetup();
      });
      const retrying = ui.pressRetry("setup");
      await ui.settle();
      expect(ui.retry("setup")).toMatchObject({ pending: true });
      expect(ui.pair()).toMatchObject({ value: draft, held: true });
      // Enter and leaving the group write nothing while held.
      await ui.commit();
      await ui.leave();
      expect(fakes.update).not.toHaveBeenCalled();
      held.resolve(undefined);
      await retrying;
      await ui.settle();
      expect(ui.retry("setup")).toBeNull();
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
      ui.pair().onChange({ remoteId: "r-another", branch: "main" }, true);
      await ui.settle();
      await ui.leave();
      expect(fakes.update.mock.calls).toEqual([
        pairWrite("release/next", 5, "r-another"),
        pairWrite("main", 6, "r-another"),
      ]);
    },
  );

  it.each([
    ["a reset setup", true],
    ["a kept setup", false],
  ])(
    "discards a recovered draft on Escape after the group was left, and Go writes nothing",
    async (_shape, reset) => {
      serveRepository(convertedSetup);
      const ui = pairUi();
      await ui.settle();
      const draft = { remoteId: "r-another", branch: "release/next" };
      ui.pair().onOpen();
      ui.pair().onChange(draft, true);
      if (reset) repo.cached = undefined;
      failSetupRead();
      await ui.settle();
      expect(ui.pair()).toMatchObject({ value: draft, held: true });
      await ui.pressRetry("setup");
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
    },
  );

  describe("one remote's draft held through a setup read", () => {
    const single = () => {
      serveRepository({ ...convertedSetup, remotes: [originRemote] });
      return pairUi();
    };
    const field = (ui: ReturnType<typeof pairUi>) => {
      const { pair } = ui.branch() as ElementProps & {
        pair?: {
          onOpen: () => void;
          onCommit: () => void;
          onCancel: (openedWith: string) => void;
        };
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
      await ui.pressRetry("setup");
      await ui.settle();
      expect(ui.branch()).toMatchObject({ value: "develop", held: false });
      await ui.settle();
      expect(fakes.update).not.toHaveBeenCalled();
      return ui;
    };

    it("saves a draft held through a failed read only on Enter", async () => {
      const ui = await heldDraft();
      field(ui).onCommit();
      await ui.settle();
      expect(fakes.update.mock.calls).toEqual([pairWrite("develop", 5)]);
    });

    it("saves a draft held through a failed read on a new edit", async () => {
      const ui = await heldDraft();
      ui.branch().onChange?.("develop2");
      await ui.settle();
      expect(fakes.update.mock.calls).toEqual([pairWrite("develop2", 5)]);
    });

    it("saves a draft held through a failed read at Go", async () => {
      const ui = await heldDraft();
      ui.go();
      await ui.settle();
      expect(fakes.update.mock.calls).toEqual([pairWrite("develop", 5)]);
      expectStart(basic);
    });

    it("discards a draft held through a failed read on Escape", async () => {
      const ui = await heldDraft();
      field(ui).onCancel("main");
      await ui.settle();
      expect(ui.branch()).toMatchObject({ value: "main" });
      await ui.settle();
      expect(fakes.update).not.toHaveBeenCalled();
    });

    it.each([
      ["typed while the reconnect read is out", false],
      ["typed before it, the debounce ending while it is out", true],
    ])("holds a draft %s", async (_when, typedFirst) => {
      const ui = single();
      await ui.settle();
      const held = Promise.withResolvers<undefined>();
      fakes.fetchSetup.mockImplementationOnce(async () => {
        await held.promise;
        return serveSetup();
      });
      const type = async () => {
        field(ui).onOpen();
        ui.branch().onChange?.("develop");
        await ui.advance();
      };
      if (typedFirst) await type();
      // The cache keeps the setup read before the signal; nothing failed.
      void signalRepository();
      repo.fetching = !typedFirst;
      if (!typedFirst) await type();
      await ui.settle();
      expect(fakes.fetchSetup).toHaveBeenCalledTimes(1);
      expect(ui.branch()).toMatchObject({ value: "develop", held: true });
      expect(fakes.update).not.toHaveBeenCalled();
      repo.fetching = false;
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
    ui.pair().onChange({ remoteId: "r-another", branch: "release/next" }, true);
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
    expect(checkedPairs()).toEqual(["r-another:release/next"]);
    expectStart(basic);
  });

  it("shows a saved switch whose read-back failed, not the older cached pair", async () => {
    serveRepository(convertedSetup);
    const ui = pairUi();
    await ui.settle();
    await ui.choose({ remoteId: "r-another", branch: "main" }, false);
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
    const answer = {
      exists: true,
      remoteId: "r-another",
      baseBranch: "main",
      requiresSignedCommits: false,
      signingRuleObserved: true,
    };
    const listed = { files: [{ path: "README.md" }], remoteId: "r-another", baseBranch: "main" };
    const readScope = { taskId: scope.taskId, expectedCardChangeSeq: 5, remoteId: "r-another" };
    const checkInput = { projectId: scope.projectId, branch: "main", scope: readScope };
    const treeInput = { projectId: scope.projectId, scope: readScope, ref: "main" };
    const accessKey = repositoryAccessKey(scope.projectId, scope.taskId, {
      remoteId: "r-another",
      baseBranch: "main",
    });
    const access = () => repositoryAccessLedger(queryClient).pair(accessKey).state;
    const refused = () => rpcError("FORBIDDEN", "No access");
    /** A repository signal, and the reset of repository reads that follows it. */
    const signal = () => {
      void signalRepository();
      return queryClient.resetQueries({ queryKey: [["project"]] });
    };

    beforeEach(() => {
      serveRepository({ ...convertedSetup, remoteId: "r-another", baseBranch: "main" });
    });

    it("stays denied when a refusal and an older answer settle before any render", async () => {
      const older = heldRead("checkBranchExists", checkInput);
      await heldRead("listRepoFiles", treeInput).fail("FORBIDDEN", "No access");
      await older.resolve(answer);
      const ui = pairUi();
      await ui.settle();
      expect(fakes.mountedCheck).not.toHaveBeenCalled();
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
      expect(ui.goDisabled()).toBe(true);
      expect(ui.message()).toBe("No access");
      expect(ui.retry("check")).toMatchObject({ pending: false });
      // The `#` picker lists a tree only once its own answer counts.
      expect(repositoryAccessLedger(queryClient).read("listRepoFiles", treeInput)).toBe("refused");
      expect(fakes.checkBranch).not.toHaveBeenCalled();
    });

    it("recovers on a check Retry, and keeps access through a later timeout or failure", async () => {
      fakes.mountedCheck.mockRejectedValueOnce(refused());
      const ui = pairUi();
      await ui.settle();
      expect(ui.goDisabled()).toBe(true);
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
      await ui.pressRetry("check");
      await ui.settle();
      expect(access()).toBe("granted");
      expect(ui.goDisabled()).toBe(false);
      expect(ui.editor()).toMatchObject({ fileLinks: live });
      expect(ui.message()).toBeNull();
      for (const code of ["TIMEOUT", "INTERNAL_SERVER_ERROR"]) {
        await heldRead("checkBranchExists", checkInput).fail(code, `Check failed: ${code}`);
        await ui.settle();
        expect(access()).toBe("granted");
        expect(ui.goDisabled()).toBe(false);
        expect(ui.editor()).toMatchObject({ fileLinks: live });
        expect(ui.message()).toBe(`Check failed: ${code}`);
        expect(ui.retry("check")).toMatchObject({ pending: false });
      }
    });

    it("keeps a failed first check's line and Retry while Retry reads, then starts", async () => {
      fakes.mountedCheck.mockRejectedValueOnce(
        rpcError("INTERNAL_SERVER_ERROR", "Provider failed"),
      );
      const ui = pairUi();
      await ui.settle();
      expect(ui.message()).toBe("Provider failed");
      expect(ui.goDisabled()).toBe(false);
      const held = Promise.withResolvers<object>();
      fakes.checkBranch.mockImplementationOnce(() => held.promise);
      const retrying = ui.pressRetry("check");
      await ui.advance();
      // The read from idle clears the cached error; the line stays as it was.
      expect(queryClient.getQueryState(readKey("checkBranchExists", checkInput))?.error).toBeNull();
      expect(ui.message()).toBe("Provider failed");
      expect(ui.retry("check")).toMatchObject({ pending: true });
      held.resolve(answer);
      await retrying;
      await ui.settle();
      expect(ui.message()).toBeNull();
      expect(ui.retry("check")).toBeNull();
      expect(ui.editor()).toMatchObject({ fileLinks: live });

      // Go's own check fails: a recoverable stop that leaves access as it was.
      fakes.checkBranch.mockRejectedValueOnce(rpcError("INTERNAL_SERVER_ERROR", "Provider failed"));
      ui.go();
      await ui.settle();
      expect(fakes.enqueue).not.toHaveBeenCalled();
      expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(REPOSITORY_UNVERIFIED);
      expect(ui.goDisabled()).toBe(false);
      expect(ui.editor()).toMatchObject({ fileLinks: live });
      expect(ui.message()).toBe("Provider failed");
      expect(ui.retry("check")).toMatchObject({ pending: false });
      ui.go();
      await ui.settle();
      expectStart(basic);
    });

    it("keeps focus on a check Retry whose read fails again, over an older grant", async () => {
      const ui = pairUi();
      await ui.settle();
      ui.baseRow();
      expect(access()).toBe("granted");
      // Go's own check fails: its line and Retry show, access stays granted.
      fakes.checkBranch.mockRejectedValueOnce(rpcError("INTERNAL_SERVER_ERROR", "Provider failed"));
      ui.go();
      await ui.settle();
      expect(ui.retry("check")).toMatchObject({ pending: false });
      // A keyboard Retry fails the same way: the Retry stays, and so does focus.
      fakes.checkBranch.mockRejectedValueOnce(rpcError("INTERNAL_SERVER_ERROR", "Provider failed"));
      ui.focus.activeElement = retryButton;
      await ui.pressRetry("check");
      await ui.settle();
      expect(access()).toBe("granted");
      expect(ui.retry("check")).toMatchObject({ pending: false });
      expect(ui.message()).toBe("Provider failed");
      expect(ui.focus.baseBranch.focus).not.toHaveBeenCalled();
      // The next one answers: the line goes, and focus moves to the branch.
      await ui.pressRetry("check");
      await ui.settle();
      expect(ui.retry("check")).toBeNull();
      expect(ui.focus.baseBranch.focus).toHaveBeenCalledTimes(1);
    });

    it("stops Go on a refusal that arrives while its check is read, then times out", async () => {
      const ui = pairUi();
      await ui.settle();
      expect(access()).toBe("granted");
      const held = Promise.withResolvers<object>();
      fakes.checkBranch.mockImplementationOnce(() => held.promise);
      ui.go();
      await ui.advance();
      expect(fakes.checkBranch).toHaveBeenCalledTimes(1);
      await heldRead("listRepoFiles", treeInput).fail("FORBIDDEN", "No access");
      held.reject(rpcError("TIMEOUT", "The provider did not answer"));
      await ui.settle();
      expect(fakes.enqueue).not.toHaveBeenCalled();
      expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith("No access");
      expect(ui.goDisabled()).toBe(true);
      expect(ui.message()).toBe("No access");
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
    });

    it("asks again when Go's check answers after a newer refusal", async () => {
      const ui = pairUi();
      await ui.settle();
      const held = Promise.withResolvers<object>();
      fakes.checkBranch.mockImplementationOnce(() => held.promise);
      ui.go();
      await ui.advance();
      await heldRead("listRepoFiles", treeInput).fail("FORBIDDEN", "No access");
      held.resolve(answer);
      await ui.settle();
      // The answer was asked before the refusal: the barrier checks again,
      // and that answer, asked after it, grants.
      expect(fakes.checkBranch).toHaveBeenCalledTimes(2);
      expect(access()).toBe("granted");
      expect(fakes.errorToast).not.toHaveBeenCalled();
      expectStart(basic);
    });

    it.each([
      ["a missing branch", { exists: false }, { exists: true }, true],
      ["an existing branch", { exists: true }, { exists: false }, false],
      ["the signing rule", null, { exists: true }, true],
    ] as const)(
      "reads %s answered before a refusal again at Go, though access recovered meanwhile",
      async (_shape, stale, fresh, starts) => {
        const ui = pairUi();
        await ui.settle();
        const held = Promise.withResolvers<object>();
        fakes.checkBranch
          .mockImplementationOnce(() => held.promise)
          .mockResolvedValue({ ...answer, ...fresh });
        ui.go();
        await ui.advance();
        // Refused, then a tree read asked after the refusal grants again.
        await heldRead("listRepoFiles", treeInput).fail("FORBIDDEN", "No access");
        await heldRead("listRepoFiles", treeInput).resolve(listed);
        expect(access()).toBe("granted");
        if (stale) held.resolve({ ...answer, ...stale });
        else held.reject(rpcError("BAD_REQUEST", signedCommitsBaseMessage("main")));
        await ui.settle();
        // Go's answer is outdated whatever access says now: it reads again,
        // once, and that answer decides.
        expect(fakes.checkBranch).toHaveBeenCalledTimes(2);
        if (starts) {
          expect(fakes.errorToast).not.toHaveBeenCalled();
          expectStart(basic);
        } else {
          expect(fakes.enqueue).not.toHaveBeenCalled();
          expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(
            'Branch "main" does not exist on another.',
          );
        }
      },
    );

    it.each([
      [
        "a missing branch",
        { ...answer, exists: false },
        'Branch "main" does not exist on another.',
      ],
      ["the signing rule", null, signedCommitsBaseMessage("main")],
    ] as const)(
      "starts nothing on Go's check canceled by a check Retry; Retry's %s decides",
      async (_shape, retried, stop) => {
        const ui = pairUi();
        await ui.settle();
        // A cached positive answer, then a recoverable failure: line and Retry.
        await heldRead("checkBranchExists", checkInput).fail(
          "TIMEOUT",
          "The provider did not answer",
        );
        await ui.settle();
        expect(ui.retry("check")).toMatchObject({ pending: false });
        const goRead = Promise.withResolvers<object>();
        const retryRead = Promise.withResolvers<object>();
        fakes.checkBranch
          .mockImplementationOnce(() => goRead.promise)
          .mockImplementationOnce(() => retryRead.promise);
        ui.go();
        await ui.advance();
        // The check Retry cancels Go's read, which resolves with the cached
        // positive answer: no answer was read, so Go asks again.
        const retrying = ui.pressRetry("check");
        await ui.advance();
        expect(fakes.enqueue).not.toHaveBeenCalled();
        if (retried) retryRead.resolve(retried);
        else retryRead.reject(rpcError("BAD_REQUEST", stop));
        goRead.resolve(answer);
        await retrying;
        await ui.settle();
        expect(fakes.enqueue).not.toHaveBeenCalled();
        expect(fakes.errorToast).toHaveBeenCalledWith(stop);
      },
    );

    it("stops Go when a refusal outdates its check twice", async () => {
      const ui = pairUi();
      await ui.settle();
      const first = Promise.withResolvers<object>();
      const second = Promise.withResolvers<object>();
      fakes.checkBranch
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise);
      ui.go();
      await ui.advance();
      for (const held of [first, second]) {
        await heldRead("listRepoFiles", treeInput).fail("FORBIDDEN", "No access");
        await heldRead("listRepoFiles", treeInput).resolve(listed);
        held.resolve(answer);
        await ui.settle();
      }
      for (let pass = 0; pass < 3; pass += 1) await ui.settle();
      // Go read twice and stopped; the row then reads its outdated check once
      // on its own, and nothing asks again.
      expect(fakes.checkBranch).toHaveBeenCalledTimes(3);
      const [, , rowRecheck] = fakes.checkBranch.mock.invocationCallOrder;
      const [stopped] = fakes.errorToast.mock.invocationCallOrder;
      expect(rowRecheck).toBeGreaterThan(stopped ?? Infinity);
      expect(fakes.enqueue).not.toHaveBeenCalled();
      expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(REPOSITORY_UNVERIFIED);
      expect(ui.message()).toBeNull();
      expect(ui.goDisabled()).toBe(false);
    });

    it("queues no start when a refusal lands between the verdict and the queue", async () => {
      const ui = pairUi();
      await ui.settle();
      fakes.actions.mockImplementationOnce(() => {
        refuseAtOnce(treeInput, "No access");
        return { availableActions: [startAction] };
      });
      ui.go();
      await ui.settle();
      // The barrier starts over: its second check, asked after the refusal,
      // grants, and only then is the start queued.
      expect(fakes.checkBranch).toHaveBeenCalledTimes(2);
      const [, second] = fakes.checkBranch.mock.invocationCallOrder;
      const [queued] = fakes.enqueue.mock.invocationCallOrder;
      expect(queued).toBeGreaterThan(second ?? Infinity);
      expectStart(basic);
    });

    it("checks again once when a tree grants after a refused check; Retry asks after that", async () => {
      const branchRefused = () => rpcError("BAD_REQUEST", "Branch refused");
      fakes.mountedCheck.mockRejectedValueOnce(branchRefused());
      const ui = pairUi();
      await ui.settle();
      expect(ui.goDisabled()).toBe(true);
      fakes.checkBranch.mockRejectedValueOnce(branchRefused());
      await heldRead("listRepoFiles", treeInput).resolve(listed);
      await ui.settle();
      // The automatic check is refused again: denied.
      expect(fakes.checkBranch).toHaveBeenCalledTimes(1);
      expect(access()).toBe("denied");
      expect(ui.goDisabled()).toBe(true);
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
      // A tree granting again asks no further check; the refusal stays shown.
      await heldRead("listRepoFiles", treeInput).resolve(listed);
      for (let pass = 0; pass < 3; pass += 1) await ui.settle();
      expect(fakes.checkBranch).toHaveBeenCalledTimes(1);
      expect(ui.goDisabled()).toBe(true);
      expect(ui.message()).toBe("Branch refused");
      await ui.pressRetry("check");
      await ui.settle();
      expect(fakes.checkBranch).toHaveBeenCalledTimes(2);
      expect(ui.goDisabled()).toBe(false);
      expect(ui.editor()).toMatchObject({ fileLinks: live });
      expect(ui.message()).toBeNull();
    });

    it("lets a missing-branch answer asked before a refusal block nothing", async () => {
      const held = Promise.withResolvers<object>();
      fakes.mountedCheck.mockImplementationOnce(() => held.promise);
      const ui = pairUi();
      await ui.settle();
      await heldRead("listRepoFiles", treeInput).fail("FORBIDDEN", "No access");
      held.resolve({ ...answer, exists: false });
      await ui.settle();
      expect(ui.message()).toBe("No access");
      // Access comes back: the check is read once more on its own.
      const recheck = Promise.withResolvers<object>();
      fakes.checkBranch.mockImplementationOnce(() => recheck.promise);
      await heldRead("listRepoFiles", treeInput).resolve(listed);
      await ui.settle();
      expect(fakes.checkBranch).toHaveBeenCalledTimes(1);
      expect(ui.message()).toBeNull();
      expect(ui.goDisabled()).toBe(false);
      recheck.resolve(answer);
      await ui.settle();
      expect(ui.message()).toBeNull();
      expect(ui.goDisabled()).toBe(false);
      expect(fakes.checkBranch).toHaveBeenCalledTimes(1);
    });

    it("offers Retry on a check left stale once its automatic read is spent", async () => {
      fakes.mountedCheck.mockResolvedValueOnce({ ...answer, exists: false });
      const ui = pairUi();
      await ui.settle();
      expect(ui.message()).toBe('Branch "main" does not exist on another.');
      await heldRead("listRepoFiles", treeInput).fail("FORBIDDEN", "No access");
      const recheck = Promise.withResolvers<object>();
      fakes.checkBranch.mockImplementationOnce(() => recheck.promise);
      await heldRead("listRepoFiles", treeInput).resolve(listed);
      await ui.settle();
      expect(fakes.checkBranch).toHaveBeenCalledTimes(1);
      // Refused again while the automatic read is out: its answer is stale.
      await heldRead("listRepoFiles", treeInput).fail("FORBIDDEN", "No access");
      recheck.resolve(answer);
      await ui.settle();
      expect(ui.goDisabled()).toBe(true);
      await heldRead("listRepoFiles", treeInput).resolve(listed);
      for (let pass = 0; pass < 3; pass += 1) await ui.settle();
      expect(fakes.checkBranch).toHaveBeenCalledTimes(1);
      expect(ui.message()).toBe("Branch not checked");
      expect(ui.goDisabled()).toBe(false);
      await ui.pressRetry("check");
      await ui.settle();
      expect(fakes.checkBranch).toHaveBeenCalledTimes(2);
      expect(ui.message()).toBeNull();
      expect(ui.retry("check")).toBeNull();
    });

    it.each([
      ["gone", false],
      ["still there", true],
    ])(
      "retains a signing veto across a concurrent refusal; Retry finds the rule %s",
      async (_rule, current) => {
        const policy = () => rpcError("BAD_REQUEST", signedCommitsBaseMessage("main"));
        const ui = pairUi();
        await ui.settle();
        ui.baseRow();
        await heldRead("listRepoFiles", treeInput).fail("FORBIDDEN", "No access");
        const recheck = Promise.withResolvers<object>();
        fakes.checkBranch.mockImplementationOnce(() => recheck.promise);
        await heldRead("listRepoFiles", treeInput).resolve(listed);
        await ui.settle();
        expect(fakes.checkBranch).toHaveBeenCalledTimes(1);
        // A concurrent tree refusal invalidates a clear but not a veto.
        await heldRead("listRepoFiles", treeInput).fail("FORBIDDEN", "No access");
        recheck.reject(policy());
        await ui.settle();
        expect(ui.goDisabled()).toBe(true);
        await heldRead("listRepoFiles", treeInput).resolve(listed);
        for (let pass = 0; pass < 3; pass += 1) await ui.settle();
        expect(fakes.checkBranch).toHaveBeenCalledTimes(1);
        expect(ui.message()).toBe(signedCommitsBaseMessage("main"));
        expect(ui.retry("check")).not.toBeNull();
        expect(ui.goDisabled()).toBe(true);
        // A keyboard Retry: a gone rule drops the line, so focus moves on; a
        // rule still there keeps it, with Retry as a Recheck of the branch.
        if (current) fakes.checkBranch.mockRejectedValueOnce(policy());
        ui.focus.activeElement = retryButton;
        await ui.pressRetry("check");
        await ui.settle();
        expect(fakes.checkBranch).toHaveBeenCalledTimes(2);
        expect(ui.focus.baseBranch.focus).toHaveBeenCalledTimes(current ? 0 : 1);
        expect(ui.retry("check") !== null).toBe(current);
        if (current) {
          fakes.checkBranch.mockRejectedValueOnce(policy());
          await ui.pressRetry("check");
          await ui.settle();
          expect(fakes.checkBranch.mock.lastCall?.[0]).toMatchObject({
            branch: "main",
            policyEvidence: "recheck",
          });
        }
        expect(ui.message()).toBe(current ? signedCommitsBaseMessage("main") : null);
        expect(ui.goDisabled()).toBe(current);
      },
    );

    it.each([
      ["still on Retry", true],
      ["moved on", false],
    ])("hands focus to the Base branch control only when it is %s", async (_where, stays) => {
      fakes.mountedCheck.mockRejectedValueOnce(
        rpcError("INTERNAL_SERVER_ERROR", "Provider failed"),
      );
      const ui = pairUi();
      await ui.settle();
      ui.baseRow();
      const held = Promise.withResolvers<object>();
      fakes.checkBranch.mockImplementationOnce(() => held.promise);
      ui.focus.activeElement = retryButton;
      const retrying = ui.pressRetry("check");
      await ui.advance();
      if (!stays) ui.focus.activeElement = { other: true };
      held.resolve(answer);
      await retrying;
      // The answered line goes: its Retry hands focus on as it unmounts.
      await ui.settle();
      expect(ui.retry("check")).toBeNull();
      expect(ui.focus.baseBranch.focus).toHaveBeenCalledTimes(stays ? 1 : 0);
    });

    it.each([
      ["a signal", false, true],
      ["a signal after a failed setup refresh", true, true],
      ["a signal, focus moved meanwhile", false, false],
    ] as const)(
      "keeps a held keyboard check Retry mounted and focused through %s",
      async (_shape, failedFirst, stays) => {
        fakes.mountedCheck.mockRejectedValueOnce(
          rpcError("INTERNAL_SERVER_ERROR", "Provider failed"),
        );
        const ui = pairUi();
        await ui.settle();
        ui.baseRow();
        const held = Promise.withResolvers<object>();
        fakes.checkBranch.mockImplementation(() => held.promise);
        ui.focus.activeElement = retryButton;
        const retrying = ui.pressRetry("check");
        await ui.advance();
        if (failedFirst) failSetupRead();
        const setupRead = Promise.withResolvers<undefined>();
        fakes.fetchSetup.mockImplementationOnce(async () => {
          await setupRead.promise;
          return serveSetup();
        });
        await signal();
        await ui.settle();
        // No pair is readable while the setup is read again: the line, its
        // pending Retry and focus stay.
        expect(ui.retry("check")).toMatchObject({ pending: true });
        expect(ui.message()).toBe("Provider failed");
        if (failedFirst) expect(ui.retry("setup")).not.toBeNull();
        expect(ui.focus.baseBranch.focus).not.toHaveBeenCalled();
        if (!stays) ui.focus.activeElement = { other: true };
        held.resolve(answer);
        await retrying;
        setupRead.resolve(undefined);
        await ui.settle();
        expect(ui.retry("check")).toBeNull();
        expect(ui.focus.baseBranch.focus).toHaveBeenCalledTimes(stays ? 1 : 0);
      },
    );

    it("withdraws even a captured setup link during a local readiness refresh without a branch probe", async () => {
      // The mounted observer exposes the cache's structurally shared answer.
      repo.cached = queryClient.getQueryData<RepositorySetup>(setupKey);
      const ui = pairUi();
      await ui.settle();
      const link = ui.editor().fileLinks;
      if (!link || link === "inert") throw new Error("Missing file link");
      expect(repositoryFileUrl(link, "README.md")).toBe(live.webUrl + "/blob/main/README.md");
      const checks = fakes.mountedCheck.mock.calls.length;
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
      expect(fakes.mountedCheck).toHaveBeenCalledTimes(checks);
    });

    it("counts no grant from before a repository signal", async () => {
      const ui = pairUi();
      await ui.settle();
      expect(ui.editor()).toMatchObject({ fileLinks: live });
      const held = Promise.withResolvers<object>();
      fakes.mountedCheck.mockImplementationOnce(() => held.promise);
      await signal();
      await ui.settle();
      expect(fakes.mountedCheck).toHaveBeenCalledTimes(2);
      expect(access()).toBe("unknown");
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
      held.resolve(answer);
      await ui.settle();
      expect(access()).toBe("granted");
      expect(ui.editor()).toMatchObject({ fileLinks: live });
      expect(ui.goDisabled()).toBe(false);
    });

    it.each([
      ["lifted", true],
      ["standing", false],
    ])("keeps a %s refusal through a signal and a timeout", async (_refusal, lifted) => {
      fakes.mountedCheck.mockRejectedValueOnce(refused());
      const ui = pairUi();
      await ui.settle();
      if (lifted) {
        await ui.pressRetry("check");
        await ui.settle();
        expect(access()).toBe("granted");
      }
      fakes.mountedCheck.mockRejectedValueOnce(rpcError("TIMEOUT", "The provider did not answer"));
      await signal();
      await ui.settle();
      expect(access()).toBe(lifted ? "unknown" : "denied");
      expect(ui.goDisabled()).toBe(!lifted);
      expect(ui.message()).toBe(lifted ? "The provider did not answer" : "No access");
    });

    it.each([
      ["denied", true],
      ["granted", false],
    ])("forgets a %s pair at an auth reset", async (_state, denied) => {
      if (denied) fakes.mountedCheck.mockRejectedValueOnce(refused());
      const ui = pairUi();
      await ui.settle();
      expect(access()).toBe(denied ? "denied" : "granted");
      const late = heldRead("listRepoFiles", treeInput);
      fakes.mountedCheck.mockRejectedValueOnce(rpcError("TIMEOUT", "The provider did not answer"));
      resetAuth();
      await ui.settle();
      // An answer asked for the previous user counts for nobody.
      if (denied) await late.resolve(listed);
      else await late.fail("FORBIDDEN", "No access");
      await ui.settle();
      expect(access()).toBe("unknown");
      expect(ui.goDisabled()).toBe(false);
      expect(ui.editor()).toMatchObject({ fileLinks: "inert" });
    });
  });

  describe("goal base creation consent", () => {
    type SetupUi = ReturnType<typeof pairUi>;
    const typed = { remoteId: "r-another", branch: "feat/x-y" };
    const pairScope = (seq: number) => ({
      taskId: scope.taskId,
      expectedCardChangeSeq: seq,
      remoteId: "r-another",
    });
    /** The scoped check of B's `branch` at setup revision `seq`. */
    const checkOf = (seq: number, policyEvidence?: "missing" | "recheck", branch = "feat/x-y") => ({
      projectId: scope.projectId,
      branch,
      scope: pairScope(seq),
      ...(policyEvidence ? { policyEvidence } : {}),
    });
    const grant = { remoteId: "r-another", branch: "feat/x-y", sourceRef: "trunk" };
    const missingLine = 'Branch "feat/x-y" does not exist on another.';
    const grantLine = "Will be created from trunk when the goal starts.";
    const signing = (branch = "feat/x-y") =>
      rpcError("BAD_REQUEST", signedCommitsBaseMessage(branch));
    const timeout = () => rpcError("TIMEOUT", "The provider did not answer");
    const uncertain = {
      exists: false,
      remoteId: "r-another",
      baseBranch: "feat/x-y",
      requiresSignedCommits: null,
      signingRuleObserved: false,
    };
    const clear = { ...uncertain, requiresSignedCommits: false, signingRuleObserved: true };

    /** The server's consent: a grant at the card revision, from B's default now. */
    const serveConsent = () => {
      const pairWrites = fakes.update.getMockImplementation();
      fakes.update.mockImplementation(
        (input: {
          expectedCardChangeSeq?: number;
          goalBaseProvision?: RepositorySetup["baseProvision"];
        }) => {
          const consent = input.goalBaseProvision;
          if (!consent) return pairWrites?.(input) as Promise<object>;
          const server = repo.server;
          const remote = server.remotes.find(({ id }) => id === consent.remoteId);
          if (
            input.expectedCardChangeSeq !== server.cardChangeSeq ||
            remote?.defaultBranch !== consent.sourceRef
          )
            return Promise.reject(rpcError("CONFLICT", "Repository selection changed"));
          repo.server = {
            ...server,
            cardChangeSeq: server.cardChangeSeq + 1,
            baseProvision: consent,
          };
          return Promise.resolve({ repositoryPairRevision: null });
        },
      );
    };
    const consents = () =>
      fakes.update.mock.calls.filter((call: object[]) =>
        call.some((input) => "goalBaseProvision" in input),
      );
    const createButton = (ui: SetupUi) =>
      jsxNodes<ElementProps>(ui.find(() => true)).find(
        ({ props }) => props["data-testid"] === "task-setup-base-branch-create",
      ) ?? null;
    const rowCheck = () => fakes.branchQuery.mock.lastCall?.[0];

    /** A standalone goal on B with `feat/x-y` typed and saved, at revision 6. */
    const typedGoal = async (commit = true) => {
      task = { ...task, kind: "goal", workflowId: "goal" };
      serveRepository(convertedSetup);
      serveConsent();
      const ui = pairUi();
      await ui.settle();
      await ui.choose(typed);
      if (commit) await ui.commit();
      return ui;
    };
    /** A goal saved on B's missing `feat/x-y` with its creation granted, at revision 5. */
    const grantedGoal = async (rowAnswer?: () => Promise<object>) => {
      task = { ...task, kind: "goal", workflowId: "goal", baseBranch: "feat/x-y" };
      serveRepository({
        ...convertedSetup,
        remoteId: "r-another",
        baseBranch: "feat/x-y",
        baseProvision: grant,
      });
      serveConsent();
      if (rowAnswer) fakes.mountedCheck.mockImplementationOnce(rowAnswer);
      const ui = pairUi();
      await ui.settle();
      return ui;
    };
    /** A regular Code task saved on B's `branch`. */
    const codeTask = async (branch: string, rowAnswer?: () => Promise<object>) => {
      task = { ...task, baseBranch: branch };
      serveRepository({ ...convertedSetup, remoteId: "r-another", baseBranch: branch });
      if (rowAnswer) fakes.mountedCheck.mockImplementationOnce(rowAnswer);
      const ui = pairUi();
      await ui.settle();
      return ui;
    };
    /** A repository signal and the reset of repository reads that follows it. */
    const signalAndReset = async (ui: SetupUi) => {
      void signalRepository();
      await queryClient.resetQueries({ queryKey: [["project"]] });
      await ui.settle();
    };

    it.each(["Escape", "a card change"] as const)(
      "reads the missing branch's policy for the written intent only, until %s",
      async (end) => {
        const ui = await typedGoal();
        expect(rowCheck()).toEqual(checkOf(6, "missing"));
        expect(createButton(ui)).not.toBeNull();
        if (end === "Escape") {
          ui.pair().onOpen();
          ui.pair().onChange({ remoteId: "r-another", branch: "feat/other" }, true);
          await ui.advance();
          ui.pair().onCancel();
        } else {
          repo.server = { ...repo.server, cardChangeSeq: 7 };
          shownCard = 7;
        }
        await ui.settle();
        expect(rowCheck()).toEqual(checkOf(end === "Escape" ? 6 : 7));
        expect(createButton(ui)).toBeNull();
        expect(ui.message()).toBe(missingLine);
      },
    );

    it.each([
      ["an observed clear policy", clear],
      ["no policy observed", uncertain],
    ])("starts a granted goal on its missing branch, read with %s", async (_policy, answer) => {
      const ui = await grantedGoal();
      expect(rowCheck()).toEqual(checkOf(5));
      expect(ui.message()).toBe(grantLine);
      expect(createButton(ui)).toBeNull();
      expect(ui.goDisabled()).toBe(false);
      fakes.checkBranch.mockResolvedValueOnce(answer);
      ui.go();
      await ui.settle();
      expect(fakes.checkBranch.mock.calls).toEqual([[checkOf(5, "missing")]]);
      expect(fakes.enqueue).toHaveBeenCalledOnce();
      expect(consents()).toEqual([]);
    });

    it("stops a granted goal whose consented read loses coverage, and starts after Retry", async () => {
      const ui = await grantedGoal();
      const held = Promise.withResolvers<object>();
      fakes.checkBranch.mockImplementationOnce(() => held.promise);
      ui.go();
      await ui.advance();
      held.reject(rpcError("FORBIDDEN", "No credential covers another"));
      await ui.settle();
      expect(fakes.enqueue).not.toHaveBeenCalled();
      expect(ui.message()).toBe("No credential covers another");
      expect(ui.goDisabled()).toBe(true);
      await ui.pressRetry("check");
      await ui.settle();
      expect(ui.message()).toBe(grantLine);
      ui.go();
      await ui.settle();
      expect(fakes.enqueue).toHaveBeenCalledOnce();
    });

    it.each<[string, () => Promise<SetupUi>, string | null, boolean, number]>([
      [
        "no grant: Go's existing answer released after a newer typed missing one",
        async () => {
          // No check of feat/x-y answers before Go: no verdict holds it back.
          fakes.mountedCheck.mockImplementation((input) =>
            input.branch === "feat/x-y"
              ? Promise.reject(timeout())
              : Promise.resolve(checkAnswer(input)),
          );
          const ui = await typedGoal();
          const goRead = Promise.withResolvers<object>();
          fakes.checkBranch.mockImplementationOnce(() => goRead.promise);
          ui.go();
          await ui.advance();
          await ui.pressRetry("check");
          goRead.resolve({ ...clear, exists: true });
          await ui.settle();
          expect(createButton(ui)).not.toBeNull();
          return ui;
        },
        missingLine,
        false,
        0,
      ],
      [
        "no grant: Go's newer existing answer, the older typed missing one released after",
        async () => {
          // No check of feat/x-y answers before Go: no verdict holds it back.
          fakes.mountedCheck.mockImplementation((input) =>
            input.branch === "feat/x-y"
              ? Promise.reject(timeout())
              : Promise.resolve(checkAnswer(input)),
          );
          const ui = await typedGoal();
          const typedRead = Promise.withResolvers<object>();
          fakes.checkBranch
            .mockImplementationOnce(() => typedRead.promise)
            .mockResolvedValueOnce({ ...clear, exists: true });
          const retrying = ui.pressRetry("check");
          await ui.advance();
          ui.go();
          await ui.settle();
          expect(fakes.enqueue).toHaveBeenCalledOnce();
          typedRead.resolve(clear);
          await retrying;
          await ui.settle();
          expect(createButton(ui)).toBeNull();
          return ui;
        },
        null,
        false,
        1,
      ],
      [
        "grant: Go's consented permission held, Retry's signing error, Go released",
        async () => {
          const ui = await grantedGoal(() => Promise.reject(timeout()));
          expect(ui.message()).toBe("The provider did not answer");
          const goRead = Promise.withResolvers<object>();
          fakes.checkBranch
            .mockImplementationOnce(() => goRead.promise)
            .mockRejectedValue(signing());
          ui.go();
          await ui.advance();
          await ui.pressRetry("check");
          goRead.resolve(clear);
          await ui.settle();
          return ui;
        },
        signedCommitsBaseMessage("feat/x-y"),
        true,
        0,
      ],
      [
        "grant line, then Go's consented signing error",
        async () => {
          const ui = await grantedGoal();
          expect(ui.message()).toBe(grantLine);
          fakes.checkBranch.mockRejectedValueOnce(signing());
          ui.go();
          await ui.settle();
          expect(fakes.errorToast).toHaveBeenCalledWith(signedCommitsBaseMessage("feat/x-y"));
          return ui;
        },
        signedCommitsBaseMessage("feat/x-y"),
        true,
        0,
      ],
      [
        "grant vetoed, rule removed: Retry rechecks once, clear, then Go",
        async () => {
          const ui = await grantedGoal(() => Promise.reject(signing()));
          expect(ui.message()).toBe(signedCommitsBaseMessage("feat/x-y"));
          expect(ui.goDisabled()).toBe(true);
          await ui.pressRetry("check");
          await ui.settle();
          expect(fakes.checkBranch.mock.calls).toEqual([[checkOf(5, "recheck")]]);
          expect(ui.message()).toBe(grantLine);
          expect(fakes.enqueue).not.toHaveBeenCalled();
          ui.go();
          await ui.settle();
          return ui;
        },
        grantLine,
        false,
        1,
      ],
      [
        "grant vetoed: Retry's recheck answers uncertain",
        async () => {
          const ui = await grantedGoal(() => Promise.reject(signing()));
          fakes.checkBranch.mockResolvedValueOnce(uncertain);
          await ui.pressRetry("check");
          await ui.settle();
          expect(fakes.checkBranch.mock.calls).toEqual([[checkOf(5, "recheck")]]);
          expect(ui.goDisabled()).toBe(true);
          return ui;
        },
        signedCommitsBaseMessage("feat/x-y"),
        true,
        0,
      ],
      [
        "grant: an older signing reply released after Go's newer consented permission",
        async () => {
          const older = Promise.withResolvers<object>();
          const ui = await grantedGoal(() => older.promise);
          ui.go();
          await ui.settle();
          expect(fakes.enqueue).toHaveBeenCalledOnce();
          older.reject(signing());
          await ui.settle();
          return ui;
        },
        grantLine,
        false,
        1,
      ],
      [
        "existing branch vetoed, rule removed: an ordinary read after a signal lifts nothing; Retry's recheck does",
        async () => {
          const ui = await codeTask("main", () => Promise.reject(signing("main")));
          expect(ui.message()).toBe(signedCommitsBaseMessage("main"));
          fakes.mountedCheck.mockResolvedValueOnce({
            ...uncertain,
            exists: true,
            baseBranch: "main",
          });
          await signalAndReset(ui);
          expect(ui.message()).toBe(signedCommitsBaseMessage("main"));
          expect(ui.retry("check")).not.toBeNull();
          expect(ui.goDisabled()).toBe(true);
          await ui.pressRetry("check");
          await ui.settle();
          expect(fakes.checkBranch.mock.calls).toEqual([[checkOf(5, "recheck", "main")]]);
          expect(ui.message()).toBeNull();
          expect(fakes.enqueue).not.toHaveBeenCalled();
          ui.go();
          await ui.settle();
          return ui;
        },
        null,
        false,
        1,
      ],
      [
        "existing branch vetoed: Retry's recheck answers uncertain",
        async () => {
          const ui = await codeTask("main", () => Promise.reject(signing("main")));
          fakes.checkBranch.mockResolvedValueOnce({
            ...uncertain,
            exists: true,
            baseBranch: "main",
          });
          await ui.pressRetry("check");
          await ui.settle();
          expect(ui.goDisabled()).toBe(true);
          return ui;
        },
        signedCommitsBaseMessage("main"),
        true,
        0,
      ],
      [
        "an existing branch, then a timed-out check: Go starts",
        async () => {
          const ui = await codeTask("main");
          await heldRead("checkBranchExists", checkOf(5, undefined, "main")).fail(
            "TIMEOUT",
            "The provider did not answer",
          );
          await ui.settle();
          expect(ui.message()).toBe("The provider did not answer");
          expect(ui.retry("check")).not.toBeNull();
          expect(ui.goDisabled()).toBe(false);
          ui.go();
          await ui.settle();
          return ui;
        },
        null,
        false,
        1,
      ],
      [
        "a missing branch, then a timed-out check",
        async () => {
          const ui = await codeTask("feat/x-y");
          await heldRead("checkBranchExists", checkOf(5)).fail(
            "TIMEOUT",
            "The provider did not answer",
          );
          await ui.settle();
          expect(ui.goDisabled()).toBe(true);
          return ui;
        },
        `${missingLine} The provider did not answer`,
        true,
        0,
      ],
      [
        "a signing rule, then a timed-out check",
        async () => {
          const ui = await codeTask("main", () => Promise.reject(signing("main")));
          await heldRead("checkBranchExists", checkOf(5, undefined, "main")).fail(
            "TIMEOUT",
            "The provider did not answer",
          );
          await ui.settle();
          expect(ui.goDisabled()).toBe(true);
          return ui;
        },
        `${signedCommitsBaseMessage("main")} The provider did not answer`,
        true,
        0,
      ],
      [
        "a missing branch, a timed-out check, then a newer answer",
        async () => {
          const ui = await codeTask("feat/x-y");
          await heldRead("checkBranchExists", checkOf(5)).fail(
            "TIMEOUT",
            "The provider did not answer",
          );
          await ui.settle();
          await ui.pressRetry("check");
          await ui.settle();
          expect(ui.goDisabled()).toBe(true);
          return ui;
        },
        missingLine,
        false,
        0,
      ],
    ])("decides Go from the pair's verdict: %s", async (_row, run, message, retry, starts) => {
      const ui = await run();
      expect(ui.message()).toBe(message);
      expect(ui.retry("check") !== null).toBe(retry);
      expect(fakes.enqueue).toHaveBeenCalledTimes(starts);
    });

    it("ends the intent on a consent refused as stale, until a new typed write", async () => {
      const ui = await typedGoal();
      // B's default changed; this page has not read it yet.
      repo.server = {
        ...repo.server,
        remotes: [originRemote, { ...anotherRemote, defaultBranch: "develop" }],
      };
      createButton(ui)?.props.onClick?.();
      await ui.settle();
      expect(consents()).toHaveLength(1);
      expect(fakes.errorToast).toHaveBeenCalledWith("Repository selection changed");
      expect(createButton(ui)).toBeNull();
      expect(ui.message()).toBe(missingLine);
      await ui.choose({ remoteId: "r-another", branch: "feat/x-z" });
      await ui.commit();
      expect(jsxText(createButton(ui))).toBe("Create from develop");
    });

    it("offers no Create once another editor saved the pair again, and a forced press sends nothing", async () => {
      const ui = await typedGoal();
      const button = createButton(ui);
      expect(button).not.toBeNull();
      // Another editor saves feat/other, then feat/x-y again.
      repo.server = { ...repo.server, cardChangeSeq: 8 };
      await readSetupAgain();
      button?.props.onClick?.();
      await vi.advanceTimersByTimeAsync(0);
      shownCard = 8;
      await ui.settle();
      expect(createButton(ui)).toBeNull();
      expect(consents()).toEqual([]);
    });

    it.each([
      [
        "a repository signal",
        () => {
          bumpRepositorySignal(scope.projectId);
          return Promise.resolve();
        },
      ],
      [
        "a refusal outdating the typed read",
        () =>
          heldRead("listRepoFiles", {
            projectId: scope.projectId,
            scope: pairScope(6),
            ref: "feat/x-y",
          }).fail("FORBIDDEN", "No access"),
      ],
      [
        "a refusal of the typed read",
        () => heldRead("checkBranchExists", checkOf(6, "missing")).fail("FORBIDDEN", "No access"),
      ],
    ])("sends no consent for Create pressed after %s, before it renders", async (_event, event) => {
      const ui = await typedGoal();
      const button = createButton(ui);
      expect(button).not.toBeNull();
      await event();
      button?.props.onClick?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(consents()).toEqual([]);
    });

    it("starts on an existing branch whose policy was not observed, as before", async () => {
      const unobserved = { ...uncertain, exists: true, baseBranch: "main" };
      fakes.mountedCheck.mockResolvedValue(unobserved);
      fakes.checkBranch.mockResolvedValue(unobserved);
      const ui = await codeTask("main");
      expect(ui.message()).toBeNull();
      ui.go();
      await ui.settle();
      expectStart(basic);
    });

    /** The typed check of a written intent answers `answer`; every other as the provider. */
    const typedAnswer = (answer: () => Promise<object>) => {
      fakes.mountedCheck.mockImplementation((input) =>
        input.policyEvidence ? answer() : Promise.resolve(checkAnswer(input)),
      );
    };
    /** The setup changes on the server and is read again after a repository signal. */
    const serverChange = async (
      ui: SetupUi,
      change: (setup: RepositorySetup) => RepositorySetup,
    ) => {
      repo.server = change(repo.server);
      await signalAndReset(ui);
    };
    it.each<[string, () => Promise<SetupUi>]>([
      [
        "a loaded branch",
        async () => {
          task = { ...task, kind: "goal", workflowId: "goal", baseBranch: "feat/x-y" };
          serveRepository({ ...convertedSetup, remoteId: "r-another", baseBranch: "feat/x-y" });
          const ui = pairUi();
          await ui.settle();
          return ui;
        },
      ],
      [
        "another remote than the typed one",
        async () => {
          const ui = await typedGoal(false);
          await ui.choose({ remoteId: "r-origin", branch: "feat/x-y" }, false);
          await ui.commit();
          return ui;
        },
      ],
      ["a draft", () => typedGoal(false)],
      [
        "a source other than the confirmed default",
        async () => {
          const ui = await typedGoal();
          await serverChange(ui, (setup) => ({
            ...setup,
            remotes: [originRemote, { ...anotherRemote, defaultBranch: "develop" }],
          }));
          return ui;
        },
      ],
      [
        "a refusal",
        () => {
          typedAnswer(() => Promise.reject(rpcError("FORBIDDEN", "No access")));
          return typedGoal();
        },
      ],
      [
        "a signing rule",
        () => {
          typedAnswer(() => Promise.reject(signing()));
          return typedGoal();
        },
      ],
      [
        "a TIMEOUT",
        () => {
          typedAnswer(() => Promise.reject(timeout()));
          return typedGoal();
        },
      ],
      [
        "an unobserved policy",
        () => {
          typedAnswer(() => Promise.resolve(uncertain));
          return typedGoal();
        },
      ],
      [
        "a not-ready remote",
        async () => {
          const ui = await typedGoal();
          await serverChange(ui, (setup) => ({
            ...setup,
            remotes: [originRemote, { ...anotherRemote, ready: false }],
          }));
          return ui;
        },
      ],
      [
        "a goal under another task",
        () => {
          task = { ...task, parentTaskId: "parent" };
          return typedGoal();
        },
      ],
      [
        "a fixed pair",
        async () => {
          const ui = await typedGoal();
          await serverChange(ui, (setup) => ({ ...setup, fixed: true }));
          return ui;
        },
      ],
      [
        "a locked task",
        async () => {
          const ui = await typedGoal();
          access.canEditSettings = false;
          await ui.settle();
          return ui;
        },
      ],
      [
        "a scratch base",
        async () => {
          const ui = await typedGoal();
          await serverChange(ui, (setup) => ({ ...setup, local: true }));
          return ui;
        },
      ],
      [
        "a regular task",
        async () => {
          serveRepository(convertedSetup);
          const ui = pairUi();
          await ui.settle();
          await ui.choose(typed);
          await ui.commit();
          expect(ui.message()).toBe(missingLine);
          return ui;
        },
      ],
    ])("offers no Create for %s", async (_case, run) => {
      const ui = await run();
      expect(createButton(ui)).toBeNull();
      expect(consents()).toEqual([]);
    });
  });

  describe("goal sidebar on the task's repository setup", () => {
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
    const pinnedToB: RepositorySetup = {
      ...convertedSetup,
      remoteId: gitlabRemote.id,
      baseBranch: gitlabRemote.defaultBranch,
      remotes: [originRemote, gitlabRemote],
    };
    const goalTask = () => {
      task = {
        ...task,
        kind: "goal",
        workflowId: "goal",
        deliveryCode: "required",
        baseBranch: null,
      };
    };
    const unscopedChecks = () =>
      fakes.branchQuery.mock.calls.filter(([input]) => input.scope === undefined);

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
        unmount: () => {
          frame.unmount();
          goalFrame.unmount();
        },
      };
    }

    beforeEach(() => {
      fakes.amend.mockResolvedValue({});
      fakes.publicKey.mockResolvedValue({ publicKey: "public-key", kid: "kid" });
    });

    it("shows B's default for a blank amendment of a goal pinned to B, and mounts no unscoped check", async () => {
      goalTask();
      serveRepository(pinnedToB);
      const ui = sidebarUi();
      expect(ui.goal().props).toMatchObject({ mode: "converted", remoteDefault: "trunk" });
      const shown = ui.popover();
      expect(shown.label).toBe("trunk");
      expect(shown.input.placeholder).toBe("trunk");
      expect(shown.save.disabled).toBe(false);
      await vi.advanceTimersByTimeAsync(400);
      ui.popover();
      expect(unscopedChecks().length).toBeGreaterThan(0);
      expect(unscopedChecks().every(([, options]) => !options.enabled)).toBe(true);
      shown.save.onClick?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(fakes.amend).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...scope, baseBranch: "" }),
      );
    });

    it.each(["unknown", "converted"] as const)(
      "never reads A's cached unscoped answer in %s mode, and submits nothing unknown",
      async (mode) => {
        goalTask();
        task = { ...task, baseBranch: "main" };
        serveRepository(pinnedToB);
        if (mode === "unknown") repo.cached = undefined;
        queryClient.setQueryData(
          readKey("checkBranchExists", { projectId: scope.projectId, branch: "main" }),
          {
            exists: false,
          },
        );
        const ui = sidebarUi();
        await vi.advanceTimersByTimeAsync(400);
        const shown = ui.popover();
        expect(ui.goal().props.mode).toBe(mode);
        expect(shown.label).toBe("main");
        expect(shown.input["aria-invalid"]).toBe(false);
        expect(shown.error).toBeUndefined();
        expect(unscopedChecks().every(([, options]) => !options.enabled)).toBe(true);
        expect(shown.save.disabled).toBe(mode === "unknown");
        shown.save.onClick?.();
        await vi.advanceTimersByTimeAsync(0);
        expect(fakes.amend).toHaveBeenCalledTimes(mode === "unknown" ? 0 : 1);
      },
    );

    it("withdraws the preview at a signal before the reset, and a press then sends nothing", async () => {
      goalTask();
      serveRepository(pinnedToB);
      const ui = sidebarUi();
      const before = ui.popover();
      expect(before.input.placeholder).toBe("trunk");
      expect(before.save.disabled).toBe(false);
      bumpRepositorySignal(scope.projectId);
      // Pressed before the panel renders the signal.
      before.save.onClick?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(fakes.amend).not.toHaveBeenCalled();
      const held = ui.popover();
      expect(ui.goal().props.mode).toBe("unknown");
      expect(held).toMatchObject({ label: "base", input: { placeholder: "default" } });
      expect(held.save.disabled).toBe(true);
      held.save.onClick?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(fakes.amend).not.toHaveBeenCalled();
      // The reset's read confirms the setup again.
      await readSetupAgain();
      expect(ui.popover()).toMatchObject({ label: "trunk", input: { placeholder: "trunk" } });
    });

    it("stays unknown on a first read asked before a signal; only the reset's read decides", async () => {
      goalTask();
      serveRepository(pinnedToB);
      repo.cached = undefined;
      const first = Promise.withResolvers<undefined>();
      fakes.fetchSetup.mockImplementationOnce(async () => {
        await first.promise;
        return serveSetup();
      });
      // The panel's mounted query reads first.
      const mounted = readSetup().catch(() => undefined);
      const ui = sidebarUi();
      expect(ui.goal().props.mode).toBe("unknown");
      bumpRepositorySignal(scope.projectId);
      first.resolve(undefined);
      await mounted;
      expect(ui.goal().props).toMatchObject({ mode: "unknown", remoteDefault: null });
      expect(ui.popover().save.disabled).toBe(true);
      await readSetupAgain();
      expect(ui.goal().props).toMatchObject({ mode: "converted", remoteDefault: "trunk" });
    });

    it("shows a returning goal unknown until the reset reads B's new default", async () => {
      goalTask();
      serveRepository(pinnedToB);
      const ui = sidebarUi();
      expect(ui.goal().props.remoteDefault).toBe("trunk");
      // Away from the task, B's default changes.
      Object.assign(route, { projectId: undefined, taskId: undefined });
      expect(ui.render()).toBeNull();
      repo.server = {
        ...pinnedToB,
        remotes: [originRemote, { ...gitlabRemote, defaultBranch: "release" }],
      };
      bumpRepositorySignal(scope.projectId);
      Object.assign(route, scope);
      expect(ui.goal().props).toMatchObject({ mode: "unknown", remoteDefault: null });
      expect(ui.popover()).toMatchObject({ label: "base", save: { disabled: true } });
      await readSetupAgain();
      expect(ui.goal().props).toMatchObject({ mode: "converted", remoteDefault: "release" });
      expect(ui.popover().input.placeholder).toBe("release");
    });

    it("holds another project's task on its own signal, whatever the first project answers", async () => {
      goalTask();
      serveRepository(pinnedToB);
      const ui = sidebarUi();
      expect(ui.goal().props.remoteDefault).toBe("trunk");
      // A refresh of the first project's setup is out as the user moves on.
      const refresh = Promise.withResolvers<undefined>();
      fakes.fetchSetup.mockImplementationOnce(async () => {
        await refresh.promise;
        repo.server = {
          ...pinnedToB,
          remotes: [originRemote, { ...gitlabRemote, defaultBranch: "from-p" }],
        };
        return serveSetup();
      });
      const refreshing = readSetupAgain();
      const other = { projectId: "project-q", taskId: "task-2" };
      const qSetup = (defaultBranch: string): RepositorySetup => ({
        ...pinnedToB,
        remotes: [originRemote, { ...gitlabRemote, defaultBranch }],
      });
      fakes.fetchOtherSetup.mockResolvedValueOnce(qSetup("q-main"));
      Object.assign(route, other);
      void ui.render();
      await vi.advanceTimersByTimeAsync(0);
      expect(ui.goal().props).toMatchObject({ mode: "converted", remoteDefault: "q-main" });
      refresh.resolve(undefined);
      await refreshing;
      expect(ui.goal().props.remoteDefault).toBe("q-main");
      bumpRepositorySignal(other.projectId);
      expect(ui.goal().props).toMatchObject({ mode: "unknown", remoteDefault: null });
      // A read of the first project confirms nothing here.
      await readSetupAgain();
      expect(ui.goal().props.mode).toBe("unknown");
      fakes.fetchOtherSetup.mockResolvedValueOnce(qSetup("q-next"));
      await queryClient.refetchQueries({
        queryKey: [["task", "repositorySetup"], { input: other, type: "query" }],
      });
      expect(ui.goal().props).toMatchObject({ mode: "converted", remoteDefault: "q-next" });
      expect(fakes.fetchOtherSetup).toHaveBeenCalledTimes(2);
    });

    it("holds the setup view and the panel together, and one reset read confirms both", async () => {
      goalTask();
      serveRepository(pinnedToB);
      const view = pairUi();
      await view.settle();
      const panel = sidebarUi();
      expect(panel.goal().props.mode).toBe("converted");
      expect(view.pair()).toMatchObject({ held: false });
      const reads = fakes.fetchSetup.mock.calls.length;
      bumpRepositorySignal(scope.projectId);
      await view.advance();
      expect(view.pair()).toMatchObject({ held: true });
      expect(panel.goal().props.mode).toBe("unknown");
      await readSetupAgain();
      await view.advance();
      expect(fakes.fetchSetup.mock.calls.length).toBe(reads + 1);
      expect(view.pair()).toMatchObject({ held: false });
      expect(panel.goal().props.mode).toBe("converted");
      // A newer card than the setup's: one read, whoever sees it first.
      shownCard = pinnedToB.cardChangeSeq + 1;
      void panel.render();
      await view.advance();
      void panel.render();
      await vi.advanceTimersByTimeAsync(0);
      expect(fakes.fetchSetup.mock.calls.length).toBe(reads + 2);
    });

    it("disables a blank amendment while the selected remote's default is unknown", () => {
      goalTask();
      serveRepository(pinnedToB);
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

    it("keeps a project without remotes on its default and its origin check", async () => {
      goalTask();
      serveRepository(legacySetup);
      const ui = sidebarUi();
      expect(ui.goal().props).toMatchObject({ mode: "legacy", remoteDefault: null });
      expect(ui.popover()).toMatchObject({ label: "main", input: { placeholder: "main" } });
      await vi.advanceTimersByTimeAsync(400);
      ui.popover();
      expect(unscopedChecks().at(-1)).toEqual([
        { projectId: scope.projectId, branch: "main" },
        { enabled: true },
      ]);
      fakes.mountedCheck.mockResolvedValueOnce({ exists: false });
      ui.popover().input.onChange?.({ target: { value: "gone" } });
      ui.popover();
      await vi.advanceTimersByTimeAsync(400);
      ui.popover();
      await vi.advanceTimersByTimeAsync(0);
      const invalid = ui.popover();
      expect(invalid.input["aria-invalid"]).toBe(true);
      expect(invalid.save.disabled).toBe(true);
    });

    describe("SSH push", () => {
      const sshBinding = (target: string) => ({ purpose: "ssh-key", target, label: "" });

      it("seals for B's host from the current setup, with no setup read between press and push", async () => {
        task = { ...task, deliveryCode: "required" };
        serveRepository(pinnedToB);
        const ui = sidebarUi();
        void ui.render();
        const reads = fakes.fetchSetup.mock.calls.length;
        await ui.pushWithKey("-----BEGIN OPENSSH PRIVATE KEY-----");
        expect(fakes.seal).toHaveBeenCalledExactlyOnceWith(sshBinding("ssh://gitlab.com"));
        expect(fakes.publicKey).toHaveBeenCalledExactlyOnceWith({ accountId: "account" });
        expect(fakes.sshPush).toHaveBeenCalledOnce();
        expect(fakes.sshPush.mock.calls[0]?.[0]).toMatchObject({
          ...scope,
          sshPrivateKey: { bind: sshBinding("ssh://gitlab.com") },
        });
        expect(fakes.fetchSetup.mock.calls.length).toBe(reads);
        expect(fakes.checkBranch).not.toHaveBeenCalled();
      });

      it.each([
        [
          "not read yet",
          () => {
            repo.cached = undefined;
          },
        ],
        [
          "held by a signal",
          () => {
            bumpRepositorySignal(scope.projectId);
          },
        ],
      ])("sends nothing while the setup is %s", async (_state, hold) => {
        task = { ...task, deliveryCode: "required" };
        serveRepository(pinnedToB);
        hold();
        const ui = sidebarUi();
        await ui.pushWithKey("-----BEGIN OPENSSH PRIVATE KEY-----");
        expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(REPOSITORY_UNVERIFIED);
        expect(fakes.publicKey).not.toHaveBeenCalled();
        expect(fakes.seal).not.toHaveBeenCalled();
        expect(fakes.sshPush).not.toHaveBeenCalled();
      });

      it("seals for the project's repository without remotes", async () => {
        task = { ...task, deliveryCode: "required" };
        serveRepository(legacySetup);
        const ui = sidebarUi();
        await ui.pushWithKey("-----BEGIN OPENSSH PRIVATE KEY-----");
        expect(fakes.seal).toHaveBeenCalledExactlyOnceWith(sshBinding("ssh://example.com"));
        expect(fakes.sshPush).toHaveBeenCalledOnce();
      });

      const TEST_KEY = "test-only-key";

      it.each(["double", "cancel", "navigate", "unmount", "held", "same host"] as const)(
        "claims and fences a pending SSH seal: %s",
        async (action) => {
          task = { ...task, deliveryCode: "required" };
          serveRepository(pinnedToB);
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
            case "navigate":
              Object.assign(route, { taskId: "task-2" });
              void ui.render();
              break;
            case "unmount":
              ui.unmount();
              break;
            case "held":
              bumpRepositorySignal(scope.projectId);
              break;
            case "same host":
              serveRepository({
                ...pinnedToB,
                remotes: [
                  originRemote,
                  { ...gitlabRemote, webUrl: "https://gitlab.com/group/other" },
                ],
              });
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
        serveRepository(pinnedToB);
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
        serveRepository(pinnedToB);
        const ui = sidebarUi();
        await ui.ssh.open();
        ui.ssh.paste(TEST_KEY);
        ui.ssh.cancel();
        expect(ui.ssh.shown()).toEqual({ open: false, key: "" });
        await ui.ssh.open();
        expect(ui.ssh.shown()).toEqual({ open: true, key: "" });
        expect(fakes.sshPush).not.toHaveBeenCalled();
      });

      it("discards a pasted key when the task's remote moves to another host", async () => {
        task = { ...task, deliveryCode: "required" };
        serveRepository(pinnedToB);
        const ui = sidebarUi();
        await ui.ssh.open();
        ui.ssh.paste(TEST_KEY);
        serveRepository(convertedSetup);
        expect(ui.ssh.shown()).toEqual({ open: false, key: "" });
        await ui.ssh.open();
        expect(ui.ssh.shown()).toEqual({ open: true, key: "" });
        expect(fakes.seal).not.toHaveBeenCalled();
        expect(fakes.sshPush).not.toHaveBeenCalled();
      });

      it("opens nothing while the setup is unverified", async () => {
        task = { ...task, deliveryCode: "required" };
        serveRepository(pinnedToB);
        bumpRepositorySignal(scope.projectId);
        const ui = sidebarUi();
        await ui.ssh.open();
        expect(ui.ssh.shown().open).toBe(false);
        expect(fakes.errorToast).toHaveBeenCalledExactlyOnceWith(REPOSITORY_UNVERIFIED);
      });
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
  const signed = 'Branch "main" requires signed commits. unc cannot push to it.';
  const checkInput = {
    projectId: "project",
    branch: "main",
    scope: { taskId: "task", expectedCardChangeSeq: 5, remoteId: "r-origin" },
  };
  const treeInput = { projectId: "project", scope: checkInput.scope, ref: "main" };
  const key = repositoryAccessKey("project", "task", pair);
  const ledger = () => repositoryAccessLedger(queryClient);
  const grant = { exists: true, ...pair };

  it("classifies each answer: a policy and a matching answer grant, a refusal denies", () => {
    const answer = (data: object) => repositoryDataOutcome(data, pair);
    expect(answer({ exists: true, ...pair })).toBe("grant");
    expect(answer({ exists: false, ...pair })).toBe("grant");
    expect(answer({ exists: true, ...pair, remoteId: "x" })).toBe(null);
    const failed = (code: string, message?: string) =>
      repositoryErrorOutcome(rpcError(code, message), "main");
    expect(failed("BAD_REQUEST", signed)).toBe("grant");
    for (const code of [
      "BAD_REQUEST",
      "UNAUTHORIZED",
      "FORBIDDEN",
      "NOT_FOUND",
      "PRECONDITION_FAILED",
    ])
      expect(failed(code, "No access")).toBe("refusal");
    for (const code of ["TIMEOUT", "CONFLICT", "INTERNAL_SERVER_ERROR"])
      expect(failed(code)).toBe(null);
    expect(repositoryErrorOutcome(new Error("Failed to fetch"), "main")).toBe(null);
  });

  it.each(["refusal", "signal"])(
    "requires a fresh clear after a %s even with contents restored",
    async (event) => {
      await heldRead("checkBranchExists", checkInput).fail("BAD_REQUEST", signed);
      const clear = { ...grant, requiresSignedCommits: false, signingRuleObserved: true };
      const early = heldRead("checkBranchExists", checkInput);
      if (event === "signal") bumpRepositorySignal("project");
      else await heldRead("listRepoFiles", treeInput).fail("FORBIDDEN");
      await early.resolve(clear);
      await heldRead("checkBranchExists", checkInput).resolve({
        ...grant,
        requiresSignedCommits: null,
        signingRuleObserved: false,
      });
      expect(ledger().pair(key).state).toBe("granted");
      expect(ledger().verdict(key).signing).toBe("veto");
      await heldRead("checkBranchExists", checkInput).resolve(clear);
      expect(ledger().verdict(key).signing).toBe("clear");
    },
  );

  it("lets no grant asked before a refusal lift it, whenever it arrives", async () => {
    const early = heldRead("checkBranchExists", checkInput);
    const refused = heldRead("listRepoFiles", treeInput);
    await refused.fail("FORBIDDEN", "No access");
    expect(ledger().pair(key)).toEqual({ state: "denied", message: "No access" });
    await early.resolve(grant);
    expect(ledger().pair(key)).toEqual({ state: "denied", message: "No access" });
    expect(ledger().read("checkBranchExists", checkInput)).toBe("stale");
    await heldRead("listRepoFiles", treeInput).resolve(grant);
    expect(ledger().pair(key)).toEqual({ state: "granted", message: null });
    // An answer that says nothing about access leaves the grant standing.
    for (const code of ["TIMEOUT", "INTERNAL_SERVER_ERROR", "CONFLICT"]) {
      await heldRead("checkBranchExists", checkInput).fail(code);
      expect(ledger().pair(key).state).toBe("granted");
    }
    await heldRead("checkBranchExists", checkInput).fail("BAD_REQUEST", signed);
    expect(ledger().pair(key).state).toBe("granted");
    expect(ledger().read("checkBranchExists", checkInput)).toBe("usable");
  });

  it("expires grants at a repository signal, and keeps a standing refusal", async () => {
    await heldRead("checkBranchExists", checkInput).resolve(grant);
    bumpRepositorySignal("project");
    expect(ledger().pair(key).state).toBe("unknown");
    expect(ledger().read("checkBranchExists", checkInput)).toBe("stale");
    // A grant asked before the signal and answered after it grants nothing.
    const early = heldRead("checkBranchExists", checkInput);
    bumpRepositorySignal("project");
    await early.resolve(grant);
    expect(ledger().pair(key).state).toBe("unknown");
    await heldRead("listRepoFiles", treeInput).fail("NOT_FOUND", "Gone");
    bumpRepositorySignal("project");
    expect(ledger().pair(key)).toEqual({ state: "denied", message: "Gone" });
    await heldRead("checkBranchExists", checkInput).fail("TIMEOUT");
    expect(ledger().pair(key).state).toBe("denied");
  });

  it("forgets every pair at an auth reset, and ignores answers asked before it", async () => {
    await heldRead("listRepoFiles", treeInput).fail("FORBIDDEN", "No access");
    const late = heldRead("checkBranchExists", checkInput);
    resetClientCacheGeneration();
    expect(ledger().pair(key).state).toBe("unknown");
    await late.resolve(grant);
    expect(ledger().pair(key).state).toBe("unknown");
    await heldRead("checkBranchExists", checkInput).resolve(grant);
    const lateRefusal = heldRead("listRepoFiles", treeInput);
    resetClientCacheGeneration();
    expect(ledger().pair(key).state).toBe("unknown");
    await lateRefusal.fail("FORBIDDEN", "No access");
    expect(ledger().pair(key).state).toBe("unknown");
    await heldRead("checkBranchExists", checkInput).fail("TIMEOUT");
    expect(ledger().pair(key).state).toBe("unknown");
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
      let tree = readKey("listRepoFiles", input);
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
          tree = readKey("listRepoFiles", next);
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
      await heldRead("listRepoFiles", treeInput).resolve(listed);
      const ui = picker();
      ui.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(ui.requests()).toBe(0);
      await heldRead("checkBranchExists", checkInput).fail("FORBIDDEN", "No access");
      expect(ledger().read("listRepoFiles", treeInput)).toBe("stale");
      ui.recover();
      expect(ui.requests()).toBe(1);
      // A refetch while it is out replaces nothing.
      await queryClient.invalidateQueries({ queryKey: readKey("listRepoFiles", treeInput) });
      expect(ui.requests()).toBe(1);
      await ui.fail("TIMEOUT");
      expect(ui.requests()).toBe(1);
      await ui.signal();
      ui.recover();
      expect(ui.requests()).toBe(1);
      ui.rekey({ ...treeInput, scope: { ...checkInput.scope, expectedCardChangeSeq: 6 } });
      await vi.advanceTimersByTimeAsync(0);
      ui.recover();
      expect(ui.requests()).toBe(1);
      ui.close();
      ui.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(ui.requests()).toBe(2);
    });

    it("spends the opening's request on a reset's read, which does not retry", async () => {
      await heldRead("listRepoFiles", treeInput).resolve(listed);
      const ui = picker();
      ui.open();
      await ui.signal();
      expect(ui.requests()).toBe(1);
      await ui.fail("TIMEOUT");
      expect(ui.requests()).toBe(1);
      await heldRead("checkBranchExists", checkInput).fail("FORBIDDEN", "No access");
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
      await heldRead("listRepoFiles", treeInput).resolve(listed);
      const ui = picker();
      ui.open();
      await ui.signal();
      await ui.answer(listed);
      ui.recover();
      await heldRead("checkBranchExists", checkInput).fail("FORBIDDEN", "No access");
      ui.close();
      ui.open();
      ui.recover();
      expect(ui.requests()).toBe(2);
      ui.close();
      ui.open();
      // An invalidation would cancel the read out and send another uncounted.
      await queryClient.invalidateQueries({ queryKey: readKey("listRepoFiles", treeInput) });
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
