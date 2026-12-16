import {
  Children,
  isValidElement,
  type ReactElement,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCClientError } from "@trpc/client";
import { CancelledError } from "@tanstack/react-query";

type HookValue = object | string | number | boolean | null;
interface MutationOptions {
  onError?: (error: Error) => void;
  onSuccess?: () => Promise<void> | void;
}
interface ElementProps {
  children?: ReactNode;
  onSubmit?: (event: SyntheticEvent<HTMLFormElement>) => void;
  onClick?: () => void;
  onCheckedChange?: (checked: boolean) => void;
  onChange?: (event: { target: { value: string } }) => void;
  testId?: string;
  hasRepository?: boolean;
  cancelLabel?: string;
  onCancel?: () => void;
  value?: string;
  "data-testid"?: string;
  id?: string;
  requestSave?: (value: string, decide: (approved: boolean) => void) => void;
  save?: (value: string) => Promise<void>;
  disabled?: boolean;
  pending?: boolean;
  submitTestId?: string;
  label?: string;
  className?: string;
  onDraftChange?: (drafting: boolean) => void;
  error?: string | null;
}
interface RemotesViewFixture {
  projectId: string;
  slug: string;
  version: string;
  defaultRemoteId: string | null;
  remotes: {
    id: string;
    name: string;
    repoUrl: string;
    gitProvider: "github" | "gitlab";
    origin: string;
    forgeRepoId: string | null;
    defaultBranch: string;
    state: "attached" | "quarantined" | "retiring";
    isDefault: boolean;
    connection: ProjectConnectionView | null;
  }[];
}
const NO_COVERAGE_ANSWER = {
  data: undefined,
  isSuccess: false,
  isError: false,
  isPlaceholderData: false,
  dataUpdatedAt: 0,
  error: null,
  refetch: () => Promise.resolve(),
};
const mocks = vi.hoisted(() => {
  const entries = { count: 0 };
  const connection: ProjectConnectionView = {
    kind: "pat",
    integrationId: null,
    label: "Personal access token (fallback)",
    ready: true,
    problems: [],
    warnings: [],
  };
  const storedToken = (): { last4: string } | null => ({ last4: "test" });
  return {
    surfaces: { remotes: false, removal: false, branchEditing: false },
    /** Overrides the capability read: pending, failed, or a value other than `surfaces`. */
    surfacesQuery: null as { data?: object; isPending: boolean; error: Error | null } | null,
    surfacesFetch: vi.fn(),
    surfacesCancel: vi.fn(),
    surfacesSetData: vi.fn(),
    /** The cached surfaces answer the fence compares around its forced read. */
    surfacesCached: undefined as object | undefined,
    /** Whether the page's own surfaces read is out, and joining it. */
    surfacesFetching: false,
    surfacesJoin: vi.fn(() => Promise.resolve()),
    surfacesRefetch: vi.fn(),
    /** Opens a settings subview and returns its entry id, as the shell does. */
    subviewOpen: vi.fn((view: { content: ReactNode }) => {
      mocks.content = view.content;
      entries.count += 1;
      return entries.count;
    }),
    runtimeInvalidate: vi.fn(() => Promise.resolve()),
    surfacesInvalidate: vi.fn(() => Promise.resolve()),
    integrationsInvalidate: vi.fn(() => Promise.resolve()),
    /** When set, answers every scalar mutation instead of the synthetic failure. */
    scalarReply: null as ((input: object) => Promise<object>) | null,
    /** When set, the debounced value the coverage hook reads. */
    debounced: null as string | null,
    accountProjects: vi.fn(),
    remotesRead: vi.fn(),
    preflightQuery: vi.fn(),
    remotes: {
      probe: vi.fn(),
      createForAccount: vi.fn(),
      probeOnboarding: vi.fn(),
      createOnboarding: vi.fn(),
      add: vi.fn(),
      remove: vi.fn(),
      setDefault: vi.fn(),
      updateBranch: vi.fn(),
    },
    remotesCoverage: vi.fn(),
    coverageInvalidate: vi.fn(() => Promise.resolve()),
    libraryInvalidate: vi.fn(() => Promise.resolve()),
    remotesView: null as RemotesViewFixture | null,
    remotesInvalidate: vi.fn(() => Promise.resolve()),
    remotesSetData: vi.fn(),
    /** Whether the cached remotes view is marked stale, as a failed refresh leaves it. */
    remotesInvalidated: false,
    /** Whether something on the page observes the remotes view or the project list. */
    remotesObserved: true,
    projectsObserved: false,
    /** Whether an observer's read of the remotes view is out. */
    remotesFetching: false,
    remotesFetch: vi.fn(() => Promise.resolve()),
    /** The cached account project list and whether an observer's read of it is out. */
    projectsCached: undefined as object[] | undefined,
    projectsInvalidated: false,
    projectsFetching: false,
    projectsFetch: vi.fn(() => Promise.resolve()),
    projectsSetData: vi.fn(),
    subviewClose: vi.fn(),
    states: [] as HookValue[],
    connected: true,
    onboardingProbe: vi.fn(),
    onboardingCreate: vi.fn(),
    runtimeQuery: vi.fn(),
    statefulHooks: false,
    mutate: vi.fn(),
    index: 0,
    error: vi.fn(),
    fail: new Error("Synthetic request failed"),
    publicKey: vi.fn(() => Promise.resolve({ kid: "synthetic-kid", publicKey: "synthetic-key" })),
    content: null as ReactNode,
    webhookAuthentication: undefined as "signed" | "secret_token" | undefined,
    webhookSource: null as "github_app" | "project" | null,
    coverage: null as { kind: string; label: string; integrationId: string } | null,
    coverageFetching: false,
    probe: vi.fn(),
    project: {
      id: "synthetic-project",
      accountId: "synthetic-account",
      accountSlug: "synthetic",
      connection,
      repoUrl: "https://git.example.test/o/r",
      defaultBranch: "main",
      branchNameTemplate: null,
      gitProvider: "github",
      gitToken: storedToken(),
      gitTokenLogin: null,
      gitTokenEmail: null,
    },
  };
});
const harness = await vi.hoisted(async () => {
  const { shallowHooks } = await import("../helpers/shallow-hooks");
  return shallowHooks();
});
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useContext: () => false,
  useCallback: <T>(callback: T, deps: Parameters<typeof harness.hooks.useCallback>[1]) =>
    mocks.statefulHooks ? harness.hooks.useCallback(callback, deps) : callback,
  useEffect: (...args: Parameters<typeof harness.hooks.useEffect>) => {
    if (mocks.statefulHooks) harness.hooks.useEffect(...args);
  },
  useRef: <T>(initial: T) =>
    mocks.statefulHooks ? harness.hooks.useRef(initial) : { current: initial },
  useEffectEvent: <A extends HookValue[], R>(callback: (...args: A) => R) =>
    mocks.statefulHooks ? harness.hooks.useEffectEvent(callback) : callback,
  useState: (initial: HookValue) =>
    mocks.statefulHooks
      ? harness.hooks.useState(initial)
      : [mocks.states[mocks.index++] ?? initial, vi.fn()],
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({
    isFetching: ({ queryKey }: { queryKey: CachedQueryKey }) =>
      ({
        remotes: mocks.remotesFetching,
        projects: mocks.projectsFetching,
        surfaces: mocks.surfacesFetching,
      })[cachedQuery(queryKey)]
        ? 1
        : 0,
    getQueryState: (queryKey: CachedQueryKey) =>
      ({
        remotes: () => queryState(mocks.remotesView ?? undefined, mocks.remotesInvalidated),
        projects: () => queryState(mocks.projectsCached, mocks.projectsInvalidated),
        surfaces: () => queryState(mocks.surfacesCached, false),
      })[cachedQuery(queryKey)](),
    getQueryCache: () => ({
      find: ({ queryKey }: { queryKey: CachedQueryKey }) => ({
        isActive: () =>
          ({
            remotes: mocks.remotesObserved,
            projects: mocks.projectsObserved,
            surfaces: true,
          })[cachedQuery(queryKey)],
      }),
    }),
  }),
}));
type CachedQueryKey = [object | undefined];
/** Which cached read a query key names: the mocked keys carry only the input. */
function cachedQuery([input]: CachedQueryKey): "remotes" | "projects" | "surfaces" {
  if (!input) return "surfaces";
  return "projectId" in input ? "remotes" : "projects";
}
interface QueryStateFixture {
  data: object | undefined;
  isInvalidated: boolean;
}
/** The cache's state of a query: the same object until the query is read, set or invalidated. */
const queryStates = new WeakMap<object, Record<"valid" | "invalidated", QueryStateFixture>>();
const EMPTY_QUERY = {
  valid: { data: undefined, isInvalidated: false },
  invalidated: { data: undefined, isInvalidated: true },
};
function queryState(data: object | undefined, invalidated: boolean): QueryStateFixture {
  let states = data ? queryStates.get(data) : EMPTY_QUERY;
  if (!states && data) {
    states = { valid: { data, isInvalidated: false }, invalidated: { data, isInvalidated: true } };
    queryStates.set(data, states);
  }
  return (states ?? EMPTY_QUERY)[invalidated ? "invalidated" : "valid"];
}
// The tRPC proxy is mocked, so its query keys are too: the input tells the queries apart.
vi.mock("@trpc/react-query", async (original) => ({
  ...(await original<typeof import("@trpc/react-query")>()),
  getQueryKey: (_procedure: object, input?: object) => [input],
}));
vi.mock("@/hooks/use-project-setting", () => ({
  useProjectSettingSource: () => ({
    confirm: () => Promise.resolve(),
    source: { read: () => undefined },
  }),
}));
vi.mock("sonner", () => ({ toast: { error: mocks.error, success: vi.fn() } }));
vi.mock("@/hooks/use-debounced-value", () => ({
  useDebouncedValue: <T>(value: T) => (mocks.debounced ?? value) as T,
}));
vi.mock("@/contexts/settings-modal", () => ({ useSettingsModalOptional: () => null }));
// This suite exercises repository attachment and credentials, not the editor.
vi.mock("@/components/template-field-editor", () => ({ TemplateFieldEditor: () => null }));
vi.mock("@/lib/sealed-secret", async (original) => ({
  ...(await original<typeof import("@/lib/sealed-secret")>()),
  computeLast4: () => null,
  sealSecret: () =>
    Promise.resolve({ kid: "synthetic-kid", enc: "synthetic-enc", ct: "synthetic-ct" }),
}));
vi.mock("@/components/settings/settings-modal-shell", async (original) => {
  const { openOwnSubview } =
    await original<typeof import("@/components/settings/settings-modal-shell")>();
  return {
    openOwnSubview,
    useSettingsSubview: () => ({ open: mocks.subviewOpen, close: mocks.subviewClose }),
  };
});
vi.mock("@/components/providers", () => {
  const useMutation = (options?: MutationOptions) => ({
    mutate: mocks.mutate,
    isError: false,
    isPending: false,
    mutateAsync: async (input: object) => {
      mocks.probe(input);
      if (mocks.scalarReply) {
        try {
          const result = await mocks.scalarReply(input);
          await options?.onSuccess?.();
          return result;
        } catch (error) {
          options?.onError?.(error as Error);
          throw error;
        }
      }
      options?.onError?.(mocks.fail);
      throw mocks.fail;
    },
  });
  const invalidate = { invalidate: () => Promise.resolve() };
  return {
    trpc: {
      useUtils: () => ({
        account: { publicKey: { fetch: mocks.publicKey } },
        remoteCutover: {
          surfaces: {
            cancel: mocks.surfacesCancel,
            setData: mocks.surfacesSetData,
            getData: () => mocks.surfacesCached,
            fetch: mocks.surfacesJoin,
            invalidate: mocks.surfacesInvalidate,
          },
        },
        projectRemotes: {
          coverage: { invalidate: mocks.coverageInvalidate },
          list: invalidate,
          get: {
            invalidate: mocks.remotesInvalidate,
            cancel: () => Promise.resolve(),
            setData: mocks.remotesSetData,
            fetch: mocks.remotesFetch,
            getData: () => mocks.remotesView ?? undefined,
          },
        },
        workflow: { childConfigs: invalidate },
        playbook: { listForProject: { invalidate: mocks.libraryInvalidate } },
        directory: { listAccountIntegrations: { invalidate: mocks.integrationsInvalidate } },
        client: {
          remoteCutover: { surfaces: { query: mocks.surfacesFetch } },
          project: {
            probeRepository: { mutate: mocks.onboardingProbe },
            createForAccount: { mutate: mocks.onboardingCreate },
            listForAccount: { query: mocks.accountProjects },
          },
          // Only the direct client: no project remotes call has a mutation cache entry.
          projectRemotes: {
            get: { query: mocks.remotesRead },
            removalPreflight: { query: mocks.preflightQuery },
            probe: { mutate: mocks.remotes.probe },
            createForAccount: { mutate: mocks.remotes.createForAccount },
            probeOnboarding: { mutate: mocks.remotes.probeOnboarding },
            createOnboarding: { mutate: mocks.remotes.createOnboarding },
            add: { mutate: mocks.remotes.add },
            remove: { mutate: mocks.remotes.remove },
            setDefault: { mutate: mocks.remotes.setDefault },
            updateBranch: { mutate: mocks.remotes.updateBranch },
          },
        },
        project: {
          checkBranchExists: { ...invalidate, cancel: vi.fn() },
          list: invalidate,
          listForAccount: {
            ...invalidate,
            getData: () => mocks.projectsCached,
            fetch: mocks.projectsFetch,
            setData: mocks.projectsSetData,
          },
          get: { ...invalidate, cancel: vi.fn() },
          getWebhookStatus: invalidate,
          forgeAutomation: invalidate,
        },
        loop: { list: invalidate, get: invalidate, triggerCatalog: invalidate },
        runtime: { repositoryStatus: { invalidate: mocks.runtimeInvalidate } },
      }),
      playbook: { list: { useQuery: () => ({ data: [], isLoading: false, error: null }) } },
      runtime: { repositoryStatus: { useQuery: mocks.runtimeQuery } },
      remoteCutover: {
        surfaces: {
          useQuery: () => ({
            ...(mocks.surfacesQuery ?? { data: mocks.surfaces, isPending: false, error: null }),
            refetch: mocks.surfacesRefetch,
          }),
        },
      },
      projectRemotes: {
        coverage: { useQuery: mocks.remotesCoverage },
        get: {
          useQuery: () => ({
            data: mocks.remotesView ?? undefined,
            isPending: mocks.remotesView === null,
            error: null,
            refetch: vi.fn(),
          }),
        },
      },
      project: {
        getWebhookStatus: {
          useQuery: () => ({
            data: {
              isSet: mocks.webhookSource !== null,
              source: mocks.webhookSource,
              authentication: mocks.webhookAuthentication,
            },
          }),
        },
        refreshBranchRules: { useMutation },
        setupWebhook: { useMutation },
        probeRepository: { useMutation },
        createForAccount: { useMutation },
        update: { useMutation },
        get: { useQuery: () => ({ data: mocks.project, isLoading: false }) },
        repositoryCoverage: {
          useQuery: () => ({
            data: mocks.coverage,
            isFetching: mocks.coverageFetching,
            isPlaceholderData: false,
            isSuccess: !mocks.coverageFetching,
            isError: false,
          }),
        },
      },
    },
  };
});

import {
  ProjectCreateForm,
  type OnboardingProjectRepository,
} from "@/components/project-create-form";
import { PlaybookPicker } from "@/components/playbook-picker";
import { SettingsAttentionCallout } from "@/components/ui/settings";
import { RepositoryRuntimeRequired } from "@/components/repository-runtime-required";
import { jsxNodes } from "../helpers/shallow-component";
import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";
import {
  EMPTY_ONBOARDING_DRAFT,
  type OnboardingDraft,
  type OnboardingDraftPatch,
} from "@/lib/onboarding";
import {
  localAttachErrors,
  ProjectConnectionRow,
  ProjectSettingsRepository,
  WebhookRow,
} from "@/components/project-settings-repository";
import { type ProjectConnectionView, UNCOVERED_REPOSITORY_MESSAGE } from "@/lib/connection-label";
import {
  GitTokenRow as GitTokenRowComponent,
  repositoryUrlError,
  useRepositoryCoverage,
} from "@/components/repository-fields";
import {
  ReconcileRetry,
  RemoteSurfacesRetry,
  StaleRepositoryForm,
} from "@/components/repository-cutover";
import { openOwnSubview } from "@/components/settings/settings-modal-shell";
import {
  RemoteSurfacesCheckError,
  StaleRepositoryFormError,
  SupersededActionError,
} from "@/hooks/use-remote-surfaces";
import { ProjectRemotesSection } from "@/components/project-settings-remotes";
import { addRemote, removeRemote, replaceColdRead } from "@/lib/project-remote-writes";
import { verificationFailure, writeOutcome } from "@/lib/write-outcome";

function find(node: ReactNode, predicate: (props: ElementProps) => boolean): ElementProps {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<ElementProps>(child)) continue;
    if (predicate(child.props)) return child.props;
    try {
      return find(child.props.children, predicate);
    } catch {
      /* Try the next branch. */
    }
  }
  throw new Error("Element missing");
}
function renderFunction(node: ReactNode): ReactNode {
  if (!isValidElement<object>(node) || typeof node.type !== "function")
    throw new Error("Component missing");
  return (node.type as (props: object) => ReactNode)(node.props);
}
function submit(tree: ReactNode) {
  const form = find(tree, (props) => props.onSubmit !== undefined);
  if (!form.onSubmit) throw new Error("Submit missing");
  const preventDefault: () => void = vi.fn();
  form.onSubmit({ preventDefault } as SyntheticEvent<HTMLFormElement>);
}
/** A form control that takes its next value and shows its own refusal. */
interface FieldControl {
  children?: ReactNode;
  testId?: string;
  onChange: (next: string) => void;
  disabled: boolean;
  error: string | null;
  value?: string;
}
function field(tree: ReactNode, testId: string): FieldControl {
  const node = jsxNodes<FieldControl>(tree).find((entry) => entry.props.testId === testId);
  if (!node) throw new Error(`${testId} missing`);
  return node.props;
}
/** A tRPC BAD_REQUEST refusing the given inputs, as the server's error formatter shapes it. */
function inputRefusal(inputErrors: Record<string, string>) {
  const message = Object.values(inputErrors).join(" ");
  return new TRPCClientError(message, {
    result: {
      error: { code: -32600, message, data: { code: "BAD_REQUEST", httpStatus: 400, inputErrors } },
    },
  });
}
function create(connectRepository = true, gitToken = "synthetic-token") {
  mocks.index = 0;
  mocks.states = [
    connectRepository,
    [],
    true,
    true,
    "synthetic-project",
    true,
    "",
    "https://git.example.test/o/r",
    gitToken,
    false,
  ];
  return ProjectCreateForm({ accountId: "synthetic-account" });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.surfaces = { remotes: false, removal: false, branchEditing: false };
  mocks.surfacesQuery = null;
  mocks.remotesFetching = false;
  mocks.remotesInvalidated = false;
  mocks.remotesObserved = true;
  mocks.projectsObserved = false;
  // Setting the view is what the cache shows from then on, no longer stale.
  mocks.remotesSetData.mockImplementation((_key: object, view: RemotesViewFixture) => {
    mocks.remotesView = view;
    mocks.remotesInvalidated = false;
  });
  mocks.projectsCached = undefined;
  mocks.projectsInvalidated = false;
  mocks.projectsFetching = false;
  mocks.surfacesFetch.mockImplementation(() => Promise.resolve(mocks.surfaces));
  mocks.surfacesCancel.mockImplementation(() => Promise.resolve());
  mocks.surfacesCached = undefined;
  mocks.surfacesFetching = false;
  mocks.scalarReply = null;
  mocks.debounced = null;
  mocks.accountProjects.mockResolvedValue([]);
  mocks.remotesRead.mockImplementation(() => Promise.resolve(mocks.remotesView));
  mocks.remotesCoverage.mockImplementation(() => NO_COVERAGE_ANSWER);
  mocks.remotesView = null;
  mocks.index = 0;
  mocks.states = [];
  mocks.content = null;
  mocks.connected = true;
  mocks.runtimeQuery.mockImplementation(() => ({ data: { connected: mocks.connected } }));
  mocks.onboardingProbe.mockResolvedValue({ defaultBranch: "trunk", gitProvider: "github" });
  mocks.onboardingCreate.mockResolvedValue({ id: "created", slug: "synthetic-project" });
  mocks.fail = new Error("Synthetic request failed");
  mocks.coverage = null;
  mocks.coverageFetching = false;
  mocks.project.connection = {
    kind: "pat",
    integrationId: null,
    label: "Personal access token (fallback)",
    ready: true,
    problems: [],
    warnings: [],
  };
});
describe("project creation fields", () => {
  const repoUrl = "https://github.com/acme/project";
  const repository: OnboardingProjectRepository = {
    repoUrl,
    connection: { kind: "pat" },
    gitToken: {
      envelope: TEST_SEALED_ENVELOPE,
      last4: "test",
    },
  };
  const draft: OnboardingDraft = {
    ...EMPTY_ONBOARDING_DRAFT,
    repoUrl,
    slug: "synthetic-project",
    description: "A project description",
    playbookIds: ["feature"],
  };
  function mountForm(
    initialDraft: OnboardingDraft,
    selectedRepository: OnboardingProjectRepository | null,
  ) {
    const render = harness.mount();
    const saveDraft = vi
      .fn<(patch: OnboardingDraftPatch, composedRevision: number) => Promise<number | null>>()
      .mockResolvedValue(1);
    const onBack = vi.fn();
    const onCancel = vi.fn();
    const onCreated = vi.fn();
    const onCreatingChange = vi.fn();
    const refresh = vi.fn(() => Promise.resolve());
    const reconcile = vi.fn(() => Promise.resolve("unfinished" as const));
    return {
      render: (currentRepository = selectedRepository) =>
        render(() =>
          ProjectCreateForm({
            accountId: "synthetic-account",
            repository: currentRepository,
            onboarding: {
              initialDraft,
              saveDraft,
              revision: () => 1,
              refresh,
              reconcile,
              onBack,
              onConnectRuntime: vi.fn(),
            },
            onCancel,
            cancelLabel: "Skip",
            onCreated,
            onCreatingChange,
          }),
        ),
      saveDraft,
      onBack,
      onCancel,
      onCreated,
      onCreatingChange,
      refresh,
      reconcile,
    };
  }

  function fieldOrder(tree: ReactNode) {
    return jsxNodes<ElementProps>(tree).flatMap(({ type, props }) => {
      if (type === PlaybookPicker) return ["workflows"];
      const id = props.testId ?? props["data-testid"];
      return id && id.startsWith("new-project-") && id !== "new-project-back-git" ? [id] : [];
    });
  }

  afterEach(() => {
    harness.dispose();
    mocks.statefulHooks = false;
    vi.useRealTimers();
  });

  it("orders the normal modal's fields with and without repository setup", () => {
    expect(fieldOrder(create())).toEqual([
      "new-project-slug",
      "new-project-description",
      "new-project-connect-repository",
      "new-project-repo",
      "new-project-token",
      "new-project-memory",
      "new-project-default-kinds",
      "workflows",
    ]);
    expect(fieldOrder(create(false))).toEqual([
      "new-project-slug",
      "new-project-description",
      "new-project-connect-repository",
      "new-project-memory",
      "new-project-default-kinds",
      "workflows",
    ]);
  });

  it("only renders project fields in onboarding and does not require runtime status", () => {
    mocks.statefulHooks = true;
    mocks.connected = false;
    const tree = mountForm(draft, repository).render();
    expect(fieldOrder(tree)).toEqual([
      "new-project-slug",
      "new-project-description",
      "new-project-memory",
      "new-project-default-kinds",
      "workflows",
    ]);
    expect(
      jsxNodes<ElementProps>(tree).some((node) => node.type === RepositoryRuntimeRequired),
    ).toBe(false);
    expect(
      jsxNodes<ElementProps>(tree).find((node) => node.type === PlaybookPicker)?.props
        .hasRepository,
    ).toBe(true);
    expect(find(tree, (props) => props.submitTestId === "new-project-save").disabled).toBe(false);
    expect(mocks.runtimeQuery).toHaveBeenCalledWith(
      { accountId: "synthetic-account" },
      expect.objectContaining({ enabled: false }),
    );
  });

  it("queries status only while repo setup is on and polls only until connected", () => {
    interface StatusQuery {
      state: { data?: { connected: boolean } };
    }
    interface Options {
      enabled: boolean;
      refetchInterval: (query: StatusQuery) => number | false;
    }
    create();
    const options = mocks.runtimeQuery.mock.lastCall?.[1] as Options;
    expect(options.enabled).toBe(true);
    expect(options.refetchInterval({ state: {} })).toBe(5_000);
    expect(options.refetchInterval({ state: { data: { connected: false } } })).toBe(5_000);
    expect(options.refetchInterval({ state: { data: { connected: true } } })).toBe(false);
    create(false);
    const disabledOptions = mocks.runtimeQuery.mock.lastCall?.[1] as Options;
    expect(disabledOptions.enabled).toBe(false);
    expect(disabledOptions.refetchInterval({ state: { data: { connected: false } } })).toBe(false);
  });

  it.each([true, false])(
    "refreshes onboarding progress after a stale Project create (repository=%s)",
    async (hasRepository) => {
      mocks.statefulHooks = true;
      mocks.onboardingCreate.mockRejectedValue(
        new TRPCClientError("Onboarding progress changed", {
          result: {
            error: {
              code: -32009,
              message: "Onboarding progress changed",
              data: { code: "CONFLICT", httpStatus: 409 },
            },
          },
        }),
      );
      const form = mountForm(
        { ...draft, connectRepository: hasRepository },
        hasRepository ? repository : null,
      );
      submit(form.render());
      await vi.waitFor(() => {
        expect(form.refresh).toHaveBeenCalledOnce();
      });
      expect(mocks.onboardingCreate).toHaveBeenCalledOnce();
      expect(form.onCreated).not.toHaveBeenCalled();
      expect(form.onCreatingChange.mock.calls).toEqual([[true], [false]]);
    },
  );

  it("re-probes with the staged token and creates on the current branch with the description", async () => {
    mocks.statefulHooks = true;
    const form = mountForm(draft, repository);
    submit(form.render());
    await vi.waitFor(() => {
      expect(form.onCreated).toHaveBeenCalledExactlyOnceWith({ id: "created", slug: draft.slug });
    });
    expect(mocks.onboardingProbe).toHaveBeenCalledExactlyOnceWith({
      accountId: "synthetic-account",
      repoUrl,
      connection: repository.connection,
      gitToken: repository.gitToken,
    });
    expect(mocks.onboardingCreate).toHaveBeenCalledExactlyOnceWith({
      accountId: "synthetic-account",
      repoUrl,
      connection: repository.connection,
      gitToken: repository.gitToken,
      slug: draft.slug,
      description: draft.description,
      defaultBranch: "trunk",
      gitProvider: "github",
      memoryEnabled: true,
      defaultKinds: true,
      playbookIds: draft.playbookIds,
      onboarding: { revision: 1 },
    });
    expect(mocks.publicKey).not.toHaveBeenCalled();
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(form.onCreatingChange.mock.calls).toEqual([[true], [false]]);

    const beforeRedirect = form.render();
    const actions = find(beforeRedirect, (props) => props.submitTestId === "new-project-save");
    expect(actions.pending).toBe(false);
    expect(actions.disabled).toBe(true);
    submit(beforeRedirect);
    expect(form.saveDraft).toHaveBeenCalledOnce();
    expect(mocks.onboardingProbe).toHaveBeenCalledOnce();
    expect(mocks.onboardingCreate).toHaveBeenCalledOnce();

    // The page clears the staged token while navigation is pending.
    const cleared = form.render({ ...repository, gitToken: undefined });
    expect(
      jsxNodes<ElementProps>(cleared).some((node) => node.type === SettingsAttentionCallout),
    ).toBe(false);
    expect(find(cleared, (props) => props.submitTestId === "new-project-save").disabled).toBe(true);
  });

  it("keeps the description across Back and Git Skip and creates without repository fields or workflows", async () => {
    mocks.statefulHooks = true;
    const form = mountForm(draft, repository);
    const description = "Edited project description";
    find(form.render(), (props) => props["data-testid"] === "new-project-description").onChange?.({
      target: { value: description },
    });
    find(form.render(), (props) => props["data-testid"] === "new-project-back-git").onClick?.();
    await vi.waitFor(() => {
      expect(form.onBack).toHaveBeenCalledTimes(1);
    });
    const patch = form.saveDraft.mock.lastCall?.[0];
    expect(patch).toEqual({
      slug: draft.slug,
      description,
      memoryEnabled: true,
      defaultKinds: true,
      playbookIds: ["feature"],
    });
    harness.dispose();

    // Git Skip patches connectRepository and clears the repository-backed workflow selection.
    const skipped = mountForm(
      { ...draft, ...patch, connectRepository: false, playbookIds: [] },
      null,
    );
    const tree = skipped.render();
    expect(find(tree, (props) => props["data-testid"] === "new-project-description").value).toBe(
      description,
    );
    expect(
      jsxNodes<ElementProps>(tree).find((node) => node.type === PlaybookPicker)?.props
        .hasRepository,
    ).toBe(false);
    submit(tree);
    await vi.waitFor(() => {
      expect(skipped.onCreated).toHaveBeenCalledTimes(1);
    });
    expect(mocks.onboardingProbe).not.toHaveBeenCalled();
    expect(mocks.onboardingCreate).toHaveBeenCalledExactlyOnceWith({
      accountId: "synthetic-account",
      slug: draft.slug,
      description,
      memoryEnabled: true,
      defaultKinds: true,
      playbookIds: [],
      onboarding: { revision: 1 },
    });
  });

  it.each([
    [
      { repoUrl, connection: { kind: "pat" } },
      "Enter the token again on the Git step. It isn't kept after a reload.",
    ],
    [{ repoUrl, connection: null }, "Check the repository again on the Git step."],
    [
      { repoUrl, connection: { kind: "github_app", integrationId: "" } },
      "Check the repository again on the Git step.",
    ],
    [
      { repoUrl, connection: { kind: "gitlab_bot", integrationId: "" } },
      "Check the repository again on the Git step.",
    ],
  ] satisfies [OnboardingProjectRepository, string][])(
    "blocks Create for an incomplete repository but allows Back and Skip (%j)",
    (selectedRepository, message) => {
      mocks.statefulHooks = true;
      const form = mountForm(draft, selectedRepository);
      const tree = form.render();
      expect(
        jsxNodes<ElementProps>(tree).find((node) => node.type === SettingsAttentionCallout)?.props
          .children,
      ).toBe(message);
      const actions = find(tree, (props) => props.submitTestId === "new-project-save");
      expect(actions.disabled).toBe(true);
      expect(actions.cancelLabel).toBe("Skip");
      actions.onCancel?.();
      expect(form.onCancel).toHaveBeenCalledOnce();
      expect(find(tree, (props) => props["data-testid"] === "new-project-back-git").disabled).toBe(
        false,
      );
      submit(tree);
      expect(mocks.onboardingProbe).not.toHaveBeenCalled();
      expect(mocks.onboardingCreate).not.toHaveBeenCalled();
    },
  );

  it("shows an over-long slug as it is typed, sends nothing for it, and clears it on correction", async () => {
    vi.useFakeTimers();
    mocks.statefulHooks = true;
    const form = mountForm(draft, repository);
    field(form.render(), "new-project-slug").onChange("a".repeat(129));
    expect(field(form.render(), "new-project-slug").error).toBe(
      "Slug must be at most 128 characters",
    );
    await vi.advanceTimersByTimeAsync(400);
    expect(form.saveDraft).not.toHaveBeenCalled();
    submit(form.render());
    await vi.advanceTimersByTimeAsync(0);
    expect(form.saveDraft).not.toHaveBeenCalled();
    // Create has settled, so only the slug check can refuse Back.
    const back = () =>
      find(form.render(), (props) => props["data-testid"] === "new-project-back-git");
    expect(back().disabled).toBe(false);
    back().onClick?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(form.saveDraft).not.toHaveBeenCalled();
    expect(form.onBack).not.toHaveBeenCalled();
    expect(mocks.onboardingProbe).not.toHaveBeenCalled();
    expect(mocks.error).not.toHaveBeenCalled();

    field(form.render(), "new-project-slug").onChange("a".repeat(128));
    expect(field(form.render(), "new-project-slug").error).toBeNull();
    await vi.advanceTimersByTimeAsync(400);
    expect(form.saveDraft).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ slug: "a".repeat(128) }),
      1,
    );
  });

  it("holds the form during the Back flush and shows its delayed slug refusal under Slug", async () => {
    mocks.statefulHooks = true;
    const form = mountForm(draft, repository);
    let refuse: (failure: Error) => void = () => undefined;
    form.saveDraft.mockImplementationOnce(
      () =>
        new Promise<number | null>((_, reject) => {
          refuse = reject;
        }),
    );
    find(form.render(), (props) => props["data-testid"] === "new-project-back-git").onClick?.();
    const held = form.render();
    expect(field(held, "new-project-slug").disabled).toBe(true);
    expect(find(held, (props) => props["data-testid"] === "new-project-back-git").disabled).toBe(
      true,
    );
    refuse(inputRefusal({ "draft.slug": "Slug refused" }));
    await vi.waitFor(() => {
      expect(field(form.render(), "new-project-slug").error).toBe("Slug refused");
    });
    expect(field(form.render(), "new-project-slug").disabled).toBe(false);
    expect(form.onBack).not.toHaveBeenCalled();
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it("shows an empty slug and a server slug refusal under Slug instead of a toast", async () => {
    mocks.statefulHooks = true;
    const empty = mountForm({ ...draft, slug: "" }, repository);
    submit(empty.render());
    await vi.waitFor(() => {
      expect(field(empty.render(), "new-project-slug").error).toBe("Slug is required");
    });
    expect(mocks.onboardingProbe).not.toHaveBeenCalled();
    harness.dispose();

    mocks.onboardingCreate.mockRejectedValue(inputRefusal({ slug: "This name is reserved" }));
    const form = mountForm(draft, repository);
    submit(form.render());
    await vi.waitFor(() => {
      expect(field(form.render(), "new-project-slug").error).toBe("This name is reserved");
    });
    expect(mocks.error).not.toHaveBeenCalled();
    field(form.render(), "new-project-slug").onChange("renamed");
    expect(field(form.render(), "new-project-slug").error).toBeNull();
  });

  it("autosaves only project fields with the new description", async () => {
    vi.useFakeTimers();
    mocks.statefulHooks = true;
    const form = mountForm(draft, repository);
    find(form.render(), (props) => props["data-testid"] === "new-project-description").onChange?.({
      target: { value: "Updated" },
    });
    form.render();
    await vi.advanceTimersByTimeAsync(400);
    expect(form.saveDraft).toHaveBeenCalledExactlyOnceWith(
      {
        slug: draft.slug,
        description: "Updated",
        memoryEnabled: true,
        defaultKinds: true,
        playbookIds: draft.playbookIds,
      },
      1,
    );
  });
});

describe("git secret form failures", () => {
  it("disables repository verification without a connected runtime", async () => {
    mocks.connected = false;
    const tree = create();
    expect(find(tree, (props) => props.submitTestId === "new-project-save").disabled).toBe(true);
    submit(tree);
    expect(mocks.publicKey).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(mocks.error).toHaveBeenCalledWith("Connect a runtime to verify the repository.");
    });
    expect(find(create(false), (props) => props.submitTestId === "new-project-save").disabled).toBe(
      false,
    );
  });
  it("uses the offline instructions for a probe PRECONDITION_FAILED", async () => {
    mocks.fail = Object.assign(new Error("Connect a runtime to reach the repository."), {
      data: { code: "PRECONDITION_FAILED" },
    });
    submit(create());
    await vi.waitFor(() => {
      expect(mocks.error).toHaveBeenCalledWith("Connect a runtime to verify the repository.");
    });
  });
  it("opens an atomic URL and token form when the repository origin changes", () => {
    const root = ProjectSettingsRepository({ projectId: mocks.project.id });
    if (!isValidElement<ElementProps>(root)) throw new Error("Settings missing");
    const rows = renderFunction(root.props.children);
    const decide = vi.fn();
    find(rows, (props) => props.id === "project-repo-url").requestSave?.(
      "https://another.example.test/o/r",
      decide,
    );
    expect(decide).toHaveBeenCalledExactlyOnceWith(false);
    expect(mocks.content).not.toBeNull();
    expect(mocks.mutate).not.toHaveBeenCalled();
    mocks.index = 0;
    mocks.states = [1, "https://another.example.test/o/r", "", "", null, [], false, false];
    mocks.connected = false;
    const form = renderFunction(mocks.content);
    expect(find(form, (props) => props.submitTestId === "project-repo-attach-next").disabled).toBe(
      true,
    );
  });
  it("allows a same-origin URL to use a single-field update", async () => {
    const root = ProjectSettingsRepository({ projectId: mocks.project.id });
    if (!isValidElement<ElementProps>(root)) throw new Error("Settings missing");
    const field = find(
      renderFunction(root.props.children),
      (props) => props.id === "project-repo-url",
    );
    const value = "https://git.example.test/o/new";
    const decide = vi.fn();
    field.requestSave?.(value, decide);
    expect(decide).toHaveBeenCalledExactlyOnceWith(true);
    await expect(field.save?.(value)).rejects.toBe(mocks.fail);
    expect(mocks.probe).toHaveBeenCalledExactlyOnceWith({
      id: mocks.project.id,
      repoUrl: value,
    });
    expect(mocks.content).toBeNull();
  });
  it.each([
    ["repository URL", "project-repo-url", "https://git.example.test/o/new"],
    ["default branch", "project-default-branch", "release"],
  ])(
    "sends no scalar %s save once the served contract moved to remotes",
    async (_label, id, value) => {
      mocks.surfacesFetch.mockResolvedValue({ remotes: true, removal: true, branchEditing: true });
      const root = ProjectSettingsRepository({ projectId: mocks.project.id });
      if (!isValidElement<ElementProps>(root)) throw new Error("Settings missing");
      const field = find(renderFunction(root.props.children), (props) => props.id === id);
      await expect(field.save?.(value)).rejects.toBeInstanceOf(StaleRepositoryFormError);
      expect(mocks.surfacesFetch).toHaveBeenCalledOnce();
      expect(mocks.surfacesSetData).toHaveBeenCalledWith(undefined, {
        remotes: true,
        removal: true,
        branchEditing: true,
      });
      expect(mocks.probe).not.toHaveBeenCalled();
    },
  );
  it("keeps a scalar save unsent and says why when the served contract cannot be read", async () => {
    mocks.surfacesFetch.mockRejectedValue(new Error("offline"));
    const root = ProjectSettingsRepository({ projectId: mocks.project.id });
    if (!isValidElement<ElementProps>(root)) throw new Error("Settings missing");
    const field = find(
      renderFunction(root.props.children),
      (props) => props.id === "project-default-branch",
    );
    const failure = field.save?.("release");
    await expect(failure).rejects.toBeInstanceOf(RemoteSurfacesCheckError);
    await expect(failure).rejects.toThrow("Couldn't check repository setup.");
    expect(mocks.probe).not.toHaveBeenCalled();
  });
  it("toasts once on the first failed create", async () => {
    submit(create());
    await vi.waitFor(() => {
      expect(mocks.error).toHaveBeenCalledTimes(1);
    });
    expect(mocks.error).toHaveBeenCalledWith("Synthetic request failed");
  });
  it("omits hidden repository details and toasts once on a refused repo-less create", async () => {
    mocks.fail = trpcFailure("CONFLICT", "Synthetic request failed");
    submit(create(false));
    await vi.waitFor(() => {
      expect(mocks.error).toHaveBeenCalledTimes(1);
    });
    expect(mocks.publicKey).not.toHaveBeenCalled();
    expect(mocks.probe).toHaveBeenCalledExactlyOnceWith({
      accountId: "synthetic-account",
      slug: "synthetic-project",
      description: "",
      memoryEnabled: true,
      defaultKinds: true,
      playbookIds: [],
      onboarding: undefined,
    });
  });
  it("toasts once on the first failed token replacement", async () => {
    const root = ProjectSettingsRepository({ projectId: mocks.project.id });
    if (!isValidElement<ElementProps>(root)) throw new Error("Settings missing");
    const rows = renderFunction(root.props.children);
    find(rows, (props) => props["data-testid"] === "settings-git-token-open").onClick?.();
    mocks.index = 0;
    mocks.states = ["synthetic-token", false];
    submit(renderFunction(mocks.content));
    await vi.waitFor(() => {
      expect(mocks.error).toHaveBeenCalledTimes(1);
    });
    expect(mocks.error).toHaveBeenCalledWith("Synthetic request failed");
  });
});

function rowsFor(connection: typeof mocks.project.connection): ReactNode {
  mocks.project.connection = connection;
  const root = ProjectSettingsRepository({ projectId: mocks.project.id });
  if (!isValidElement<ElementProps>(root)) throw new Error("Settings missing");
  return renderFunction(root.props.children);
}

function has(tree: ReactNode, predicate: (props: ElementProps) => boolean): boolean {
  try {
    find(tree, predicate);
    return true;
  } catch {
    return false;
  }
}

describe("project connection row", () => {
  const app = {
    kind: "github_app" as const,
    integrationId: "int-app",
    label: "GitHub App · installation acme",
    ready: true,
    problems: [],
    warnings: [],
  };
  const bot = {
    kind: "gitlab_bot" as const,
    integrationId: "int-bot",
    label: "GitLab bot · @unc-bot (group acme/platform)",
    ready: true,
    problems: [],
    warnings: [],
  };
  const pat = {
    kind: "pat" as const,
    integrationId: null,
    label: "Personal access token (fallback)",
    ready: true,
    problems: [],
    warnings: [],
  };
  const none = {
    kind: null,
    integrationId: null,
    label: "Not connected",
    ready: false,
    problems: [{ code: "no_credential", message: "Nothing can clone or push." }],
    warnings: [],
  };

  it.each([app, bot, pat])("renders $label with Open only for an App or bot", (connection) => {
    const opened = vi.fn();
    const tree = ProjectConnectionRow({ connection, onOpenIntegration: opened });
    const label = find(tree, (props) => props["data-testid"] === "settings-connection-label");
    expect(label.children).toBe(connection.label);
    const row = find(tree, (props) => props["data-testid"] === "settings-connection-row");
    expect(row.className).toContain("max-sm:flex-col");
    const open = has(tree, (props) => props["data-testid"] === "settings-connection-open");
    expect(open).toBe(connection.kind !== "pat");
    if (open) {
      find(tree, (props) => props["data-testid"] === "settings-connection-open").onClick?.();
      expect(opened).toHaveBeenCalledWith(connection.integrationId);
    }
  });

  it("shows the signed-commit callout and Refresh pending state", () => {
    const refresh = vi.fn();
    const message =
      "Branch main requires signed commits; unc cannot push to it. Remove the rule or change the default branch, then Refresh.";
    const tree = ProjectConnectionRow({
      connection: {
        ...pat,
        ready: false,
        problems: [{ code: "signed_commits_required", message }],
      },
      onRefresh: refresh,
      refreshing: true,
    });
    expect(
      find(
        tree,
        (props) => props["data-testid"] === "settings-connection-problem-signed_commits_required",
      ).children,
    ).toBe(message);
    expect(
      find(tree, (props) => props["data-testid"] === "settings-connection-refresh").disabled,
    ).toBe(true);
    const button = find(tree, (props) => props["data-testid"] === "settings-connection-refresh");
    expect(
      Children.toArray(button.children)
        .filter((child) => typeof child === "string")
        .join("")
        .trim(),
    ).toBe("Refresh");
    expect(has(button.children, (props) => props.className === "size-3.5")).toBe(true);
    const ready = ProjectConnectionRow({ connection: pat, onRefresh: refresh });
    find(ready, (props) => props["data-testid"] === "settings-connection-refresh").onClick?.();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("renders a no_credential callout with the settings copy", () => {
    const tree = ProjectConnectionRow({ connection: none });
    const callout = find(
      tree,
      (props) => props["data-testid"] === "settings-connection-problem-no_credential",
    );
    expect(callout.children).toBe(
      "Nothing can clone or push to this repository. Set a Git token below, or install the App or add the bot in org integrations.",
    );
  });

  it("renders rule warnings under Connection and keeps webhook warnings separate", () => {
    const message =
      "Couldn't read branch rules for main with this credential. Signed-commit requirements are unchecked.";
    const connection = {
      ...pat,
      warnings: [
        { code: "branch_rules_unchecked", message },
        {
          code: "gitlab_bot_webhook_denied",
          message: "Webhook administration needs Maintainer access.",
        },
      ],
    };
    const tree = ProjectConnectionRow({ connection });
    expect(
      find(
        tree,
        (props) => props["data-testid"] === "settings-connection-warning-branch_rules_unchecked",
      ).children,
    ).toBe(message);
    expect(
      has(
        tree,
        (props) => props["data-testid"] === "settings-connection-problem-branch_rules_unchecked",
      ),
    ).toBe(false);
    const rows = rowsFor(connection);
    expect(
      has(
        rows,
        (props) => props["data-testid"] === "settings-webhook-warning-branch_rules_unchecked",
      ),
    ).toBe(false);
    expect(
      find(
        rows,
        (props) => props["data-testid"] === "settings-webhook-warning-gitlab_bot_webhook_denied",
      ).children,
    ).toBe("Webhook administration needs Maintainer access.");
    expect(
      has(
        tree,
        (props) => props["data-testid"] === "settings-connection-warning-gitlab_bot_webhook_denied",
      ),
    ).toBe(false);
  });

  it("shows Token belongs to only for a PAT connection", () => {
    expect(has(rowsFor(pat), (props) => props.label === "Token belongs to")).toBe(true);
    expect(has(rowsFor(app), (props) => props.label === "Token belongs to")).toBe(false);
    expect(has(rowsFor(bot), (props) => props.label === "Token belongs to")).toBe(false);
  });

  it("tones the Git token button by connection", () => {
    mocks.project.gitToken = null;
    try {
      const button = (connection: typeof mocks.project.connection) =>
        find(rowsFor(connection), (props) => props["data-testid"] === "settings-git-token-open")
          .className;
      expect(button(app)).toBe("btn");
      expect(button(none)).toBe("btn btn-success");
    } finally {
      mocks.project.gitToken = { last4: "test" };
    }
    expect(
      find(rowsFor(app), (props) => props["data-testid"] === "settings-git-token-open").className,
    ).toBe("btn btn-attention");
  });
});

describe("coverage-aware repository forms", () => {
  const uncovered = {
    coveredBy: null,
    pending: false,
    uncovered: true,
    kind: null,
    integrationId: null,
    error: null,
  };
  it("asks for a token only once coverage resolved to nothing", () => {
    expect(localAttachErrors("https://github.com/o/r", "", uncovered)).toEqual([
      UNCOVERED_REPOSITORY_MESSAGE,
    ]);
    expect(
      localAttachErrors("https://github.com/o/r", "", {
        coveredBy: "GitHub App · installation acme",
        kind: "github_app",
        integrationId: "int-app",
        error: null,
        pending: false,
        uncovered: false,
      }),
    ).toEqual([]);
    expect(
      localAttachErrors("https://github.com/o/r", "", {
        coveredBy: null,
        kind: null,
        integrationId: null,
        error: null,
        pending: true,
        uncovered: false,
      }),
    ).toEqual([]);
    expect(localAttachErrors("https://github.com/o/r", "pat", uncovered)).toEqual([]);
  });

  it("creates a covered project without a token and probes without one", async () => {
    mocks.coverage = {
      kind: "github_app",
      label: "GitHub App · installation acme",
      integrationId: "int-app",
    };
    submit(create(true, ""));
    await vi.waitFor(() => {
      expect(mocks.probe).toHaveBeenCalledTimes(1);
    });
    expect(mocks.probe).toHaveBeenCalledWith(expect.objectContaining({ gitToken: undefined }));
    expect(mocks.publicKey).not.toHaveBeenCalled();
  });

  function mountSettings(repoUrl: string, gitToken = "") {
    mocks.statefulHooks = true;
    const render = harness.mount();
    const view = () => render(() => ProjectCreateForm({ accountId: "synthetic-account" }));
    field(view(), "new-project-repo").onChange(repoUrl);
    if (gitToken) field(view(), "new-project-token").onChange(gitToken);
    return view;
  }

  it("shows an uncovered create without a token under Git token with the both-ways-out copy", async () => {
    try {
      const view = mountSettings("https://git.example.test/o/r");
      submit(view());
      await vi.waitFor(() => {
        expect(field(view(), "new-project-token").error).toBe(UNCOVERED_REPOSITORY_MESSAGE);
      });
      expect(mocks.probe).not.toHaveBeenCalled();
      expect(mocks.error).not.toHaveBeenCalled();
      field(view(), "new-project-token").onChange("synthetic-token");
      expect(field(view(), "new-project-token").error).toBeNull();
      field(view(), "new-project-token").onChange("");
      submit(view());
      await vi.waitFor(() => {
        expect(field(view(), "new-project-token").error).toBe(UNCOVERED_REPOSITORY_MESSAGE);
      });
      // The refusal judged that repository's coverage, so another repository retires it.
      field(view(), "new-project-repo").onChange("https://git.example.test/o/other");
      expect(field(view(), "new-project-token").error).toBeNull();
    } finally {
      harness.dispose();
      mocks.statefulHooks = false;
    }
  });

  it.each([
    [
      "the server's missing-token refusal while coverage is pending",
      new TRPCClientError(UNCOVERED_REPOSITORY_MESSAGE, {
        result: {
          error: {
            code: -32600,
            message: UNCOVERED_REPOSITORY_MESSAGE,
            data: { code: "BAD_REQUEST", httpStatus: 400, inputErrors: null },
          },
        },
      }),
      "new-project-token",
      UNCOVERED_REPOSITORY_MESSAGE,
    ],
    [
      "a repository URL refusal",
      inputRefusal({ repoUrl: "GitHub repo URL must include owner and repository" }),
      "new-project-repo",
      "GitHub repo URL must include owner and repository",
    ],
  ])("shows %s under its field", async (_, refusal, testId, message) => {
    try {
      mocks.coverageFetching = true;
      mocks.fail = refusal;
      const view = mountSettings("https://github.com/acme/project");
      submit(view());
      await vi.waitFor(() => {
        expect(field(view(), testId).error).toBe(message);
      });
      expect(mocks.probe).toHaveBeenCalledOnce();
      expect(mocks.error).not.toHaveBeenCalled();
    } finally {
      harness.dispose();
      mocks.statefulHooks = false;
    }
  });

  it.each([
    ["a settled uncovered URL that names no repository", "https://github.com/acme", ""],
    ["an ssh:// URL with a token", "ssh://git@github.com/acme/project", "synthetic-token"],
  ])("shows %s under Repository URL before any token check", async (_, repoUrl, gitToken) => {
    try {
      const view = mountSettings(repoUrl, gitToken);
      submit(view());
      await vi.waitFor(() => {
        expect(field(view(), "new-project-repo").error).toBe(repositoryUrlError(repoUrl));
      });
      expect(repositoryUrlError(repoUrl)).not.toBeNull();
      expect(field(view(), "new-project-token").error).toBeNull();
      expect(mocks.probe).not.toHaveBeenCalled();
      expect(mocks.publicKey).not.toHaveBeenCalled();
      expect(mocks.error).not.toHaveBeenCalled();
    } finally {
      harness.dispose();
      mocks.statefulHooks = false;
    }
  });

  it("shows a URL the token cannot be bound to under Repository URL without probing", async () => {
    try {
      const view = mountSettings("https://user@github.com/acme/project", "synthetic-token");
      submit(view());
      await vi.waitFor(() => {
        // The URL parser refuses user-info before the token binding would.
        expect(field(view(), "new-project-repo").error).toContain("username or password");
      });
      expect(mocks.probe).not.toHaveBeenCalled();
      expect(mocks.publicKey).not.toHaveBeenCalled();
      expect(mocks.error).not.toHaveBeenCalled();
    } finally {
      harness.dispose();
      mocks.statefulHooks = false;
    }
  });
});

describe("webhook delivery source", () => {
  it.each([
    ["signed", "Signed"],
    ["secret_token", "Secret token"],
  ] as const)("shows the read-only %s label", (authentication, label) => {
    mocks.webhookSource = "project";
    mocks.webhookAuthentication = authentication;
    const tree = WebhookRow({ projectId: mocks.project.id });
    expect(find(tree, (props) => props.children === label)).toBeDefined();
    expect(find(tree, (props) => props["data-testid"] === "settings-webhook-setup").disabled).toBe(
      false,
    );
    mocks.webhookAuthentication = undefined;
  });

  it("shows App delivery without a registration button", () => {
    mocks.webhookSource = "github_app";
    const tree = WebhookRow({ projectId: mocks.project.id });
    expect(find(tree, (props) => props.children === "Delivered by GitHub App")).toBeDefined();
    expect(() => find(tree, (props) => props["data-testid"] === "settings-webhook-setup")).toThrow(
      "Element missing",
    );
  });
  it("offers registration for a project hook", () => {
    mocks.webhookSource = "project";
    const tree = WebhookRow({ projectId: mocks.project.id });
    expect(find(tree, (props) => props["data-testid"] === "settings-webhook-setup").disabled).toBe(
      false,
    );
  });
});

vi.mock("@/lib/kbs-account-key", () => ({
  getVerifiedSealingKey: (key: { kid: string; publicKey: string }) => Promise.resolve(key),
}));

vi.mock("@/components/settings/kbs-key-pending-notice", () => ({
  useKbsKeyPending: () => false,
  KbsKeyPendingNotice: () => null,
}));

/** A tRPC failure as the client receives it, with the server's error code. */
/** An action guard a write carries: whether its action is still current. */
function isGuard(value: { current?: () => boolean }): boolean {
  return typeof value.current === "function";
}

function trpcFailure(code: string, message: string) {
  return new TRPCClientError(message, {
    result: { error: { code: -32000, message, data: { code, httpStatus: 500 } } },
  });
}

const COVERED_URL = "https://github.com/acme/project";
const READY = {
  ready: true,
  label: "GitHub App · installation acme",
  kind: "github_app",
  integrationId: "int-app",
  problems: [],
  warnings: [],
};
const BLOCKED = {
  ready: false,
  label: "Not connected",
  kind: null,
  integrationId: null,
  problems: [{ code: "no_credential", message: "No eligible credential." }],
  warnings: [],
};
const PREVIEW = {
  repoUrl: COVERED_URL,
  gitProvider: "github",
  origin: "https://github.com",
  forgeRepoId: "101",
  defaultBranch: "main",
};

/** Coverage answers per URL, each fetched at `at`. An entry with `error` is a failed refetch. */
function coverageAnswers(answers: Map<string, { data?: object; at: number; error?: Error }>) {
  mocks.remotesCoverage.mockImplementation((input: { repoUrl: string }) => {
    const answer = answers.get(input.repoUrl);
    if (!answer) return NO_COVERAGE_ANSWER;
    return {
      ...NO_COVERAGE_ANSWER,
      data: answer.data,
      isSuccess: !answer.error,
      isError: !!answer.error,
      error: answer.error ?? null,
      dataUpdatedAt: answer.at,
    };
  });
}

function statusOf(tree: ReactNode, testId: string): ReactNode {
  const row = jsxNodes<{ children?: ReactNode; testId?: string; status?: ReactNode }>(tree).find(
    (node) => node.props.testId === testId,
  );
  if (!row) throw new Error(`${testId} missing`);
  return row.props.status ? renderFunction(row.props.status) : null;
}

function hasTestId(tree: ReactNode, testId: string): boolean {
  return jsxNodes<ElementProps>(tree).some((node) => node.props["data-testid"] === testId);
}

describe("project remotes contract", () => {
  afterEach(() => {
    harness.dispose();
    mocks.statefulHooks = false;
    vi.useRealTimers();
  });

  describe("writeOutcome", () => {
    it.each([
      "BAD_REQUEST",
      "CONFLICT",
      "PRECONDITION_FAILED",
      "FORBIDDEN",
      "UNAUTHORIZED",
      "NOT_FOUND",
      "PARSE_ERROR",
      "TOO_MANY_REQUESTS",
    ])("treats %s as an explicit refusal", (code) => {
      expect(writeOutcome(trpcFailure(code, "Refused"))).toEqual({
        kind: "refused",
        code,
        message: "Refused",
      });
    });

    it.each([
      ["INTERNAL_SERVER_ERROR", trpcFailure("INTERNAL_SERVER_ERROR", "boom")],
      ["TIMEOUT", trpcFailure("TIMEOUT", "slow")],
      ["CLIENT_CLOSED_REQUEST", trpcFailure("CLIENT_CLOSED_REQUEST", "closed")],
      ["BAD_GATEWAY", trpcFailure("BAD_GATEWAY", "gateway")],
      ["SERVICE_UNAVAILABLE", trpcFailure("SERVICE_UNAVAILABLE", "down")],
      ["GATEWAY_TIMEOUT", trpcFailure("GATEWAY_TIMEOUT", "late")],
      ["an unknown code", trpcFailure("SOMETHING_NEW", "new")],
      [
        "an abort",
        new TRPCClientError("The operation was aborted", {
          cause: new DOMException("Aborted", "AbortError"),
        }),
      ],
      ["an unparseable response", new TRPCClientError("Unexpected token < in JSON")],
      ["a network error", new TypeError("Failed to fetch")],
    ])("treats %s as uncertain", (_label, error) => {
      expect(writeOutcome(error)).toEqual({ kind: "uncertain" });
    });

    it("maps runtime copy only to repository_runtime_required", () => {
      expect(
        verificationFailure(trpcFailure("PRECONDITION_FAILED", "repository_runtime_required")),
      ).toEqual({ kind: "runtime" });
      expect(verificationFailure(trpcFailure("PRECONDITION_FAILED", "Close tasks first."))).toEqual(
        { kind: "refused", message: "Close tasks first." },
      );
      expect(verificationFailure(trpcFailure("BAD_REQUEST", "No access."))).toEqual({
        kind: "access",
        message: "No access.",
      });
      expect(verificationFailure(trpcFailure("CONFLICT", "Changed."))).toEqual({
        kind: "conflict",
        message: "Changed.",
      });
    });
  });

  describe("New project", () => {
    function mountNewProject() {
      mocks.statefulHooks = true;
      mocks.surfaces = { remotes: true, removal: true, branchEditing: false };
      const render = harness.mount();
      const onOpenIntegrations = vi.fn();
      const view = () =>
        render(() => ProjectCreateForm({ accountId: "synthetic-account", onOpenIntegrations }));
      view();
      field(view(), "new-project-slug").onChange("synthetic-project");
      field(view(), "new-project-repo").onChange(COVERED_URL);
      return { view, onOpenIntegrations };
    }
    const saveButton = (tree: ReactNode) =>
      find(tree, (props) => props.submitTestId === "new-project-save");

    it("waits for the capability before Create, with or without Git, and offers Retry on failure", async () => {
      mocks.statefulHooks = true;
      mocks.surfacesQuery = { data: undefined, isPending: true, error: null };
      const render = harness.mount();
      const view = () => render(() => ProjectCreateForm({ accountId: "synthetic-account" }));
      field(view(), "new-project-slug").onChange("synthetic-project");
      field(view(), "new-project-repo").onChange(COVERED_URL);
      expect(saveButton(view()).disabled).toBe(true);
      expect(jsxNodes(view()).some((node) => node.type === GitTokenRowComponent)).toBe(false);
      submit(view());
      find(
        view(),
        (props) => props["data-testid"] === "new-project-connect-repository",
      ).onCheckedChange?.(false);
      expect(saveButton(view()).disabled).toBe(true);
      submit(view());
      await Promise.resolve();
      expect(mocks.probe).not.toHaveBeenCalled();
      expect(mocks.remotes.probe).not.toHaveBeenCalled();
      expect(mocks.remotes.createForAccount).not.toHaveBeenCalled();

      mocks.surfacesQuery = { data: undefined, isPending: false, error: new Error("offline") };
      const retry = jsxNodes<{ children?: ReactNode; onRetry?: () => void }>(view()).find(
        (node) => node.type === RemoteSurfacesRetry,
      );
      expect(retry).toBeDefined();
      retry?.props.onRetry?.();
      expect(mocks.surfacesRefetch).toHaveBeenCalledOnce();
      expect(saveButton(view()).disabled).toBe(true);
    });

    it("sends no create when the served contract cannot be read, and Retry sends it", async () => {
      coverageAnswers(new Map([[COVERED_URL, { data: READY, at: 1 }]]));
      mocks.remotes.probe.mockResolvedValue(PREVIEW);
      mocks.remotes.createForAccount.mockResolvedValue({
        id: "created",
        slug: "synthetic-project",
      });
      const { view } = mountNewProject();
      mocks.surfacesFetch.mockRejectedValueOnce(new Error("offline"));
      submit(view());
      const retry = await vi.waitFor(() => {
        const found = jsxNodes<{ onRetry: () => void; children?: ReactNode }>(view()).find(
          (node) => node.type === RemoteSurfacesRetry,
        );
        if (!found) throw new Error("Retry missing");
        return found;
      });
      expect(mocks.remotes.probe).not.toHaveBeenCalled();
      expect(mocks.remotes.createForAccount).not.toHaveBeenCalled();
      expect(hasTestId(view(), "new-project-unconfirmed")).toBe(false);
      retry.props.onRetry();
      await vi.waitFor(() => {
        expect(mocks.remotes.createForAccount).toHaveBeenCalledOnce();
      });
      expect(mocks.remotes.probe).toHaveBeenCalledOnce();
    });

    it("creates with the exact verified preview and no token field", async () => {
      coverageAnswers(new Map([[COVERED_URL, { data: READY, at: 1 }]]));
      mocks.remotes.probe.mockResolvedValue(PREVIEW);
      mocks.remotes.createForAccount.mockResolvedValue({
        id: "created",
        slug: "synthetic-project",
      });
      const { view } = mountNewProject();
      expect(jsxNodes(view()).some((node) => node.type === GitTokenRowComponent)).toBe(false);
      expect(hasTestId(statusOf(view(), "new-project-repo"), "new-project-coverage")).toBe(true);
      expect(saveButton(view()).disabled).toBe(false);
      submit(view());
      await vi.waitFor(() => {
        expect(mocks.remotes.createForAccount).toHaveBeenCalledOnce();
      });
      expect(mocks.remotes.probe).toHaveBeenCalledExactlyOnceWith({
        accountId: "synthetic-account",
        repoUrl: COVERED_URL,
      });
      const sent = mocks.remotes.createForAccount.mock.lastCall?.[0] as { preview: object };
      expect(sent.preview).toBe(PREVIEW);
      expect(JSON.stringify(mocks.remotes.createForAccount.mock.calls)).not.toContain("gitToken");
      expect(mocks.probe).not.toHaveBeenCalled();
    });

    it("drops Ready after a setup conflict until a fresh answer, and shows the blocked answer", async () => {
      const answers = new Map([[COVERED_URL, { data: READY as object, at: 1 }]]);
      coverageAnswers(answers);
      mocks.remotes.probe.mockRejectedValue(
        trpcFailure("CONFLICT", "Repository setup changed. Reload and verify again."),
      );
      const { view, onOpenIntegrations } = mountNewProject();
      submit(view());
      await vi.waitFor(() => {
        expect(mocks.coverageInvalidate).toHaveBeenCalledExactlyOnceWith({
          accountId: "synthetic-account",
          repoUrl: COVERED_URL,
        });
      });
      const notice = jsxNodes<{
        children?: ReactNode;
        testId?: string;
        failure?: { message?: string };
      }>(view()).find((node) => node.props.testId === "new-project-verification-error");
      expect(notice?.props.failure?.message).toBe(
        "Repository setup changed. Reload and verify again.",
      );
      // The cached Ready predates the refusal.
      expect(saveButton(view()).disabled).toBe(true);
      expect(hasTestId(statusOf(view(), "new-project-repo"), "new-project-coverage")).toBe(false);
      expect(field(view(), "new-project-slug").value).toBe("synthetic-project");

      answers.set(COVERED_URL, { data: BLOCKED, at: Date.now() + 60_000 });
      const status = statusOf(view(), "new-project-repo");
      expect(hasTestId(status, "new-project-coverage-blocked")).toBe(true);
      find(
        status,
        (props) => props["data-testid"] === "new-project-coverage-open-integrations",
      ).onClick?.();
      expect(onOpenIntegrations).toHaveBeenCalledOnce();
      expect(saveButton(view()).disabled).toBe(true);
      expect(mocks.remotes.createForAccount).not.toHaveBeenCalled();
    });

    it("clears Ready when the coverage refetch fails", () => {
      const answers = new Map<string, { data?: object; at: number; error?: Error }>([
        [COVERED_URL, { data: READY, at: 1 }],
      ]);
      coverageAnswers(answers);
      const { view } = mountNewProject();
      expect(saveButton(view()).disabled).toBe(false);
      answers.set(COVERED_URL, { data: READY, at: 1, error: new Error("offline") });
      const status = statusOf(view(), "new-project-repo");
      expect(hasTestId(status, "new-project-coverage-error")).toBe(true);
      expect(hasTestId(status, "new-project-coverage")).toBe(false);
      expect(saveButton(view()).disabled).toBe(true);
    });

    it.each([
      ["runtime", trpcFailure("PRECONDITION_FAILED", "repository_runtime_required"), "runtime"],
      ["another precondition", trpcFailure("PRECONDITION_FAILED", "Not yet."), "message"],
      ["access", trpcFailure("BAD_REQUEST", "The integration cannot read it."), "access"],
    ])("maps a %s refusal of the probe and keeps the draft", async (_label, error, kind) => {
      coverageAnswers(new Map([[COVERED_URL, { data: READY, at: 1 }]]));
      mocks.remotes.probe.mockRejectedValue(error);
      const { view, onOpenIntegrations } = mountNewProject();
      submit(view());
      await vi.waitFor(() => {
        expect(mocks.remotes.probe).toHaveBeenCalledOnce();
      });
      await Promise.resolve();
      const notice = jsxNodes<{
        children?: ReactNode;
        testId?: string;
        failure?: { kind: string };
      }>(view()).find((node) => node.props.testId === "new-project-verification-error");
      expect(notice?.props.failure?.kind).toBe(kind);
      if (kind === "access") {
        const rendered = renderFunction(notice);
        find(
          rendered,
          (props) => props["data-testid"] === "new-project-verification-error-open-integrations",
        ).onClick?.();
        expect(onOpenIntegrations).toHaveBeenCalledOnce();
        expect(saveButton(view()).disabled).toBe(true);
      } else if (kind === "runtime") {
        // The refused answer no longer counts as Ready: a fresh coverage read decides.
        expect(saveButton(view()).disabled).toBe(true);
        expect(mocks.coverageInvalidate).toHaveBeenCalled();
        expect(mocks.integrationsInvalidate).toHaveBeenCalled();
        expect(mocks.runtimeInvalidate).toHaveBeenCalledOnce();
      } else {
        expect(saveButton(view()).disabled).toBe(false);
      }
      expect(field(view(), "new-project-slug").value).toBe("synthetic-project");
      expect(field(view(), "new-project-repo").value).toBe(COVERED_URL);
      expect(mocks.remotes.createForAccount).not.toHaveBeenCalled();
    });

    it("stops between probe and create when the served contract changes", async () => {
      coverageAnswers(new Map([[COVERED_URL, { data: READY, at: 1 }]]));
      mocks.remotes.probe.mockResolvedValue(PREVIEW);
      mocks.surfacesFetch
        .mockResolvedValueOnce({ remotes: true, removal: true, branchEditing: false })
        .mockResolvedValueOnce({ remotes: false, removal: false, branchEditing: false });
      const { view } = mountNewProject();
      submit(view());
      await vi.waitFor(() => {
        expect(mocks.surfacesFetch).toHaveBeenCalledTimes(2);
      });
      await Promise.resolve();
      expect(mocks.remotes.probe).toHaveBeenCalledOnce();
      expect(mocks.remotes.createForAccount).not.toHaveBeenCalled();
      expect(jsxNodes(view()).some((node) => node.type === StaleRepositoryForm)).toBe(true);
    });

    it("sends no legacy write once the served contract moved to remotes", async () => {
      mocks.statefulHooks = true;
      mocks.coverage = { kind: "github_app", label: "GitHub App", integrationId: "int-app" };
      mocks.surfacesFetch.mockResolvedValue({ remotes: true, removal: true, branchEditing: false });
      const render = harness.mount();
      const view = () => render(() => ProjectCreateForm({ accountId: "synthetic-account" }));
      field(view(), "new-project-slug").onChange("synthetic-project");
      field(view(), "new-project-repo").onChange(COVERED_URL);
      submit(view());
      await vi.waitFor(() => {
        expect(mocks.surfacesFetch).toHaveBeenCalledOnce();
      });
      await Promise.resolve();
      expect(mocks.probe).not.toHaveBeenCalled();
      expect(mocks.remotes.probe).not.toHaveBeenCalled();
      expect(jsxNodes(view()).some((node) => node.type === StaleRepositoryForm)).toBe(true);
      // The fence sends its own read rather than reusing one in flight, and
      // caches the answer it acted on without cancelling the page's reads.
      expect(mocks.surfacesCancel).not.toHaveBeenCalled();
      expect(mocks.surfacesSetData).toHaveBeenCalledExactlyOnceWith(undefined, {
        remotes: true,
        removal: true,
        branchEditing: false,
      });
    });
  });

  describe("onboarding Project step", () => {
    const draft: OnboardingDraft = {
      ...EMPTY_ONBOARDING_DRAFT,
      repoUrl: COVERED_URL,
      slug: "synthetic-project",
      playbookIds: [],
    };
    function mountOnboarding(
      repository: OnboardingProjectRepository | null,
      flushed: number | null = 7,
    ) {
      mocks.statefulHooks = true;
      mocks.surfaces = { remotes: true, removal: true, branchEditing: false };
      const render = harness.mount();
      const saveDraft = vi
        .fn<(patch: OnboardingDraftPatch, composedRevision: number) => Promise<number | null>>()
        .mockResolvedValue(flushed);
      const refresh = vi.fn(() => Promise.resolve());
      const reconcile = vi.fn(() => Promise.resolve("unfinished" as const));
      const onBack = vi.fn();
      const onConnectRuntime = vi.fn();
      const view = () =>
        render(() =>
          ProjectCreateForm({
            accountId: "synthetic-account",
            repository,
            onboarding: {
              initialDraft: draft,
              saveDraft,
              revision: () => 5,
              refresh,
              reconcile,
              onBack,
              onConnectRuntime,
            },
            cancelLabel: "Skip",
          }),
        );
      return { view, saveDraft, refresh, reconcile, onBack, onConnectRuntime };
    }
    const token = { envelope: TEST_SEALED_ENVELOPE, last4: "test" };

    it.each([
      [
        "PAT",
        { repoUrl: COVERED_URL, connection: { kind: "pat" as const }, gitToken: token },
        true,
      ],
      [
        "native",
        {
          repoUrl: COVERED_URL,
          connection: { kind: "github_app" as const, integrationId: "int-app" },
        },
        false,
      ],
    ])(
      "probes the saved URL at the flushed revision and creates with that preview (%s)",
      async (_label, repository, carriesToken) => {
        mocks.remotes.probeOnboarding.mockResolvedValue(PREVIEW);
        mocks.remotes.createOnboarding.mockResolvedValue({ id: "created", slug: draft.slug });
        const form = mountOnboarding(repository);
        submit(form.view());
        await vi.waitFor(() => {
          expect(mocks.remotes.createOnboarding).toHaveBeenCalledOnce();
        });
        expect(form.saveDraft).toHaveBeenCalledWith(
          expect.any(Object),
          5,
          expect.toSatisfy(isGuard),
        );
        expect(mocks.remotes.probeOnboarding).toHaveBeenCalledExactlyOnceWith({
          accountId: "synthetic-account",
          repoUrl: COVERED_URL,
          step: "project",
          revision: 7,
          ...(carriesToken ? { gitToken: token } : {}),
        });
        const sent = mocks.remotes.createOnboarding.mock.lastCall?.[0] as {
          preview: object;
          revision: number;
          gitToken?: object;
        };
        expect(sent.preview).toBe(PREVIEW);
        expect(sent.revision).toBe(7);
        expect(sent.gitToken).toBe(carriesToken ? token : undefined);
        // Nothing went through a mutation hook.
        expect(mocks.probe).not.toHaveBeenCalled();
        // The page navigates to the project; a status refresh would send it home first.
        expect(form.refresh).not.toHaveBeenCalled();
      },
    );

    it("creates a skipped setup with neither preview nor token", async () => {
      mocks.remotes.createOnboarding.mockResolvedValue({ id: "created", slug: draft.slug });
      const form = mountOnboarding(null);
      submit(form.view());
      await vi.waitFor(() => {
        expect(mocks.remotes.createOnboarding).toHaveBeenCalledOnce();
      });
      expect(mocks.remotes.probeOnboarding).not.toHaveBeenCalled();
      const sent = mocks.remotes.createOnboarding.mock.lastCall?.[0] as object;
      expect(sent).not.toHaveProperty("preview");
      expect(sent).not.toHaveProperty("gitToken");
    });

    it("sends no create when the served contract cannot be read, and Retry sends it", async () => {
      mocks.remotes.createOnboarding.mockResolvedValue({ id: "created", slug: draft.slug });
      const form = mountOnboarding(null);
      mocks.surfacesFetch.mockRejectedValueOnce(new Error("offline"));
      submit(form.view());
      const retry = await vi.waitFor(() => {
        const found = jsxNodes<{ onRetry: () => void; children?: ReactNode }>(form.view()).find(
          (node) => node.type === RemoteSurfacesRetry,
        );
        if (!found) throw new Error("Retry missing");
        return found;
      });
      expect(mocks.remotes.createOnboarding).not.toHaveBeenCalled();
      expect(hasTestId(form.view(), "new-project-unconfirmed")).toBe(false);
      // Nothing was sent, so progress cannot have moved.
      expect(form.refresh).not.toHaveBeenCalled();
      retry.props.onRetry();
      await vi.waitFor(() => {
        expect(mocks.remotes.createOnboarding).toHaveBeenCalledOnce();
      });
      expect(jsxNodes(form.view()).some((node) => node.type === RemoteSurfacesRetry)).toBe(false);
    });

    it("asks to verify again after an uncertain probe, and calls only a sent create unconfirmed", async () => {
      const repository = {
        repoUrl: COVERED_URL,
        connection: { kind: "github_app" as const, integrationId: "int-app" },
      };
      mocks.remotes.probeOnboarding.mockRejectedValueOnce(
        trpcFailure("INTERNAL_SERVER_ERROR", "boom"),
      );
      const form = mountOnboarding(repository);
      submit(form.view());
      const notice = await vi.waitFor(() => {
        const found = jsxNodes<{
          testId?: string;
          failure?: { message?: string };
          children?: ReactNode;
        }>(form.view()).find((node) => node.props.testId === "new-project-verification-error");
        if (!found) throw new Error("Verification notice missing");
        return found;
      });
      expect(notice.props.failure?.message).toBe("Couldn't verify the repository. Try again.");
      expect(mocks.remotes.createOnboarding).not.toHaveBeenCalled();
      expect(hasTestId(form.view(), "new-project-unconfirmed")).toBe(false);

      mocks.remotes.probeOnboarding.mockResolvedValueOnce(PREVIEW);
      mocks.remotes.createOnboarding.mockRejectedValueOnce(
        trpcFailure("INTERNAL_SERVER_ERROR", "boom"),
      );
      submit(form.view());
      await vi.waitFor(() => {
        expect(hasTestId(form.view(), "new-project-unconfirmed")).toBe(true);
      });
      expect(mocks.remotes.createOnboarding).toHaveBeenCalledOnce();
      expect(
        jsxNodes<{ testId?: string; children?: ReactNode }>(form.view()).some(
          (node) => node.props.testId === "new-project-verification-error",
        ),
      ).toBe(false);
    });

    it("sends a runtime refusal of the probe back to the runtime step from a fresh flush", async () => {
      mocks.remotes.probeOnboarding.mockRejectedValueOnce(
        trpcFailure("PRECONDITION_FAILED", "repository_runtime_required"),
      );
      const form = mountOnboarding({
        repoUrl: COVERED_URL,
        connection: { kind: "github_app", integrationId: "int-app" },
      });
      submit(form.view());
      const notice = await vi.waitFor(() => {
        const found = jsxNodes<{
          testId?: string;
          failure?: { kind?: string };
          onConnectRuntime?: () => void;
          children?: ReactNode;
        }>(form.view()).find((node) => node.props.testId === "new-project-verification-error");
        if (!found) throw new Error("Runtime notice missing");
        return found;
      });
      expect(notice.props.failure?.kind).toBe("runtime");
      expect(mocks.remotes.createOnboarding).not.toHaveBeenCalled();
      notice.props.onConnectRuntime?.();
      await vi.waitFor(() => {
        expect(form.onConnectRuntime).toHaveBeenCalledExactlyOnceWith(7);
      });
      // Create flushed once, and leaving flushed again before moving.
      expect(form.saveDraft).toHaveBeenCalledTimes(2);
      expect(form.onBack).not.toHaveBeenCalled();
    });

    it("sends a repository saved as HTTP back to Git without verifying or creating", async () => {
      const form = mountOnboarding({
        repoUrl: "http://github.com/acme/project",
        connection: { kind: "github_app", integrationId: "int-app" },
      });
      const tree = form.view();
      expect(
        jsxNodes<ElementProps>(tree).find((node) => node.type === SettingsAttentionCallout)?.props
          .children,
      ).toBe("Go back to the Git step and enter an HTTPS repository URL.");
      expect(find(tree, (props) => props.submitTestId === "new-project-save").disabled).toBe(true);
      submit(tree);
      await Promise.resolve();
      expect(form.saveDraft).not.toHaveBeenCalled();
      expect(mocks.remotes.probeOnboarding).not.toHaveBeenCalled();
      expect(mocks.remotes.createOnboarding).not.toHaveBeenCalled();
    });

    it("stops on a refused flush without probing or creating", async () => {
      const form = mountOnboarding(
        { repoUrl: COVERED_URL, connection: { kind: "pat" }, gitToken: token },
        null,
      );
      submit(form.view());
      await vi.waitFor(() => {
        expect(form.refresh).toHaveBeenCalledOnce();
      });
      expect(mocks.remotes.probeOnboarding).not.toHaveBeenCalled();
      expect(mocks.remotes.createOnboarding).not.toHaveBeenCalled();
    });

    it.each([
      ["moves Back from the revision its flush saved", 7],
      ["sends no Back after a refused flush", null],
    ])("%s", async (_label, flushed) => {
      const form = mountOnboarding(null, flushed);
      find(form.view(), (props) => props["data-testid"] === "new-project-back-git").onClick?.();
      await vi.waitFor(() => {
        expect(form.saveDraft).toHaveBeenCalledOnce();
      });
      // The flush settles before the form decides: wait for its decision.
      await vi.waitFor(() => {
        expect(form.onBack.mock.calls.length + form.refresh.mock.calls.length).toBe(1);
      });
      if (flushed === null) {
        expect(form.onBack).not.toHaveBeenCalled();
        expect(form.refresh).toHaveBeenCalledOnce();
      } else {
        expect(form.onBack).toHaveBeenCalledExactlyOnceWith(7);
        expect(form.refresh).not.toHaveBeenCalled();
      }
    });

    it("keeps Skip→Create disabled while the capability is unresolved", () => {
      const form = mountOnboarding(null);
      mocks.surfacesQuery = { data: undefined, isPending: true, error: null };
      const tree = form.view();
      expect(find(tree, (props) => props.submitTestId === "new-project-save").disabled).toBe(true);
    });
  });

  describe("Repository & Git settings", () => {
    const owner = { accountId: "synthetic-account", projectId: "synthetic-project" };
    const project = {
      id: owner.projectId,
      accountId: owner.accountId,
      accountSlug: "synthetic",
      branchNameTemplate: null,
    };
    function remote(name: string, isDefault: boolean, repoUrl: string) {
      return {
        id: `remote-${name}`,
        name,
        repoUrl,
        gitProvider: "github" as const,
        origin: "https://github.com",
        forgeRepoId: "101",
        defaultBranch: "main",
        state: "attached" as const,
        isDefault,
        connection: mocks.project.connection,
      };
    }
    function viewOf(version: string, remotes: RemotesViewFixture["remotes"]): RemotesViewFixture {
      return {
        projectId: owner.projectId,
        slug: "synthetic-project",
        version,
        defaultRemoteId: remotes.find((row) => row.isDefault)?.id ?? null,
        remotes,
      };
    }
    function section() {
      const render = harness.mount();
      return () => render(() => ProjectRemotesSection({ project }));
    }
    /** Renders a component element found in `tree` with its own hook state. */
    function child<P extends object>(tree: ReactNode, match: (props: P) => boolean) {
      const node = jsxNodes<P & { children?: ReactNode }>(tree).find(
        (entry) => typeof entry.type === "function" && match(entry.props),
      );
      if (!node) throw new Error("Child component missing");
      return node;
    }

    beforeEach(() => {
      mocks.statefulHooks = true;
      mocks.surfaces = { remotes: true, removal: true, branchEditing: true };
    });

    it("sends nothing for a branch draft typed before the settings version moved", async () => {
      mocks.remotesView = viewOf("v1", [remote("origin", true, COVERED_URL)]);
      const view = section();
      const editorMount = harness.mount();
      const editor = () => {
        const row = child<{ editable?: boolean }>(view(), (props) => props.editable === true);
        const element = renderFunction(row);
        return editorMount(() => renderFunction(element));
      };
      const inline = () => find(editor(), (props) => props.requestSave !== undefined);
      // The draft begins under v1. Focus moving to the Save check, or out and
      // back, does not end it: only saving or discarding it does.
      inline().onDraftChange?.(true);
      mocks.remotesView = viewOf("v2", [remote("origin", true, COVERED_URL)]);
      inline().onDraftChange?.(true);
      const decide = vi.fn();
      inline().requestSave?.("develop", decide);
      expect(decide).toHaveBeenCalledExactlyOnceWith(false);
      expect(inline().error).toBe(
        "Settings changed while you were editing. Review and save again.",
      );
      expect(mocks.remotes.updateBranch).not.toHaveBeenCalled();

      // The refused draft is dropped; a new one is typed under v2 and saves against it.
      inline().onDraftChange?.(false);
      inline().onDraftChange?.(true);
      const approve = vi.fn();
      inline().requestSave?.("develop", approve);
      expect(approve).toHaveBeenCalledExactlyOnceWith(true);
      mocks.remotes.updateBranch.mockResolvedValue({ blockers: [] });
      await inline().save?.("develop");
      expect(mocks.remotes.updateBranch).toHaveBeenCalledExactlyOnceWith({
        ...owner,
        version: "v2",
        remoteId: "remote-origin",
        defaultBranch: "develop",
      });
    });

    it("sends no default switch when the served contract cannot be read, and Retry sends it", async () => {
      mocks.remotesView = viewOf("v1", [
        remote("origin", true, COVERED_URL),
        remote("api", false, "https://github.com/acme/api"),
      ]);
      const view = section();
      const rowMount = harness.mount();
      const row = () => {
        const element = child<{ remote?: { name: string }; onManage?: () => void }>(
          view(),
          (props) => props.remote?.name === "api" && props.onManage !== undefined,
        );
        return rowMount(() => renderFunction(element));
      };
      const retry = () =>
        jsxNodes<{ onRetry: () => void; children?: ReactNode }>(row()).find(
          (node) => node.type === RemoteSurfacesRetry,
        )?.props;
      expect(retry()).toBeUndefined();
      mocks.surfacesFetch.mockRejectedValueOnce(new Error("offline"));
      find(row(), (props) => props["data-testid"] === "project-remote-set-default-api").onClick?.();
      await vi.waitFor(() => {
        expect(retry()).toBeDefined();
      });
      expect(mocks.remotes.setDefault).not.toHaveBeenCalled();

      mocks.remotes.setDefault.mockResolvedValue({});
      retry()?.onRetry();
      await vi.waitFor(() => {
        expect(mocks.remotes.setDefault).toHaveBeenCalledExactlyOnceWith({
          ...owner,
          version: "v1",
          remoteId: "remote-api",
        });
      });
      expect(retry()).toBeUndefined();
    });

    describe("removal dialog", () => {
      const API_URL = "https://github.com/acme/api";
      const rows = () => [remote("origin", true, COVERED_URL), remote("api", false, API_URL)];
      /** Every removal-related read and write, in arrival order. */
      let calls: string[];
      beforeEach(() => {
        calls = [];
        mocks.remotesView = viewOf("v1", rows());
        mocks.remotesRead.mockReset();
        mocks.preflightQuery.mockReset();
        mocks.remotes.remove.mockReset();
      });
      /** Answers per call, in order; the last one repeats. */
      function answer<T>(log: string, answers: (() => Promise<T>)[]) {
        let next = 0;
        return (input?: { version?: string }) => {
          calls.push(input?.version ? `${log}:${input.version}` : log);
          const reply = answers[Math.min(next, answers.length - 1)];
          if (!reply) throw new Error(`No answer for ${log}`);
          next += 1;
          return reply();
        };
      }
      function openRemoval() {
        const view = section();
        const rowMount = harness.mount();
        const row = () => {
          const element = child<{ remote?: { name: string }; onManage?: () => void }>(
            view(),
            (props) => props.remote?.name === "api" && props.onManage !== undefined,
          );
          return rowMount(() => renderFunction(element));
        };
        const open = () => {
          find(row(), (props) => props["data-testid"] === "project-remote-remove-api").onClick?.();
        };
        open();
        const dialogMount = harness.mount();
        // Each component renders in its own mount, so the parent renders first.
        const dialog = () => {
          const element = child<{ last?: boolean }>(row(), (props) => "last" in props);
          return dialogMount(() => renderFunction(element));
        };
        const removeButton = () =>
          find(dialog(), (props) => props["data-testid"] === "project-remote-remove-submit");
        const recheck = () =>
          jsxNodes<ElementProps>(dialog()).find(
            (node) => node.props["data-testid"] === "project-remote-remove-recheck",
          )?.props;
        const cancel = () => {
          find(dialog(), (props) => props.children === "Cancel").onClick?.();
        };
        const isOpen = () =>
          child<{ open?: boolean }>(row(), (props) => "last" in props).props.open;
        return { dialog, removeButton, recheck, cancel, open, isOpen };
      }
      const clean = () => Promise.resolve({ blockers: [] as string[] });

      it.each([
        ["CONFLICT", "v2"],
        ["PRECONDITION_FAILED", "v1"],
      ])(
        "recovers a %s removal with one fresh read and at most one preflight",
        async (code, freshVersion) => {
          mocks.preflightQuery.mockImplementation(answer("preflight", [clean]));
          mocks.remotesRead.mockImplementation(
            answer("get", [() => Promise.resolve(viewOf(freshVersion, rows()))]),
          );
          mocks.remotes.remove.mockImplementation(
            answer("remove", [
              () => Promise.reject(trpcFailure(code, "Close tasks first.")),
              () => Promise.resolve({ blockers: [] }),
            ]),
          );
          const removal = openRemoval();
          await vi.waitFor(() => {
            expect(removal.removeButton().disabled).toBe(false);
          });
          submit(removal.dialog());
          await vi.waitFor(() => {
            expect(calls).toEqual([
              "preflight:v1",
              "remove:v1",
              "get",
              `preflight:${freshVersion}`,
            ]);
          });
          await vi.waitFor(() => {
            expect(removal.removeButton().disabled).toBe(false);
          });
          // The dialog reads the view itself: settlement refetches nothing more of it.
          expect(mocks.remotesInvalidate).not.toHaveBeenCalled();
          expect(mocks.libraryInvalidate).toHaveBeenCalledWith(
            { projectId: owner.projectId },
            replaceColdRead,
          );
          expect(removal.isOpen()).toBe(true);

          submit(removal.dialog());
          await vi.waitFor(() => {
            expect(removal.isOpen()).toBe(false);
          });
          expect(calls).toEqual([
            "preflight:v1",
            "remove:v1",
            "get",
            `preflight:${freshVersion}`,
            `remove:${freshVersion}`,
          ]);
        },
      );

      it("reads the remotes once after a stale preflight and never resends the old version", async () => {
        mocks.preflightQuery.mockImplementation(
          answer("preflight", [
            () => Promise.reject(trpcFailure("CONFLICT", "Settings changed.")),
            clean,
          ]),
        );
        mocks.remotesRead.mockImplementation(
          answer("get", [() => Promise.resolve(viewOf("v2", rows()))]),
        );
        mocks.remotes.remove.mockImplementation(
          answer("remove", [() => Promise.resolve({ blockers: [] })]),
        );
        const removal = openRemoval();
        await vi.waitFor(() => {
          expect(removal.removeButton().disabled).toBe(false);
        });
        expect(calls).toEqual(["preflight:v1", "get", "preflight:v2"]);
        submit(removal.dialog());
        await vi.waitFor(() => {
          expect(removal.isOpen()).toBe(false);
        });
        expect(calls).toEqual(["preflight:v1", "get", "preflight:v2", "remove:v2"]);
      });

      it("keeps Remove disabled on a failed read, and Check again recovers once per press", async () => {
        mocks.preflightQuery.mockImplementation(
          answer("preflight", [
            () => Promise.reject(trpcFailure("CONFLICT", "Settings changed.")),
            () => Promise.reject(new Error("offline")),
          ]),
        );
        mocks.remotesRead.mockImplementation(
          answer("get", [
            () => Promise.reject(new Error("offline")),
            () => Promise.resolve(viewOf("v2", rows())),
          ]),
        );
        const removal = openRemoval();
        await vi.waitFor(() => {
          expect(removal.recheck()?.disabled).toBe(false);
        });
        expect(calls).toEqual(["preflight:v1", "get"]);
        expect(removal.removeButton().disabled).toBe(true);

        removal.recheck()?.onClick?.();
        await vi.waitFor(() => {
          expect(calls).toEqual(["preflight:v1", "get", "get", "preflight:v2"]);
        });
        await vi.waitFor(() => {
          expect(removal.recheck()?.disabled).toBe(false);
        });
        // A failing preflight is not retried on its own.
        await Promise.resolve();
        expect(calls).toHaveLength(4);
        expect(removal.removeButton().disabled).toBe(true);

        removal.recheck()?.onClick?.();
        await vi.waitFor(() => {
          expect(calls).toEqual([
            "preflight:v1",
            "get",
            "get",
            "preflight:v2",
            "get",
            "preflight:v2",
          ]);
        });
        expect(mocks.remotes.remove).not.toHaveBeenCalled();
      });

      it("ignores a closed session's clean answer after reopening", async () => {
        const first = Promise.withResolvers<{ blockers: string[] }>();
        const second = Promise.withResolvers<{ blockers: string[] }>();
        mocks.preflightQuery.mockImplementation(
          answer("preflight", [() => first.promise, () => second.promise]),
        );
        const removal = openRemoval();
        void removal.dialog();
        expect(calls).toEqual(["preflight:v1"]);
        removal.cancel();
        expect(removal.isOpen()).toBe(false);
        void removal.dialog();
        removal.open();
        expect(removal.isOpen()).toBe(true);
        void removal.dialog();
        expect(calls).toEqual(["preflight:v1", "preflight:v1"]);

        first.resolve({ blockers: [] });
        await first.promise;
        await Promise.resolve();
        expect(removal.removeButton().disabled).toBe(true);
        const blocker = "Close live, queued or resumable tasks using this repository.";
        second.resolve({ blockers: [blocker] });
        await vi.waitFor(() => {
          expect(
            find(
              removal.dialog(),
              (props) => props["data-testid"] === "project-remote-remove-blockers",
            ).children,
          ).toMatchObject([{ props: { children: blocker } }]);
        });
        expect(removal.removeButton().disabled).toBe(true);
      });

      it("sends no removal once the dialog closed during its contract check", async () => {
        mocks.preflightQuery.mockImplementation(answer("preflight", [clean]));
        const removal = openRemoval();
        await vi.waitFor(() => {
          expect(removal.removeButton().disabled).toBe(false);
        });
        const surfaces = Promise.withResolvers<object>();
        mocks.surfacesFetch.mockReturnValueOnce(surfaces.promise);
        submit(removal.dialog());
        removal.cancel();
        surfaces.resolve(mocks.surfaces);
        await surfaces.promise;
        await vi.waitFor(() => {
          expect(mocks.surfacesSetData).toHaveBeenCalled();
        });
        await Promise.resolve();
        expect(mocks.remotes.remove).not.toHaveBeenCalled();
      });

      it("sends one removal for a double press", async () => {
        mocks.preflightQuery.mockImplementation(answer("preflight", [clean]));
        const sent = Promise.withResolvers<object>();
        mocks.remotes.remove.mockImplementation(answer("remove", [() => sent.promise]));
        const removal = openRemoval();
        await vi.waitFor(() => {
          expect(removal.removeButton().disabled).toBe(false);
        });
        const tree = removal.dialog();
        submit(tree);
        submit(tree);
        await vi.waitFor(() => {
          expect(mocks.remotes.remove).toHaveBeenCalledOnce();
        });
        sent.resolve({ blockers: [] });
        await vi.waitFor(() => {
          expect(removal.isOpen()).toBe(false);
        });
        expect(mocks.remotes.remove).toHaveBeenCalledOnce();
      });
    });

    it("settles a first attach after the form unmounted, with no replay", async () => {
      mocks.remotesView = viewOf("v1", []);
      coverageAnswers(new Map([[COVERED_URL, { data: READY, at: 1 }]]));
      mocks.remotes.probe.mockResolvedValue(PREVIEW);
      let release!: (value: object) => void;
      mocks.remotes.add.mockReturnValue(
        new Promise<object>((resolve) => {
          release = resolve;
        }),
      );
      const view = section();
      find(view(), (props) => props["data-testid"] === "project-remote-attach-open").onClick?.();
      const formMount = harness.mount();
      const form = () => formMount(() => renderFunction(mocks.content));
      // A first repository takes the server's name: no name field.
      expect(hasTestId(form(), "project-remote-name")).toBe(false);
      expect(hasTestId(form(), "project-remote-form")).toBe(true);
      field(form(), "project-remote-url-input").onChange(COVERED_URL);
      submit(form());
      await vi.waitFor(() => {
        expect(mocks.remotes.add).toHaveBeenCalledOnce();
      });
      expect(mocks.remotes.add).toHaveBeenCalledWith({ ...owner, version: "v1", preview: PREVIEW });
      harness.dispose();
      expect(mocks.libraryInvalidate).not.toHaveBeenCalled();
      release({ remoteId: "remote-origin" });
      await vi.waitFor(() => {
        expect(mocks.libraryInvalidate).toHaveBeenCalledExactlyOnceWith(
          {
            projectId: owner.projectId,
          },
          replaceColdRead,
        );
      });
      expect(mocks.remotes.add).toHaveBeenCalledOnce();
    });

    describe("adding a remote", () => {
      const API_URL = "https://github.com/acme/api";
      const API_PREVIEW = { ...PREVIEW, repoUrl: API_URL, forgeRepoId: "102" };
      beforeEach(() => {
        coverageAnswers(new Map([[API_URL, { data: READY, at: 1 }]]));
        mocks.remotesRead.mockReset();
      });
      /** Opens the Add subview of several remotes and fills a valid draft. */
      function openAdd() {
        mocks.remotesView = viewOf("v1", [
          remote("origin", true, COVERED_URL),
          remote("mirror", false, "https://github.com/acme/mirror"),
        ]);
        const view = section();
        // "Add remote" is the section's header action.
        const header = view() as ReactElement<{ action: ReactElement<{ onClick: () => void }> }>;
        header.props.action.props.onClick();
        const entry = mocks.subviewOpen.mock.results.at(-1)?.value as number;
        const content = mocks.content;
        const formMount = harness.mount();
        const form = () => formMount(() => renderFunction(content));
        const rename = (next: string) => {
          (
            find(form(), (props) => props["data-testid"] === "project-remote-name") as {
              onChange?: (value: string) => void;
            }
          ).onChange?.(next);
        };
        rename("api");
        field(form(), "project-remote-url-input").onChange(API_URL);
        const submitButton = () => find(form(), (props) => props.submitTestId !== undefined);
        return { view, form, rename, submitButton, entry };
      }

      it("sends no add once the last attached remote went away during the probe", async () => {
        const probe = Promise.withResolvers<object>();
        mocks.remotes.probe.mockReturnValue(probe.promise);
        const add = openAdd();
        expect(add.submitButton().disabled).toBe(false);
        submit(add.form());
        await vi.waitFor(() => {
          expect(mocks.remotes.probe).toHaveBeenCalledOnce();
        });
        mocks.remotesView = viewOf("v2", []);
        probe.resolve(API_PREVIEW);
        await vi.waitFor(() => {
          expect(hasTestId(add.form(), "project-remote-add-context")).toBe(true);
        });
        expect(mocks.remotes.add).not.toHaveBeenCalled();
        expect(add.submitButton().disabled).toBe(true);
      });

      it("sends no add from the single Edit view once its remote is detached", async () => {
        mocks.remotesView = viewOf("v1", [remote("origin", true, COVERED_URL)]);
        const view = section();
        find(view(), (props) => props["data-testid"] === "project-remote-edit").onClick?.();
        const entry = mocks.subviewOpen.mock.results.at(-1)?.value as number;
        const subviewMount = harness.mount();
        const content = mocks.content;
        const subview = () => subviewMount(() => renderFunction(content));
        const formMount = harness.mount();
        const form = () => {
          const element = child<{ mode?: string }>(subview(), (props) => props.mode === "add");
          return formMount(() => renderFunction(element));
        };
        (
          find(form(), (props) => props["data-testid"] === "project-remote-name") as {
            onChange?: (value: string) => void;
          }
        ).onChange?.("api");
        field(form(), "project-remote-url-input").onChange(API_URL);
        const probe = Promise.withResolvers<object>();
        mocks.remotes.probe.mockReturnValue(probe.promise);
        submit(form());
        await vi.waitFor(() => {
          expect(mocks.remotes.probe).toHaveBeenCalledOnce();
        });
        // Another tab removed the remote: the Edit subview closes its own entry.
        mocks.remotesView = viewOf("v2", []);
        expect(() => subview()).not.toThrow();
        expect(mocks.subviewClose).toHaveBeenCalledExactlyOnceWith(entry);
        harness.dispose();
        probe.resolve(API_PREVIEW);
        await probe.promise;
        await Promise.resolve();
        await Promise.resolve();
        expect(mocks.remotes.add).not.toHaveBeenCalled();
      });

      it("keeps an edited draft open after an unknown add, and its read is read-only", async () => {
        mocks.remotes.probe.mockResolvedValue(API_PREVIEW);
        mocks.remotes.add.mockRejectedValue(trpcFailure("INTERNAL_SERVER_ERROR", "boom"));
        const read = Promise.withResolvers<RemotesViewFixture>();
        mocks.remotesRead.mockReturnValueOnce(read.promise);
        const add = openAdd();
        submit(add.form());
        await vi.waitFor(() => {
          expect(mocks.remotesRead).toHaveBeenCalledOnce();
        });
        expect(hasTestId(add.form(), "project-remote-unconfirmed")).toBe(true);
        expect(add.submitButton().disabled).toBe(true);
        // The form reads the view itself, so settlement did not refetch it too.
        expect(mocks.remotesInvalidate).not.toHaveBeenCalled();
        add.rename("api2");
        expect(add.submitButton().disabled).toBe(true);

        read.reject(new Error("offline"));
        const retry = await vi.waitFor(() => {
          const found = jsxNodes<{ onRetry: () => void; children?: ReactNode }>(add.form()).find(
            (node) => node.type === ReconcileRetry,
          );
          if (!found) throw new Error("Retry missing");
          return found;
        });
        expect(add.submitButton().disabled).toBe(true);

        // The add landed under the name it was sent with.
        const landed = viewOf("v2", [
          remote("origin", true, COVERED_URL),
          remote("mirror", false, "https://github.com/acme/mirror"),
          { ...remote("api", false, API_URL), forgeRepoId: "102" },
        ]);
        mocks.remotesRead.mockImplementationOnce(() => {
          mocks.remotesView = landed;
          return Promise.resolve(landed);
        });
        retry.props.onRetry();
        await vi.waitFor(() => {
          expect(mocks.remotesRead).toHaveBeenCalledTimes(2);
        });
        await vi.waitFor(() => {
          expect(jsxNodes(add.form()).some((node) => node.type === ReconcileRetry)).toBe(false);
        });
        // The edited draft is not the one that was sent: the form stays open with it.
        expect(
          (
            find(add.form(), (props) => props["data-testid"] === "project-remote-name") as {
              value?: string;
            }
          ).value,
        ).toBe("api2");
        expect(mocks.subviewClose).not.toHaveBeenCalled();
        // The add landed: its repository is in the settings shown, so it cannot be added again.
        expect(add.submitButton().disabled).toBe(true);
        submit(add.form());
        await Promise.resolve();
        expect(mocks.remotes.probe).toHaveBeenCalledOnce();
        expect(mocks.remotes.add).toHaveBeenCalledOnce();
      });

      it("closes the unchanged draft once a read shows its add landed", async () => {
        mocks.remotes.probe.mockResolvedValue(API_PREVIEW);
        mocks.remotes.add.mockRejectedValue(trpcFailure("INTERNAL_SERVER_ERROR", "boom"));
        const landed = viewOf("v2", [
          remote("origin", true, COVERED_URL),
          remote("mirror", false, "https://github.com/acme/mirror"),
          { ...remote("api", false, API_URL), forgeRepoId: "102" },
        ]);
        mocks.remotesRead.mockImplementationOnce(() => {
          mocks.remotesView = landed;
          return Promise.resolve(landed);
        });
        const add = openAdd();
        submit(add.form());
        await vi.waitFor(() => {
          void add.form();
          expect(mocks.subviewClose).toHaveBeenCalledExactlyOnceWith(add.entry);
        });
        expect(mocks.remotes.add).toHaveBeenCalledOnce();
      });

      const LANDED_ROWS = () => [
        remote("origin", true, COVERED_URL),
        remote("mirror", false, "https://github.com/acme/mirror"),
        { ...remote("api", false, API_URL), forgeRepoId: "102" },
      ];
      const nameOf = (form: ReactNode) =>
        (
          find(form, (props) => props["data-testid"] === "project-remote-name") as {
            value?: string;
          }
        ).value;
      const retryOf = (form: ReactNode) =>
        jsxNodes<{ onRetry: () => void; children?: ReactNode }>(form).find(
          (node) => node.type === ReconcileRetry,
        );
      /** The remotes the settings section lists. */
      const listed = () =>
        jsxNodes<{ remote?: { name: string }; children?: ReactNode }>(section()()).flatMap(
          (node) => (node.props.remote ? [node.props.remote.name] : []),
        );
      /**
       * Opens Add and sends it; `whileOut` runs while the add is out, then its
       * reply is lost.
       */
      async function unknownAdd(whileOut: () => void) {
        mocks.remotes.probe.mockResolvedValue(API_PREVIEW);
        const sent = Promise.withResolvers<object>();
        mocks.remotes.add.mockReturnValueOnce(sent.promise);
        const add = openAdd();
        submit(add.form());
        await vi.waitFor(() => {
          expect(mocks.remotes.add).toHaveBeenCalledOnce();
        });
        whileOut();
        sent.reject(trpcFailure("INTERNAL_SERVER_ERROR", "boom"));
        return add;
      }

      it.each([
        ["after the settings refresh failed", 0],
        ["on Retry after the settings refresh and the first read failed", 1],
      ])(
        "closes the unchanged draft from the read that answers %s, and shows its settings",
        async (_, failedReads) => {
          const landed = viewOf("v2", LANDED_ROWS());
          if (failedReads > 0) mocks.remotesRead.mockRejectedValueOnce(new Error("offline"));
          mocks.remotesRead.mockResolvedValueOnce(landed);
          const add = await unknownAdd(() => {
            // The settings signal's refresh failed: the view before the add stays shown, marked stale.
            mocks.remotesInvalidated = true;
          });
          if (failedReads > 0) {
            const retry = await vi.waitFor(() => {
              const found = retryOf(add.form());
              if (!found) throw new Error("Retry missing");
              return found;
            });
            expect(add.submitButton().disabled).toBe(true);
            expect(mocks.remotesSetData).not.toHaveBeenCalled();
            expect(listed()).toEqual(["origin", "mirror"]);
            retry.props.onRetry();
          }
          await vi.waitFor(() => {
            void add.form();
            expect(mocks.subviewClose).toHaveBeenCalledExactlyOnceWith(add.entry);
          });
          // The answer is what the settings show now, no longer marked stale.
          expect(mocks.remotesSetData.mock.calls).toEqual([[owner, landed]]);
          expect(mocks.remotesInvalidated).toBe(false);
          expect(listed()).toEqual(["origin", "mirror", "api"]);
          expect(mocks.remotesRead).toHaveBeenCalledTimes(failedReads + 1);
          expect(mocks.remotes.probe).toHaveBeenCalledOnce();
          expect(mocks.remotes.add).toHaveBeenCalledOnce();
        },
      );

      it("keeps a draft open when the read shows its remote gone, over a stale view that still has it", async () => {
        // Another tab removed the added remote again.
        const removed = viewOf("v3", [
          remote("origin", true, COVERED_URL),
          remote("mirror", false, "https://github.com/acme/mirror"),
        ]);
        mocks.remotesRead.mockResolvedValueOnce(removed);
        const add = await unknownAdd(() => {
          // The view with the add was shown, then its refresh after the removal failed.
          mocks.remotesView = viewOf("v2", LANDED_ROWS());
          mocks.remotesInvalidated = true;
        });
        await vi.waitFor(() => {
          expect(mocks.remotesSetData.mock.calls).toEqual([[owner, removed]]);
        });
        await vi.waitFor(() => {
          expect(add.submitButton().disabled).toBe(false);
        });
        expect(listed()).toEqual(["origin", "mirror"]);
        expect(mocks.subviewClose).not.toHaveBeenCalled();
        expect(hasTestId(add.form(), "project-remote-unconfirmed")).toBe(true);
        expect(nameOf(add.form())).toBe("api");
        // Sending it again is checked against the settings shown and sent with their version.
        mocks.remotes.add.mockResolvedValueOnce({ remoteId: "remote-api" });
        submit(add.form());
        await vi.waitFor(() => {
          expect(mocks.remotes.add).toHaveBeenCalledTimes(2);
        });
        expect(mocks.remotes.add).toHaveBeenLastCalledWith(
          expect.objectContaining({ version: "v3", name: "api" }),
        );
      });

      it("keeps the form read-only while the settings shown cannot take the read's answer", async () => {
        const landed = viewOf("v2", LANDED_ROWS());
        mocks.remotesRead.mockResolvedValueOnce(landed).mockResolvedValueOnce(landed);
        let before: RemotesViewFixture | null = null;
        const add = await unknownAdd(() => {
          // The stale view is not observed, so a later mark on it could not be seen.
          before = mocks.remotesView;
          mocks.remotesInvalidated = true;
          mocks.remotesObserved = false;
        });
        const retry = await vi.waitFor(() => {
          const found = retryOf(add.form());
          if (!found) throw new Error("Retry missing");
          return found;
        });
        expect(mocks.remotesRead).toHaveBeenCalledOnce();
        expect(mocks.remotesSetData).not.toHaveBeenCalled();
        expect(mocks.remotesView).toBe(before);
        expect(add.submitButton().disabled).toBe(true);
        expect(mocks.subviewClose).not.toHaveBeenCalled();
        // Observed again, Retry's answer is shown and settles the draft.
        mocks.remotesObserved = true;
        retry.props.onRetry();
        await vi.waitFor(() => {
          void add.form();
          expect(mocks.subviewClose).toHaveBeenCalledExactlyOnceWith(add.entry);
        });
        expect(mocks.remotesSetData.mock.calls).toEqual([[owner, landed]]);
        expect(mocks.remotes.add).toHaveBeenCalledOnce();
      });

      it("decides from the read, not from a later view that replaces it", async () => {
        const missing = viewOf("v2", [
          remote("origin", true, COVERED_URL),
          remote("mirror", false, "https://github.com/acme/mirror"),
        ]);
        mocks.remotesRead.mockResolvedValueOnce(missing);
        const add = await unknownAdd(() => undefined);
        await vi.waitFor(() => {
          expect(mocks.remotesSetData.mock.calls).toEqual([[owner, missing]]);
        });
        await vi.waitFor(() => {
          expect(add.submitButton().disabled).toBe(false);
        });
        // A later signal shows a remote of that name and repository: the read
        // that settles the add did not see it, so the form stays.
        mocks.remotesView = viewOf("v3", LANDED_ROWS());
        expect(listed()).toEqual(["origin", "mirror", "api"]);
        void add.form();
        await Promise.resolve();
        expect(mocks.subviewClose).not.toHaveBeenCalled();
        // The repository is in the settings shown, so it cannot be added again.
        expect(add.submitButton().disabled).toBe(true);
        submit(add.form());
        await Promise.resolve();
        expect(mocks.remotes.probe).toHaveBeenCalledOnce();
        expect(mocks.remotes.add).toHaveBeenCalledOnce();
      });

      it("refreshes the remotes when Back leaves an unknown add while the other reads settle", async () => {
        mocks.remotes.probe.mockResolvedValue(API_PREVIEW);
        mocks.remotes.add.mockRejectedValue(trpcFailure("INTERNAL_SERVER_ERROR", "boom"));
        const library = Promise.withResolvers<undefined>();
        mocks.libraryInvalidate.mockReturnValueOnce(library.promise);
        const add = openAdd();
        submit(add.form());
        await vi.waitFor(() => {
          expect(mocks.libraryInvalidate).toHaveBeenCalledOnce();
        });
        // The open form claimed the remotes read, so settlement left it out.
        expect(mocks.remotesInvalidate).not.toHaveBeenCalled();
        harness.dispose();
        library.resolve(undefined);
        await vi.waitFor(() => {
          expect(mocks.remotesInvalidate).toHaveBeenCalledExactlyOnceWith(owner, replaceColdRead);
        });
        expect(mocks.remotesRead).not.toHaveBeenCalled();
        expect(mocks.subviewClose).not.toHaveBeenCalled();
        expect(mocks.remotes.add).toHaveBeenCalledOnce();
      });

      it.each([
        ["answered", 0],
        ["still out", 1],
        ["cancelled and replaced while out", 2],
      ])(
        "publishes no delayed read over a newer view another read %s, and keeps the draft",
        async (_, observerReads) => {
          mocks.remotes.probe.mockResolvedValue(API_PREVIEW);
          mocks.remotes.add.mockRejectedValue(trpcFailure("INTERNAL_SERVER_ERROR", "boom"));
          const withAdd = viewOf("v2", [
            remote("origin", true, COVERED_URL),
            remote("mirror", false, "https://github.com/acme/mirror"),
            { ...remote("api", false, API_URL), forgeRepoId: "102" },
          ]);
          // Another tab removed the added remote again.
          const removed = viewOf("v3", [
            remote("origin", true, COVERED_URL),
            remote("mirror", false, "https://github.com/acme/mirror"),
          ]);
          const held = Promise.withResolvers<RemotesViewFixture>();
          mocks.remotesRead.mockReturnValueOnce(held.promise).mockResolvedValueOnce(removed);
          // Each observer read but the last is cancelled by the one replacing it.
          const observers = Array.from({ length: observerReads }, () =>
            Promise.withResolvers<undefined>(),
          );
          for (const observer of observers)
            mocks.remotesFetch.mockImplementationOnce(() =>
              observer.promise.then(() => {
                mocks.remotesView = removed;
                mocks.remotesFetching = false;
              }),
            );
          const add = openAdd();
          submit(add.form());
          await vi.waitFor(() => {
            expect(mocks.remotesRead).toHaveBeenCalledOnce();
          });
          // The settings signal refetched this tab's view while the read was out.
          if (observerReads > 0) mocks.remotesFetching = true;
          else mocks.remotesView = removed;
          held.resolve(withAdd);
          for (const [index, observer] of observers.entries()) {
            await vi.waitFor(() => {
              expect(mocks.remotesFetch).toHaveBeenCalledTimes(index + 1);
            });
            // The delayed read waits for the observer's answer and publishes nothing.
            expect(mocks.remotesRead).toHaveBeenCalledOnce();
            expect(mocks.remotesSetData).not.toHaveBeenCalled();
            if (index < observers.length - 1) observer.reject(new CancelledError());
            else observer.resolve(undefined);
          }
          // It disagrees with what was observed: one read sent after it decides.
          await vi.waitFor(() => {
            expect(mocks.remotesRead).toHaveBeenCalledTimes(2);
          });
          await vi.waitFor(() => {
            expect(mocks.remotesSetData.mock.calls).toEqual([[owner, removed]]);
          });
          await vi.waitFor(() => {
            expect(add.submitButton().disabled).toBe(false);
          });
          expect(mocks.remotesSetData).not.toHaveBeenCalledWith(owner, withAdd);
          // The add is not in the settings: the draft stays open with its notice.
          expect(hasTestId(add.form(), "project-remote-unconfirmed")).toBe(true);
          expect(
            (
              find(add.form(), (props) => props["data-testid"] === "project-remote-name") as {
                value?: string;
              }
            ).value,
          ).toBe("api");
          expect(mocks.subviewClose).not.toHaveBeenCalled();
          expect(mocks.remotes.probe).toHaveBeenCalledOnce();
          expect(mocks.remotes.add).toHaveBeenCalledOnce();
          expect(mocks.remotesFetch).toHaveBeenCalledTimes(observerReads);
        },
      );

      it("closes only its own entry when the add lands after the form unmounted", async () => {
        mocks.remotes.probe.mockResolvedValue(API_PREVIEW);
        const sent = Promise.withResolvers<object>();
        mocks.remotes.add.mockReturnValue(sent.promise);
        const add = openAdd();
        submit(add.form());
        await vi.waitFor(() => {
          expect(mocks.remotes.add).toHaveBeenCalledOnce();
        });
        harness.dispose();
        sent.resolve({ remoteId: "remote-api" });
        await sent.promise;
        await vi.waitFor(() => {
          expect(mocks.libraryInvalidate).toHaveBeenCalled();
        });
        await Promise.resolve();
        // The form is gone: its late result closes nothing, least of all another entry.
        expect(mocks.subviewClose).not.toHaveBeenCalled();
      });
    });

    it("closes a subview by the entry it opened", () => {
      const close = vi.fn();
      const open = vi.fn(() => 7);
      let dismiss!: () => void;
      const id = openOwnSubview({ open, close }, (own) => {
        dismiss = own;
        return { title: "Edit", content: null };
      });
      expect(id).toBe(7);
      expect(close).not.toHaveBeenCalled();
      dismiss();
      expect(close).toHaveBeenCalledExactlyOnceWith(7);
    });

    it.each([
      [
        "a refusal",
        trpcFailure("CONFLICT", "Repository setup changed. Reload and verify again."),
        "refused",
      ],
      ["an uncertain outcome", trpcFailure("INTERNAL_SERVER_ERROR", "boom"), "uncertain"],
    ])(
      "invalidates the library on %s of add and remove without replaying",
      async (_label, error, expected) => {
        const fake = {
          client: {
            projectRemotes: {
              add: { mutate: vi.fn(() => Promise.reject(error)) },
              remove: { mutate: vi.fn(() => Promise.reject(error)) },
            },
          },
          projectRemotes: {
            coverage: { invalidate: vi.fn() },
            get: { invalidate: vi.fn(() => Promise.resolve()) },
            list: { invalidate: vi.fn(() => Promise.resolve()) },
          },
          workflow: { childConfigs: { invalidate: vi.fn() } },
          project: {
            checkBranchExists: { cancel: vi.fn(), invalidate: vi.fn() },
            list: { invalidate: vi.fn() },
            listForAccount: { invalidate: vi.fn() },
            get: { invalidate: vi.fn(() => Promise.resolve()), cancel: vi.fn() },
          },
          playbook: { listForProject: { invalidate: vi.fn(() => Promise.resolve()) } },
          remoteCutover: { surfaces: { invalidate: vi.fn(() => Promise.resolve()) } },
        };
        const target = { ...owner, version: "v1", remoteId: "remote-origin" };
        const added = await addRemote(fake as never, {
          ...owner,
          version: "v1",
          preview: PREVIEW as never,
        });
        const removed = await removeRemote(fake as never, target);
        expect(added.kind).toBe(expected);
        expect(removed.kind).toBe(expected);
        expect(fake.client.projectRemotes.add.mutate).toHaveBeenCalledOnce();
        expect(fake.client.projectRemotes.remove.mutate).toHaveBeenCalledOnce();
        expect(fake.playbook.listForProject.invalidate.mock.calls).toEqual([
          [{ projectId: owner.projectId }, replaceColdRead],
          [{ projectId: owner.projectId }, replaceColdRead],
        ]);
        expect(fake.projectRemotes.get.invalidate).toHaveBeenCalledWith(owner, replaceColdRead);
        expect(fake.project.get.cancel).toHaveBeenCalledWith({ id: owner.projectId });
        expect(fake.project.get.invalidate).toHaveBeenCalledWith(
          { id: owner.projectId },
          { predicate: expect.any(Function) as typeof replaceColdRead.predicate },
        );
      },
    );
  });
});

describe("actions bound to the form that started them", () => {
  const uncertain = () => trpcFailure("INTERNAL_SERVER_ERROR", "boom");
  const saveButton = (tree: ReactNode) =>
    find(tree, (props) => props.submitTestId === "new-project-save");
  afterEach(() => {
    harness.dispose();
    mocks.statefulHooks = false;
  });

  it("never sends a URL debounced on the legacy contract to the scoped lookup", () => {
    const secret = "https://user:synthetic-secret@github.com/acme/project";
    function Lookup({ repoUrl }: { repoUrl: string }) {
      return useRepositoryCoverage({ accountId: "synthetic-account", repoUrl, path: "remotes" });
    }
    const lookup = (debounced: string, repoUrl: string) => {
      mocks.debounced = debounced;
      return Lookup({ repoUrl });
    };
    // Typed and settled on the scalar contract, then the form moved to remotes.
    expect(lookup(`legacy\n${secret}`, secret).pending).toBe(true);
    // Settled on remotes, the credential URL still keys nothing.
    lookup(`remotes\n${secret}`, secret);
    expect(JSON.stringify(mocks.remotesCoverage.mock.calls)).not.toContain("synthetic-secret");
    expect(
      mocks.remotesCoverage.mock.calls.map(([input]) => (input as { repoUrl: string }).repoUrl),
    ).toEqual(["", ""]);
    lookup(`remotes\n${COVERED_URL}`, COVERED_URL);
    expect(mocks.remotesCoverage).toHaveBeenLastCalledWith(
      { accountId: "synthetic-account", repoUrl: COVERED_URL },
      expect.objectContaining({ enabled: true }),
    );
  });

  describe("New project on the remotes contract", () => {
    function mountNewProject() {
      mocks.statefulHooks = true;
      mocks.surfaces = { remotes: true, removal: true, branchEditing: false };
      coverageAnswers(new Map([[COVERED_URL, { data: READY, at: 1 }]]));
      const render = harness.mount();
      const onCancel = vi.fn();
      const view = () =>
        render(() => ProjectCreateForm({ accountId: "synthetic-account", onCancel }));
      view();
      field(view(), "new-project-slug").onChange("synthetic-project");
      field(view(), "new-project-repo").onChange(COVERED_URL);
      return { view, onCancel };
    }
    const gitSwitch = (tree: ReactNode) =>
      find(tree, (props) => props["data-testid"] === "new-project-connect-repository");

    it.each([
      ["answered", false],
      ["queued behind it", true],
    ])(
      "sends no remotes create when a newer capability read %s shows the rollback",
      async (_label, queued) => {
        const remotes = { remotes: true, removal: true, branchEditing: false };
        const rollback = { remotes: false, removal: false, branchEditing: false };
        mocks.remotes.probe.mockResolvedValue(PREVIEW);
        const held = Promise.withResolvers<object>();
        // The check before the probe answers; the final one before the create is held.
        mocks.surfacesFetch
          .mockImplementationOnce(() => Promise.resolve(mocks.surfaces))
          .mockReturnValueOnce(held.promise);
        const focus = Promise.withResolvers<undefined>();
        if (queued)
          mocks.surfacesJoin.mockImplementationOnce(() =>
            focus.promise.then(() => {
              mocks.surfacesCached = rollback;
              mocks.surfacesFetching = false;
            }),
          );
        const form = mountNewProject();
        submit(form.view());
        await vi.waitFor(() => {
          expect(mocks.surfacesFetch).toHaveBeenCalledTimes(2);
        });
        expect(mocks.remotes.probe).toHaveBeenCalledOnce();
        mocks.surfacesSetData.mockClear();
        // The server rolled back while the final check was out; this tab read it again.
        mocks.surfaces = rollback;
        if (queued) mocks.surfacesFetching = true;
        else mocks.surfacesCached = rollback;
        held.resolve(remotes);
        if (queued) {
          await vi.waitFor(() => {
            expect(mocks.surfacesJoin).toHaveBeenCalledOnce();
          });
          expect(mocks.surfacesSetData).not.toHaveBeenCalled();
          expect(mocks.surfacesFetch).toHaveBeenCalledTimes(2);
          focus.resolve(undefined);
        }
        await vi.waitFor(() => {
          expect(mocks.surfacesSetData.mock.calls).toEqual([[undefined, rollback]]);
        });
        expect(mocks.surfacesFetch).toHaveBeenCalledTimes(3);
        expect(mocks.surfacesCancel).not.toHaveBeenCalled();
        expect(mocks.remotes.createForAccount).not.toHaveBeenCalled();
        expect(mocks.remotes.probe).toHaveBeenCalledOnce();
      },
    );

    it.each([
      [
        "Cancel",
        (form: ReturnType<typeof mountNewProject>) => saveButton(form.view()).onCancel?.(),
      ],
      [
        "unmount",
        () => {
          harness.dispose();
        },
      ],
    ])("sends no create after %s during a held probe", async (_label, leave) => {
      const probe = Promise.withResolvers<object>();
      mocks.remotes.probe.mockReturnValue(probe.promise);
      const form = mountNewProject();
      submit(form.view());
      await vi.waitFor(() => {
        expect(mocks.remotes.probe).toHaveBeenCalledOnce();
      });
      leave(form);
      probe.resolve(PREVIEW);
      await probe.promise;
      await vi.waitFor(() => {
        expect(saveButton(form.view()).pending).toBe(false);
      });
      // The action ended before its second check, so nothing more was read or sent.
      expect(mocks.surfacesFetch).toHaveBeenCalledOnce();
      expect(mocks.remotes.createForAccount).not.toHaveBeenCalled();
    });

    it("reads the project list after an unknown create and never sends it again", async () => {
      mocks.remotes.probe.mockResolvedValue(PREVIEW);
      mocks.remotes.createForAccount.mockRejectedValue(uncertain());
      const read = Promise.withResolvers<object[]>();
      mocks.accountProjects.mockReturnValueOnce(read.promise);
      const form = mountNewProject();
      submit(form.view());
      await vi.waitFor(() => {
        expect(mocks.accountProjects).toHaveBeenCalledOnce();
      });
      expect(hasTestId(form.view(), "new-project-unconfirmed")).toBe(true);
      expect(saveButton(form.view()).disabled).toBe(true);
      submit(form.view());
      read.reject(new Error("offline"));
      const retry = await vi.waitFor(() => {
        const found = jsxNodes<{ onRetry: () => void; children?: ReactNode }>(form.view()).find(
          (node) => node.type === ReconcileRetry,
        );
        if (!found) throw new Error("Retry missing");
        return found;
      });
      expect(saveButton(form.view()).disabled).toBe(true);
      submit(form.view());
      mocks.accountProjects.mockResolvedValueOnce([{ id: "created", slug: "synthetic-project" }]);
      retry.props.onRetry();
      await vi.waitFor(() => {
        expect(jsxNodes(form.view()).some((node) => node.type === ReconcileRetry)).toBe(false);
      });
      // The read decides nothing on its own: the notice and the draft stay.
      expect(hasTestId(form.view(), "new-project-unconfirmed")).toBe(true);
      expect(field(form.view(), "new-project-slug").value).toBe("synthetic-project");
      expect(mocks.accountProjects).toHaveBeenCalledTimes(2);
      expect(mocks.remotes.probe).toHaveBeenCalledOnce();
      expect(mocks.remotes.createForAccount).toHaveBeenCalledOnce();
    });

    it("clears and hides a repository failure when Git is turned off, keeping the unconfirmed notice", async () => {
      mocks.remotes.probe.mockRejectedValueOnce(
        trpcFailure("BAD_REQUEST", "The integration cannot read it."),
      );
      const form = mountNewProject();
      submit(form.view());
      await vi.waitFor(() => {
        expect(
          jsxNodes<{ testId?: string; children?: ReactNode }>(form.view()).some(
            (node) => node.props.testId === "new-project-verification-error",
          ),
        ).toBe(true);
      });
      gitSwitch(form.view()).onCheckedChange?.(false);
      const failureShown = () =>
        jsxNodes<{ testId?: string; children?: ReactNode }>(form.view()).some(
          (node) => node.props.testId === "new-project-verification-error",
        );
      expect(failureShown()).toBe(false);
      gitSwitch(form.view()).onCheckedChange?.(true);
      expect(failureShown()).toBe(false);

      gitSwitch(form.view()).onCheckedChange?.(false);
      mocks.remotes.createForAccount.mockRejectedValue(uncertain());
      submit(form.view());
      await vi.waitFor(() => {
        expect(mocks.accountProjects).toHaveBeenCalledOnce();
      });
      await vi.waitFor(() => {
        expect(saveButton(form.view()).disabled).toBe(false);
      });
      expect(mocks.remotes.createForAccount).toHaveBeenCalledOnce();
      expect(mocks.remotes.createForAccount.mock.lastCall?.[0]).not.toHaveProperty("preview");
      gitSwitch(form.view()).onCheckedChange?.(true);
      gitSwitch(form.view()).onCheckedChange?.(false);
      expect(hasTestId(form.view(), "new-project-unconfirmed")).toBe(true);
      expect(failureShown()).toBe(false);
    });
  });

  describe("New project on the scalar contract", () => {
    function mountScalar(connect: boolean, token = "") {
      mocks.statefulHooks = true;
      mocks.coverage = { kind: "github_app", label: "GitHub App", integrationId: "int-app" };
      const render = harness.mount();
      const view = () => render(() => ProjectCreateForm({ accountId: "synthetic-account" }));
      view();
      field(view(), "new-project-slug").onChange("synthetic-project");
      if (connect) {
        field(view(), "new-project-repo").onChange(COVERED_URL);
        if (token) field(view(), "new-project-token").onChange(token);
      } else
        find(
          view(),
          (props) => props["data-testid"] === "new-project-connect-repository",
        ).onCheckedChange?.(false);
      return view;
    }
    const creates = () =>
      mocks.probe.mock.calls.filter(([input]) => "slug" in (input as object)).length;

    it.each([
      ["with Git", true],
      ["without Git", false],
    ])("reads the project list after an unknown create %s, read-only", async (_label, connect) => {
      mocks.scalarReply = (input) =>
        "slug" in input
          ? Promise.reject(uncertain())
          : Promise.resolve({ defaultBranch: "main", gitProvider: "github" });
      mocks.accountProjects
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce([{ id: "created", slug: "synthetic-project" }]);
      const view = mountScalar(connect);
      submit(view());
      const retry = await vi.waitFor(() => {
        const found = jsxNodes<{ onRetry: () => void; children?: ReactNode }>(view()).find(
          (node) => node.type === ReconcileRetry,
        );
        if (!found) throw new Error("Retry missing");
        return found;
      });
      expect(saveButton(view()).disabled).toBe(true);
      expect(mocks.error).not.toHaveBeenCalled();
      retry.props.onRetry();
      await vi.waitFor(() => {
        expect(saveButton(view()).disabled).toBe(false);
      });
      expect(hasTestId(view(), "new-project-unconfirmed")).toBe(true);
      expect(mocks.accountProjects).toHaveBeenCalledTimes(2);
      expect(creates()).toBe(1);
    });

    it.each([
      ["answered", false],
      ["still out", true],
    ])(
      "keeps a newer project list another read %s over the delayed read after an unknown create",
      async (_label, inFlight) => {
        mocks.scalarReply = (input) =>
          "slug" in input
            ? Promise.reject(uncertain())
            : Promise.resolve({ defaultBranch: "main", gitProvider: "github" });
        const shown = [{ id: "other", slug: "old-name" }];
        // Another tab renamed a project; the Projects table read it again.
        const renamed = [{ id: "other", slug: "new-name" }];
        mocks.projectsCached = shown;
        const held = Promise.withResolvers<object[]>();
        mocks.accountProjects.mockReturnValueOnce(held.promise).mockResolvedValueOnce(renamed);
        const table = Promise.withResolvers<undefined>();
        if (inFlight)
          mocks.projectsFetch.mockImplementationOnce(() =>
            table.promise.then(() => {
              mocks.projectsCached = renamed;
              mocks.projectsFetching = false;
            }),
          );
        const view = mountScalar(false);
        submit(view());
        await vi.waitFor(() => {
          expect(mocks.accountProjects).toHaveBeenCalledOnce();
        });
        if (inFlight) mocks.projectsFetching = true;
        else mocks.projectsCached = renamed;
        held.resolve(shown);
        if (inFlight) {
          // The table's read queued behind this one: it is waited for, not cancelled.
          await vi.waitFor(() => {
            expect(mocks.projectsFetch).toHaveBeenCalledOnce();
          });
          expect(mocks.accountProjects).toHaveBeenCalledOnce();
          expect(mocks.projectsSetData).not.toHaveBeenCalled();
          table.resolve(undefined);
        }
        await vi.waitFor(() => {
          expect(saveButton(view()).disabled).toBe(false);
        });
        // The lists disagree, so one read sent after both decides.
        expect(mocks.accountProjects).toHaveBeenCalledTimes(2);
        expect(mocks.projectsSetData.mock.calls).toEqual([
          [{ accountId: "synthetic-account" }, renamed],
        ]);
        expect(hasTestId(view(), "new-project-unconfirmed")).toBe(true);
        expect(field(view(), "new-project-slug").value).toBe("synthetic-project");
        expect(mocks.projectsFetch).toHaveBeenCalledTimes(inFlight ? 1 : 0);
        expect(creates()).toBe(1);
      },
    );

    it.each([
      ["marked stale while the read was out", false],
      ["already stale when the read went out", true],
    ])(
      "never publishes over a closed Projects list %s, so a later mark stands",
      async (_label, alreadyStale) => {
        mocks.scalarReply = (input) =>
          "slug" in input
            ? Promise.reject(uncertain())
            : Promise.resolve({ defaultBranch: "main", gitProvider: "github" });
        const shown = [{ id: "other", slug: "old-name" }];
        mocks.projectsCached = shown;
        // Projects is closed: the create's own signal only marks the list stale.
        mocks.projectsInvalidated = alreadyStale;
        const held = Promise.withResolvers<object[]>();
        mocks.accountProjects
          .mockReturnValueOnce(held.promise)
          .mockResolvedValueOnce([{ id: "other", slug: "new-name" }]);
        const view = mountScalar(false);
        submit(view());
        await vi.waitFor(() => {
          expect(mocks.accountProjects).toHaveBeenCalledOnce();
        });
        // A rename in another tab marks it again; a second mark changes nothing cached.
        mocks.projectsInvalidated = true;
        held.resolve(shown);
        await vi.waitFor(() => {
          expect(saveButton(view()).disabled).toBe(false);
        });
        // A mark seen while the read was out is checked with one read sent after it.
        expect(mocks.accountProjects).toHaveBeenCalledTimes(alreadyStale ? 1 : 2);
        // Publishing would clear the mark: reopening Projects reads the list itself.
        expect(mocks.projectsSetData).not.toHaveBeenCalled();
        expect(mocks.projectsFetch).not.toHaveBeenCalled();
        expect(hasTestId(view(), "new-project-unconfirmed")).toBe(true);
        expect(field(view(), "new-project-slug").value).toBe("synthetic-project");
        expect(creates()).toBe(1);
      },
    );

    it("stops a token create when the contract moves while the token is sealed", async () => {
      const key = Promise.withResolvers<{ kid: string; publicKey: string }>();
      mocks.publicKey.mockReturnValueOnce(key.promise);
      const view = mountScalar(true, "synthetic-token");
      submit(view());
      await vi.waitFor(() => {
        expect(mocks.publicKey).toHaveBeenCalledOnce();
      });
      mocks.surfaces = { remotes: true, removal: true, branchEditing: false };
      key.resolve({ kid: "synthetic-kid", publicKey: "synthetic-key" });
      await vi.waitFor(() => {
        expect(mocks.surfacesFetch).toHaveBeenCalledOnce();
      });
      await Promise.resolve();
      expect(mocks.probe).not.toHaveBeenCalled();
    });

    it.each([
      ["answered", false],
      ["queued behind it", true],
    ])(
      "sends no legacy create when a newer capability read %s shows the cutover",
      async (_label, queued) => {
        const legacy = { remotes: false, removal: false, branchEditing: false };
        const cutover = { remotes: true, removal: true, branchEditing: false };
        const held = Promise.withResolvers<object>();
        mocks.surfacesFetch.mockReturnValueOnce(held.promise);
        const focus = Promise.withResolvers<undefined>();
        if (queued)
          mocks.surfacesJoin.mockImplementationOnce(() =>
            focus.promise.then(() => {
              mocks.surfacesCached = cutover;
              mocks.surfacesFetching = false;
            }),
          );
        const view = mountScalar(false);
        submit(view());
        await vi.waitFor(() => {
          expect(mocks.surfacesFetch).toHaveBeenCalledOnce();
        });
        // The server cut over while the final check was out; this tab read it again.
        mocks.surfaces = cutover;
        if (queued) mocks.surfacesFetching = true;
        else mocks.surfacesCached = cutover;
        held.resolve(legacy);
        if (queued) {
          // The focus read was sent after the check: it is waited for, not cancelled.
          await vi.waitFor(() => {
            expect(mocks.surfacesJoin).toHaveBeenCalledOnce();
          });
          expect(mocks.surfacesSetData).not.toHaveBeenCalled();
          expect(mocks.surfacesFetch).toHaveBeenCalledOnce();
          focus.resolve(undefined);
        }
        // The reads disagreed, so one sent after both decided: the path moved.
        await vi.waitFor(() => {
          expect(mocks.surfacesSetData.mock.calls).toEqual([[undefined, cutover]]);
        });
        expect(mocks.surfacesFetch).toHaveBeenCalledTimes(2);
        expect(jsxNodes(view()).some((node) => node.type === StaleRepositoryForm)).toBe(true);
        expect(mocks.surfacesCancel).not.toHaveBeenCalled();
        expect(mocks.probe).not.toHaveBeenCalled();
      },
    );
  });

  describe("onboarding Project step", () => {
    const draft: OnboardingDraft = {
      ...EMPTY_ONBOARDING_DRAFT,
      repoUrl: COVERED_URL,
      slug: "synthetic-project",
      playbookIds: [],
    };
    const native: OnboardingProjectRepository = {
      repoUrl: COVERED_URL,
      connection: { kind: "github_app", integrationId: "int-app" },
    };
    function mountOnboarding(
      remotes: boolean,
      repository: OnboardingProjectRepository | null,
      flushed = 7,
    ) {
      mocks.statefulHooks = true;
      mocks.surfaces = { remotes, removal: remotes, branchEditing: false };
      const render = harness.mount();
      const saveDraft = vi
        .fn<(patch: OnboardingDraftPatch, composedRevision: number) => Promise<number | null>>()
        .mockResolvedValue(flushed);
      const refresh = vi.fn(() => Promise.resolve());
      const reconcile = vi.fn<() => Promise<"completed" | "unfinished" | "superseded">>();
      const onCancel = vi.fn();
      const revision = vi.fn(() => 9);
      const view = () =>
        render(() =>
          ProjectCreateForm({
            accountId: "synthetic-account",
            repository,
            onboarding: {
              initialDraft: draft,
              saveDraft,
              revision,
              refresh,
              reconcile,
              onBack: vi.fn(),
              onConnectRuntime: vi.fn(),
            },
            cancelLabel: "Skip",
            onCancel,
          }),
        );
      return { view, saveDraft, refresh, reconcile, onCancel, revision };
    }

    it("binds Skip to the revision shown on mount despite a newer live revision", () => {
      const form = mountOnboarding(false, native);
      form.view();
      form.revision.mockReturnValue(10);
      saveButton(form.view()).onCancel?.();
      expect(form.onCancel).toHaveBeenCalledExactlyOnceWith(9);
    });

    it.each(["probeRepository", "createForAccount"])(
      "refreshes progress and capability on retired legacy %s",
      async (procedure) => {
        const call =
          procedure === "probeRepository" ? mocks.onboardingProbe : mocks.onboardingCreate;
        call.mockRejectedValueOnce(trpcFailure("NOT_FOUND", "Procedure missing"));
        const form = mountOnboarding(false, native);
        submit(form.view());
        await vi.waitFor(() => {
          expect(call).toHaveBeenCalledOnce();
          expect(mocks.surfacesInvalidate).toHaveBeenCalledOnce();
          expect(form.refresh).toHaveBeenCalledOnce();
        });
        expect(form.reconcile).not.toHaveBeenCalled();
      },
    );

    it("binds a scalar create to its flushed revision, not the live one", async () => {
      const form = mountOnboarding(false, null, 3);
      submit(form.view());
      await vi.waitFor(() => {
        expect(mocks.onboardingCreate).toHaveBeenCalledOnce();
      });
      expect(mocks.onboardingCreate).toHaveBeenCalledWith(
        expect.objectContaining({ onboarding: { revision: 3 } }),
      );
    });

    it.each([
      ["probeOnboarding", native],
      ["createOnboarding", null],
    ])("re-reads the served contract when %s is missing", async (procedure, repository) => {
      const missing = trpcFailure("NOT_FOUND", `No procedure ${procedure}`);
      if (procedure === "probeOnboarding") mocks.remotes.probeOnboarding.mockRejectedValue(missing);
      else mocks.remotes.createOnboarding.mockRejectedValue(missing);
      const form = mountOnboarding(true, repository);
      submit(form.view());
      await vi.waitFor(() => {
        expect(mocks.surfacesInvalidate).toHaveBeenCalledOnce();
      });
      expect(form.reconcile).not.toHaveBeenCalled();
    });

    const sends = {
      remotes: () => mocks.remotes.createOnboarding,
      scalar: () => mocks.onboardingCreate,
    };
    it.each([
      ["remotes", "with Git", native],
      ["remotes", "without Git", null],
      ["scalar", "with Git", native],
      ["scalar", "without Git", null],
    ] as const)(
      "settles an unknown %s create %s from setup status alone",
      async (path, _label, repository) => {
        mocks.remotes.probeOnboarding.mockResolvedValue(PREVIEW);
        sends[path]().mockRejectedValue(uncertain());
        const form = mountOnboarding(path === "remotes", repository);
        // A failed status read, then unfinished, then completed.
        form.reconcile
          .mockRejectedValueOnce(new Error("offline"))
          .mockResolvedValueOnce("unfinished");
        submit(form.view());
        const retry = await vi.waitFor(() => {
          const found = jsxNodes<{ onRetry: () => void; children?: ReactNode }>(form.view()).find(
            (node) => node.type === ReconcileRetry,
          );
          if (!found) throw new Error("Retry missing");
          return found;
        });
        expect(saveButton(form.view()).disabled).toBe(true);
        submit(form.view());
        retry.props.onRetry();
        await vi.waitFor(() => {
          expect(hasTestId(form.view(), "new-project-unconfirmed")).toBe(true);
        });
        expect(form.reconcile).toHaveBeenCalledTimes(2);
        expect(sends[path]()).toHaveBeenCalledOnce();
        // Unfinished: Create is offered again, and only the user sends it.
        expect(saveButton(form.view()).disabled).toBe(false);

        form.reconcile.mockResolvedValueOnce("completed");
        submit(form.view());
        await vi.waitFor(() => {
          expect(form.reconcile).toHaveBeenCalledTimes(3);
        });
        expect(sends[path]()).toHaveBeenCalledTimes(2);
        expect(form.refresh).not.toHaveBeenCalled();
      },
    );
  });

  describe("legacy repository settings", () => {
    function mountRows() {
      mocks.statefulHooks = true;
      const render = harness.mount();
      return () =>
        render(() => {
          const root = ProjectSettingsRepository({ projectId: mocks.project.id });
          if (!isValidElement<ElementProps>(root)) throw new Error("Settings missing");
          return renderFunction(root.props.children);
        });
    }
    const updates = () =>
      mocks.probe.mock.calls.filter(
        ([input]) => "id" in (input as object) && !("accountId" in (input as object)),
      );

    it.each([
      ["repository URL", "project-repo-url", "https://git.example.test/o/new"],
      ["default branch", "project-default-branch", "release"],
    ])("sends no %s save once the rows unmounted during the check", async (_label, id, value) => {
      const rows = mountRows();
      const inline = find(rows(), (props) => props.id === id);
      const held = Promise.withResolvers<object>();
      mocks.surfacesFetch.mockReturnValueOnce(held.promise);
      const saved = inline.save?.(value);
      harness.dispose();
      held.resolve(mocks.surfaces);
      await expect(saved).rejects.toBeInstanceOf(SupersededActionError);
      expect(mocks.probe).not.toHaveBeenCalled();
    });

    function openAttach() {
      mocks.coverage = null;
      const rows = mountRows();
      find(rows(), (props) => props.id === "project-repo-url").requestSave?.(
        "https://another.example.test/o/r",
        vi.fn(),
      );
      const entry = mocks.subviewOpen.mock.results.at(-1)?.value as number;
      const content = mocks.content;
      const formMount = harness.mount();
      const form = () => formMount(() => renderFunction(content));
      field(form(), "project-repo-attach-token").onChange("synthetic-token");
      const confirm = () => {
        const dialog = jsxNodes<{
          onConfirm?: () => void;
          onClose?: () => void;
          open?: boolean;
          pending?: boolean;
          children?: ReactNode;
        }>(form()).find((node) => node.props.onConfirm !== undefined);
        if (!dialog) throw new Error("Confirmation missing");
        return dialog.props;
      };
      return { form, confirm, entry };
    }

    it("stops a probe when the contract moves while the token is sealed", async () => {
      const attach = openAttach();
      const key = Promise.withResolvers<{ kid: string; publicKey: string }>();
      mocks.publicKey.mockReturnValueOnce(key.promise);
      submit(attach.form());
      await vi.waitFor(() => {
        expect(mocks.publicKey).toHaveBeenCalledOnce();
      });
      mocks.surfaces = { remotes: true, removal: true, branchEditing: false };
      key.resolve({ kid: "synthetic-kid", publicKey: "synthetic-key" });
      await vi.waitFor(() => {
        expect(mocks.surfacesFetch).toHaveBeenCalledOnce();
      });
      await Promise.resolve();
      expect(mocks.probe).not.toHaveBeenCalled();
    });

    async function toConfirmation() {
      mocks.scalarReply = (input) =>
        "accountId" in input
          ? Promise.resolve({ defaultBranch: "main", gitProvider: "github" })
          : Promise.resolve({});
      const attach = openAttach();
      submit(attach.form());
      await vi.waitFor(() => {
        expect(
          find(attach.form(), (props) => props.submitTestId === "project-repo-attach-submit"),
        ).toBeDefined();
      });
      submit(attach.form());
      expect(attach.confirm().open).toBe(true);
      return attach;
    }

    it.each([
      ["sealing", "publicKey"],
      ["the contract check", "surfaces"],
    ])("sends nothing once the confirmation is dismissed during %s", async (_label, stage) => {
      const attach = await toConfirmation();
      const held = Promise.withResolvers<object>();
      if (stage === "publicKey") mocks.publicKey.mockReturnValueOnce(held.promise as never);
      else mocks.surfacesFetch.mockReturnValueOnce(held.promise);
      attach.confirm().onConfirm?.();
      await vi.waitFor(() => {
        expect(attach.confirm().pending).toBe(true);
      });
      attach.confirm().onClose?.();
      expect(attach.confirm().open).toBe(false);
      held.resolve(
        stage === "publicKey"
          ? { kid: "synthetic-kid", publicKey: "synthetic-key" }
          : mocks.surfaces,
      );
      await held.promise;
      await vi.waitFor(() => {
        expect(attach.confirm().pending).toBe(false);
      });
      expect(updates()).toHaveLength(0);
    });

    it("sends one attach for a double confirmation", async () => {
      const attach = await toConfirmation();
      const key = Promise.withResolvers<{ kid: string; publicKey: string }>();
      mocks.publicKey.mockReturnValueOnce(key.promise);
      attach.confirm().onConfirm?.();
      attach.confirm().onConfirm?.();
      key.resolve({ kid: "synthetic-kid", publicKey: "synthetic-key" });
      await vi.waitFor(() => {
        expect(mocks.subviewClose).toHaveBeenCalledExactlyOnceWith(attach.entry);
      });
      expect(updates()).toHaveLength(1);
      expect(updates()[0]?.[0]).toMatchObject({
        id: mocks.project.id,
        repoUrl: "https://another.example.test/o/r",
        defaultBranch: "main",
      });
    });

    it("stops a token replacement when the contract moves while it is sealed", async () => {
      const rows = mountRows();
      find(rows(), (props) => props["data-testid"] === "settings-git-token-open").onClick?.();
      const content = mocks.content;
      const formMount = harness.mount();
      const form = () => formMount(() => renderFunction(content));
      field(form(), "settings-git-token-input").onChange("synthetic-token");
      const key = Promise.withResolvers<{ kid: string; publicKey: string }>();
      mocks.publicKey.mockReturnValueOnce(key.promise);
      submit(form());
      await vi.waitFor(() => {
        expect(mocks.publicKey).toHaveBeenCalledOnce();
      });
      mocks.surfaces = { remotes: true, removal: true, branchEditing: false };
      key.resolve({ kid: "synthetic-kid", publicKey: "synthetic-key" });
      await vi.waitFor(() => {
        expect(mocks.surfacesFetch).toHaveBeenCalledOnce();
      });
      await Promise.resolve();
      expect(mocks.probe).not.toHaveBeenCalled();
      expect(mocks.error).not.toHaveBeenCalled();
    });
  });
});
