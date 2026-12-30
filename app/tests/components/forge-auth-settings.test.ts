import { deferred } from "../helpers/client-commands";
import {
  KbsKeyGenerations,
  KbsRotationForm,
  KbsSettingsPanel,
  kbsSettingsErrorMessage,
} from "@/components/settings/kbs-settings-panel";
import OnboardingPage from "@/app/onboarding/page";
import { HideTransportErrors } from "@/hooks/use-request-error-message";
import { browserServerReachability } from "@/lib/server-reachability";
import { PlaybookPicker } from "@/components/playbook-picker";
import { TRPCClientError } from "@trpc/client";
import { GITLAB_BOT_NOT_A_BOT_MESSAGE } from "@/lib/gitlab-bot";
import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { RuntimeCreateForm } from "@/components/runtime-create-form";
import { ProjectCreateForm } from "@/components/project-create-form";
import {
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
  type SetStateAction,
  type EffectCallback,
  type DependencyList,
  type SyntheticEvent,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LinkedAccountsView,
  SetPasswordView,
  type LinkedAccountView,
} from "@/components/settings/linked-accounts-view";
import {
  GitlabInstanceDetailView,
  GitlabInstanceSubview,
  gitlabInstanceErrorMessage,
} from "@/components/settings/gitlab-instance-settings";
import { forgeSignInErrorMessage, linkedAccountErrorMessage } from "@/lib/forge-auth-errors";
import { githubAppManifestErrorMessage } from "@/lib/github-app-manifest-return";
import { ForgeSignInOptions } from "@/components/forge-sign-in-options";
import { ForgotPasswordForm, ResetPasswordForm } from "@/components/password-reset-forms";
import { UncSignInButton } from "@/components/unc-cloud/unc-sign-in-button";
import {
  LinkedAccountsSettings,
  reconnectForgeLink,
} from "@/components/settings/linked-accounts-settings";
import { setTenantHostBridge } from "@/lib/tenant-host-bridge";
import type { TenantHost } from "@/lib/tenant-host";
import { safeNextPath } from "@/lib/safe-next-path";
import { callChild, jsxNodes } from "../helpers/shallow-component";
import {
  AccountIntegrationListView,
  integrationStatusPresentation,
  gitlabBotPushablePaths,
  gitlabBotSubtitle,
  type FailureStatusSlot,
  type GithubAppIntegrationView,
  type GitlabInstanceIntegrationView,
} from "@/components/settings/integration-settings-views";
import { toast } from "sonner";
import { OnboardingGit, onboardingGithubMessage } from "@/components/onboarding-git";
import { AlertDialog } from "@/components/ui/alert-dialog";
import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";
import { sealSecret } from "@/lib/sealed-secret";
import { RepoUrlRow, strictRepositoryUrl } from "@/components/repository-fields";
import {
  type OnboardingStagedToken,
  type OnboardingDraft,
  type OnboardingSources,
} from "@/lib/onboarding";
import { EMPTY_ONBOARDING_DRAFT } from "../helpers/onboarding-draft";
import {
  GITHUB_APP_REAUTH_TOAST_MS,
  GithubAppDetailView,
  GithubAppInstallSubview,
  GithubAppConnectSubview,
  githubAppReturnMessage,
  showGithubAppReturnToast,
} from "@/components/settings/github-app-settings";

import {
  GitlabBotAddSubview,
  GitlabBotDetailView,
} from "@/components/settings/gitlab-bot-settings";
import { ExternalFailureStatus } from "@/components/settings/external-failure-status";
import { githubAppPermissionsUrl } from "@/lib/github-app-urls";
import { GithubAppVisibility } from "@/components/github-app-visibility";
import { InstanceGithubAppSettings } from "@/components/settings/instance-github-app-settings";
import {
  encodedQueryInputLength,
  GIT_PAT_PREVIEW_INPUT_BUDGET,
  GitPatAddSubview,
  GitPatCreateFenceNotice,
  GitPatDetailSubview,
  GitPatDetailView,
  GitPatEditRepositoriesSubview,
  GitPatReplaceSubview,
  gitPatErrorMessage,
  resetGitPatFences,
  validateRepoUrls,
  type GitPatDetail,
  type GitPatDetailActions,
} from "@/components/settings/git-pat-settings";
import { AccountIntegrationsSettings } from "@/components/settings/account-integrations-settings";
import {
  GitPatRemovalEffects,
  ImpactList,
  IntegrationProjectAccessSection,
  ProjectAccessControls,
  StaleIntegrationAccessError,
  UnconfirmedIntegrationAccessError,
} from "@/components/settings/integration-settings-views";
import { SettingsFormActions } from "@/components/ui/settings";
import { clearAllClientCache } from "@/lib/client-db/db";
import { isNonPersistedQuery } from "@/lib/client-cache/policy";
import { repositoryCoordinates } from "@/server/git/repo-url";

const mocks = vi.hoisted(() => ({
  createGitlabInstance: vi.fn<(input: object) => Promise<void>>(),
  linkedUnlink: vi.fn<(input: { providerId: string }) => Promise<void>>(),
  cloudUnlink: vi.fn<() => Promise<void>>(),
  linkedRows: [] as LinkedAccountView[],
  hasCloudLink: false,
  kbsStatus: null as Parameters<typeof KbsKeyGenerations>[0]["status"] | null,
  kbsRegister: vi.fn<(input: object) => Promise<void>>(),
  kbsRetry: vi.fn<(input: object) => Promise<void>>(),
  kbsRotate: vi.fn<(input: { expectedKid: string }) => Promise<void>>(),
  kbsRetire: vi.fn<(input: { accountId: string; kid: string }) => Promise<void>>(),

  remotesProbe: vi.fn(),
  remotesCoverageInvalidate: vi.fn(() => Promise.resolve()),
  /** The project remotes coverage answer and when it was fetched. */
  remotesCoverage: null as { data: object; at: number } | null,
  /** A failed scoped coverage read, and the refetch its Retry calls. */
  remotesCoverageError: null as Error | null,
  remotesCoverageRefetch: vi.fn(),
  /** A direct setup status read, and the cache writes it publishes. */
  statusRead: vi.fn(),
  statusSetData: vi.fn(),
  /** Whether the page's own status read is out, and joining it. */
  statusFetching: false,
  /** How the page's status query settles each answer, as the page passed it. */
  statusSharing: null as StatusSharing | null,
  statusFetch: vi.fn(() => Promise.resolve()),
  appConfigured: false,
  createdPublic: false,
  omitCreatedPublic: false,
  appSource: "db" as "db" | "env",
  githubLinked: false,
  availableInstallations: [
    { id: "42", login: "acme", type: "Organization", boundElsewhere: false },
    { id: "43", login: "personal", type: "User", boundElsewhere: true },
  ],
  installationError: null as Error | null,
  appRefreshError: null as Error | null,
  playbookError: null as Error | null,
  stateValues: null as Map<number, object | string | number | boolean | null | undefined> | null,
  stateCursor: 0,
  probeBot: vi.fn(),
  createBot: vi.fn(),
  runtimeConnected: true,
  runtimeUnknown: false,
  runtimeRefetch: vi.fn(),
  coverage: null as {
    kind: "github_app" | "gitlab_bot";
    integrationId: string;
    label: string;
  } | null,
  coveragePending: false,
  onboardingStep: null as "runtime" | "connect" | "project" | "git" | null,
  onboardingCompleted: false,
  onboardingCreate: vi.fn<(input: object) => Promise<never>>(),
  invalidateBootstrap: vi.fn<() => Promise<void>>(),
  runtimeCreate: vi.fn<(input: object) => Promise<never>>(),
  realHealth: false,
  onboardingDraft: null as OnboardingDraft | null,
  onboardingSources: null as OnboardingSources | null,
  onboardingRevision: 1,
  cachedRevision: 1,
  saveProgress: vi.fn(),
  captureEffects: false,
  effects: [] as EffectCallback[],
  /** Client semantics for one mount: external stores read live and memos persist across renders. */
  liveStores: false,
  /**
   * Subscribes every live store read the way React does: each notification
   * reads the snapshot again, synchronously, with the getter of the last render.
   */
  storeSubscriptions: null as null | (() => void)[],
  replace: vi.fn(),
  push: vi.fn(),
  appLoading: false,
  inventory: [] as {
    id?: string;
    accessMode?: "all_projects";
    provider: string;
    status: string;
    githubApp?: {
      targetLogin: string;
      repositorySelection: "all" | "selected";
      repoCount?: number;
    };
    gitlabBot?: {
      botLogin: string;
      host: string;
      namespaces: { kind: "group"; path: string; accessLevel: number }[];
    };
  }[],
  params: new URLSearchParams(),
  clear: vi.fn(),
  signInEmail: vi.fn(),
  signInSocial: vi.fn(),
  linkSocial: vi.fn(),
  prepareLink: vi.fn(),
  tenant: { policy: { canonicalOrigin: "", subdomains: false }, tenantSlug: null } as TenantHost,
  rememberedHost: null as string | null,
  publicOrigin: "https://unc.example.test" as string | null,
  pat: {
    projects: null as null | {
      data?: {
        id: string;
        slug: string;
        repoUrl: string | null;
        deletion?: { state: "deleting" | "blocked" } | null;
      }[];
      isLoading: boolean;
      isError?: boolean;
      isFetching?: boolean;
      refetch?: ReturnType<typeof vi.fn>;
    },
    subview: null as null | {
      entryId?: number;
      open: ReturnType<typeof vi.fn>;
      push: ReturnType<typeof vi.fn>;
      pop: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      updateHeader: ReturnType<typeof vi.fn>;
      isOpen: boolean;
    },
    get: {
      data: undefined as object | undefined,
      isError: false,
      error: null as { message: string; data?: { code?: string } } | null,
      isFetchedAfterMount: true,
    },
    list: {} as {
      data?: { id: string; gitProvider: "github" | "gitlab" | null; status: string }[];
      isLoading?: boolean;
      isError?: boolean;
      isFetching?: boolean;
      refetch: ReturnType<typeof vi.fn>;
    },
    probe: vi.fn(),
    create: vi.fn(),
    refresh: vi.fn(),
    setAccess: vi.fn(),
    remove: vi.fn(),
    editRepositories: vi.fn(),
    replace: vi.fn(),
    previewImpact: vi.fn(),
    /** Confirms of `accountGitPat.get` (and any other source without its own below). */
    confirm: vi.fn(),
    confirmList: vi.fn(),
    confirmProjects: vi.fn(),
    getData: vi.fn(),
    listData: vi.fn(),
    projectsData: vi.fn(),
    invalidateGet: vi.fn(),
    invalidateList: vi.fn(),
    setListData: vi.fn(),
    invalidateForProject: vi.fn(),
    removeQueries: vi.fn(),
  },
  viewer: null as null | { id: string; name: string; email: string; image: null },
  externalFailures: null as null | {
    canRetry: boolean;
    failures: {
      id: string;
      provider: string;
      workLabel: string;
      reason: string;
      hint: string | null;
      blockedAt: Date | null;
    }[];
  },
}));
vi.mock("@/hooks/use-debounced-value", () => ({ useDebouncedValue: <T>(value: T) => value }));
vi.mock("@/contexts/viewer", () => ({ useViewer: () => mocks.viewer }));
vi.mock("@/hooks/use-setting-source", () => ({
  useSettingSource: <T>(queryKey: readonly object[], read: () => T | undefined) => {
    const path = Array.isArray(queryKey[0]) ? (queryKey[0] as string[]).join(".") : "";
    return {
      confirm:
        path === "project.listForAccount"
          ? mocks.pat.confirmProjects
          : path === "accountGitPat.list"
            ? mocks.pat.confirmList
            : mocks.pat.confirm,
      source: {
        queryClient: {
          removeQueries: mocks.pat.removeQueries,
          // The project list's query state: what `trpc.project.listForAccount.useQuery` shows.
          getQueryState: () => {
            const projects = (mocks.pat.projects ?? { data: [] }) as {
              data?: object[];
              isError?: boolean;
            };
            if (projects.isError) return { status: "error", data: projects.data };
            return projects.data ? { status: "success", data: projects.data } : undefined;
          },
        },
        queryKey,
        read,
      },
    };
  },
}));
vi.mock("@/components/settings/settings-modal-shell", async (original) => ({
  ...(await original<typeof import("@/components/settings/settings-modal-shell")>()),
  useSettingsSubview: () => mocks.pat.subview,
}));
vi.mock("@/components/settings/use-server-health", async (original) => {
  const actual = await original<typeof import("@/components/settings/use-server-health")>();
  return {
    useServerHealth: () =>
      mocks.realHealth
        ? actual.useServerHealth()
        : {
            status: "ok",
            externalPublicOrigin: mocks.publicOrigin,
            externalPublicOriginConfigured: mocks.publicOrigin !== null,
          },
  };
});
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: <T>(initial: T | (() => T)): [T, (next: SetStateAction<T>) => void] => {
      const state = react.useState(initial);
      const values = mocks.stateValues;
      if (!values) return state;
      const index = mocks.stateCursor++;
      const current = values.has(index) ? (values.get(index) as T) : state[0];
      return [
        current,
        (next) => {
          values.set(
            index,
            (typeof next === "function"
              ? (next as (value: T) => T)(current)
              : next) as typeof values extends Map<number, infer V> ? V : never,
          );
        },
      ];
    },
    useRef: <T>(initial: T) => {
      const ref = react.useRef(initial);
      const values = mocks.stateValues;
      if (!values) return ref;
      const index = mocks.stateCursor++;
      if (!values.has(index)) values.set(index, ref);
      return values.get(index) as typeof ref;
    },
    useEffect: (effect: EffectCallback, deps?: DependencyList) => {
      react.useEffect(effect, deps);
      if (mocks.captureEffects) mocks.effects.push(effect);
    },
    useMemo: <T>(factory: () => T, deps: DependencyList) => {
      const value = react.useMemo(factory, deps);
      const values = mocks.stateValues;
      if (!values || !mocks.liveStores) return value;
      const index = mocks.stateCursor++;
      const prior = values.get(index) as { memo: T; deps: DependencyList } | undefined;
      if (
        prior &&
        prior.deps.length === deps.length &&
        deps.every((dep, at) => Object.is(dep, prior.deps[at]))
      )
        return prior.memo;
      values.set(index, { memo: value, deps });
      return value;
    },
    useSyncExternalStore: <T>(
      subscribe: (listener: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ) => {
      if (
        getSnapshot.name === "getMountedSnapshot" &&
        (mocks.onboardingStep !== null || mocks.onboardingCompleted)
      )
        return true;
      if (getSnapshot.name === "savedHostSnapshot" && mocks.rememberedHost !== null)
        return mocks.rememberedHost;
      const server = react.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      if (mocks.liveStores && mocks.storeSubscriptions)
        mocks.storeSubscriptions.push(
          subscribe(() => {
            getSnapshot();
          }),
        );
      return mocks.liveStores ? getSnapshot() : server;
    },
  };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace, refresh: vi.fn() }),
  useSearchParams: () => mocks.params,
}));
vi.mock("@/contexts/tenant-host", async (original) => ({
  ...(await original<typeof import("@/contexts/tenant-host")>()),
  useTenantHost: () => mocks.tenant,
}));
vi.mock("@/lib/auth-client", async (original) => ({
  ...(await original<typeof import("@/lib/auth-client")>()),
  authClient: {
    signIn: { social: mocks.signInSocial },
    linkSocial: mocks.linkSocial,
    useSession: () => ({ data: { user: { email: "user@example.test" } }, isPending: false }),
  },
  passwordAuthClient: { signIn: { email: mocks.signInEmail } },
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({
    clear: mocks.clear,
    getMutationCache: () => mutationClient.getMutationCache(),
    isFetching: ({ queryKey }: { queryKey: [string[]] }) =>
      queryKey[0].join(".") === "bootstrap.status" && mocks.statusFetching ? 1 : 0,
    // No other read of the remaining queries lands while a direct read is out.
    getQueryState: () => undefined,
  }),
}));
interface StatusFixture {
  isFirstRun: boolean;
  progress: { revision: number } | null;
}
type StatusSharing = (cached: StatusFixture | undefined, next: StatusFixture) => StatusFixture;
vi.mock("@/lib/sealed-secret", async (original) => {
  const actual = await original<typeof import("@/lib/sealed-secret")>();
  const { TEST_SEALED_ENVELOPE } = await import("../fixtures/sealed-envelope");
  return { ...actual, sealSecret: vi.fn().mockResolvedValue(TEST_SEALED_ENVELOPE) };
});
vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({
      client: {
        bootstrap: { status: { query: mocks.statusRead } },
        projectRemotes: {
          probeOnboarding: { mutate: mocks.remotesProbe },
          createOnboarding: { mutate: mocks.onboardingCreate },
        },
      },
      bootstrap: {
        status: {
          getData: () => ({
            progress: mocks.onboardingCompleted
              ? null
              : {
                  revision: mocks.cachedRevision,
                  step: mocks.onboardingStep,
                  draft: mocks.onboardingDraft ?? EMPTY_ONBOARDING_DRAFT,
                  sources: mocks.onboardingSources ?? { github: false, gitlab: false, pat: false },
                },
          }),
          setData: mocks.statusSetData,
          fetch: mocks.statusFetch,
          invalidate: mocks.invalidateBootstrap,
        },
      },
      project: {
        repositoryCoverage: { invalidate: () => Promise.resolve() },
        listForAccount: { getData: mocks.pat.projectsData },
      },
      projectRemotes: {
        coverage: { invalidate: mocks.remotesCoverageInvalidate },
        list: { invalidate: () => Promise.resolve() },
      },
      directory: { listAccountIntegrations: { invalidate: () => Promise.resolve() } },
      runtime: {
        repositoryStatus: { invalidate: () => Promise.resolve() },
        envSealingKey: { invalidate: () => Promise.resolve() },
        authSealingKey: { invalidate: () => Promise.resolve() },
      },
      linkedAccounts: { list: { invalidate: () => Promise.resolve() } },
      accountGitPat: {
        list: {
          invalidate: mocks.pat.invalidateList,
          setData: mocks.pat.setListData,
          getData: mocks.pat.listData,
        },
        get: { invalidate: mocks.pat.invalidateGet, getData: mocks.pat.getData },
        previewImpact: { fetch: mocks.pat.previewImpact },
        listForProject: { invalidate: mocks.pat.invalidateForProject },
      },
      account: {
        kbsStatus: { invalidate: () => Promise.resolve(), getData: () => mocks.kbsStatus },
        publicKey: {
          invalidate: () => Promise.resolve(),
          fetch: () =>
            Promise.resolve({
              accountId: "a",
              kid: "11111111-1111-4111-8111-111111111111",
              publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            }),
        },
      },
    }),
    bootstrap: {
      status: {
        _def: () => ({ path: ["bootstrap", "status"] }),
        useQuery: (_input: undefined, options: { structuralSharing: StatusSharing }) => {
          mocks.statusSharing = options.structuralSharing;
          return {
            data: {
              isFirstRun: false,
              progress: mocks.onboardingCompleted
                ? null
                : {
                    accountId: "a",
                    runtimeId: "runtime",
                    step: mocks.onboardingStep,
                    revision: mocks.onboardingRevision,
                    sources: mocks.onboardingSources ?? {
                      github: false,
                      gitlab: false,
                      pat: false,
                    },
                    draft: mocks.onboardingDraft ?? EMPTY_ONBOARDING_DRAFT,
                  },
            },
            isLoading: false,
          };
        },
      },
      save: { useMutation: () => ({ mutateAsync: mocks.saveProgress }) },
      replaceOnboardingRuntime: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
    },
    uncCloud: {
      prepareLink: { useMutation: () => ({ mutateAsync: mocks.prepareLink }) },
      unlink: {
        useMutation: (callbacks?: { onError?: (error: Error) => void }) => ({
          isPending: false,
          mutateAsync: async () => {
            try {
              await mocks.cloudUnlink();
            } catch (error) {
              callbacks?.onError?.(error as Error);
              throw error;
            }
          },
        }),
      },
    },
    projectRemotes: {
      coverage: {
        useQuery: () => ({
          data: mocks.remotesCoverage?.data ?? {
            ...mocks.coverage,
            ready: mocks.coverage !== null,
            problems: [],
            warnings: [],
          },
          isSuccess: mocks.remotesCoverageError === null,
          isError: mocks.remotesCoverageError !== null,
          isPlaceholderData: mocks.coveragePending,
          dataUpdatedAt: mocks.remotesCoverage?.at ?? 1,
          error: mocks.remotesCoverageError,
          refetch: mocks.remotesCoverageRefetch,
        }),
      },
    },
    instanceAdmin: {
      githubApp: {
        get: {
          useQuery: () => ({
            isLoading: mocks.appLoading,
            data: {
              configured: mocks.appConfigured,
              name: "Server App",
              source: mocks.appSource,
              ...(mocks.omitCreatedPublic
                ? {}
                : {
                    createdPublic: mocks.appSource === "db" ? mocks.createdPublic : null,
                  }),
              slug: "server-app",
              appId: 42,
              ownerLogin: "acme",
              permissions: {},
              htmlUrl: "https://github.com/apps/server-app",
              webhookUrl: "https://unc.test/hook",
            },
          }),
        },
        remove: { useMutation: () => ({ isPending: false, mutate: vi.fn() }) },
        startManifest: { useMutation: () => ({ isPending: false, mutate: vi.fn() }) },
      },
    },
    account: {
      kbsStatus: { useQuery: () => ({ data: mocks.kbsStatus ?? { pending: false } }) },
      retryHostedKey: {
        useMutation: (callbacks?: { onError?: (error: Error) => Promise<void> | void }) => ({
          isPending: false,
          mutate: (input: object) => {
            void mocks.kbsRetry(input).catch(async (error: Error) => {
              await callbacks?.onError?.(error);
            });
          },
        }),
      },
      registerKbsKey: {
        useMutation: (callbacks?: {
          onError?: (error: Error, input: object) => Promise<void> | void;
        }) => ({
          isPending: false,
          mutateAsync: async (input: object) => {
            try {
              await mocks.kbsRegister(input);
            } catch (error) {
              await callbacks?.onError?.(error as Error, input);
              throw error;
            }
          },
        }),
      },
      rotateKbsKey: {
        useMutation: (callbacks?: {
          onError?: (error: Error, input: { expectedKid: string }) => Promise<void> | void;
        }) => ({
          isPending: false,
          mutateAsync: async (input: { expectedKid: string }) => {
            try {
              await mocks.kbsRotate(input);
            } catch (error) {
              await callbacks?.onError?.(error as Error, input);
              throw error;
            }
          },
        }),
      },
      retireKbsKey: {
        useMutation: (callbacks?: {
          onError?: (error: Error, input: object) => Promise<void> | void;
        }) => {
          const mutateAsync = async (input: { accountId: string; kid: string }) => {
            try {
              await mocks.kbsRetire(input);
            } catch (error) {
              await callbacks?.onError?.(error as Error, input);
              throw error;
            }
          };
          return {
            isPending: false,
            mutateAsync,
            mutate: (input: { accountId: string; kid: string }) => {
              void mutateAsync(input).catch(() => undefined);
            },
          };
        },
      },
      confirmKbsRetirement: { useMutation: () => ({ isPending: false, mutate: vi.fn() }) },
      listMine: { useQuery: () => ({ data: [{ id: "a", slug: "confirmed-org", role: "owner" }] }) },
    },
    linkedAccounts: {
      list: {
        useQuery: () => ({
          data: {
            rows: mocks.linkedRows,
            hasPassword: true,
            uncCloud: {
              visibility: { state: "hidden" },
              link: mocks.hasCloudLink
                ? { orgSlug: "cloud", scopes: [], reauthRequired: false }
                : null,
            },
          },
        }),
      },
      unlink: { useMutation: () => ({ mutateAsync: mocks.linkedUnlink }) },
      forgeLinkAvailability: {
        useQuery: ({ repoUrl }: { repoUrl: string }, { enabled }: { enabled: boolean }) => ({
          data: enabled
            ? {
                available: true,
                provider:
                  new URL(repoUrl).hostname.replace(/^www\./, "") === "github.com"
                    ? "github"
                    : "gitlab",
              }
            : undefined,
        }),
      },
    },
    accountGitlabInstance: {
      prepare: {
        useMutation: () => ({
          mutate: vi.fn(),
          data: { id: "reservation", redirectUri: "https://unc.example.test/api/auth/callback" },
          isPending: false,
        }),
      },
      create: { useMutation: () => ({ mutateAsync: mocks.createGitlabInstance }) },
    },
    accountGitlabBot: {
      probe: { useMutation: () => ({ mutateAsync: mocks.probeBot }) },
      create: { useMutation: () => ({ mutateAsync: mocks.createBot }) },
    },
    accountGitPat: {
      probe: { useMutation: () => ({ mutateAsync: mocks.pat.probe }) },
      create: { useMutation: () => ({ mutateAsync: mocks.pat.create }) },
      refresh: { useMutation: () => ({ mutateAsync: mocks.pat.refresh }) },
      setAccess: { useMutation: () => ({ mutateAsync: mocks.pat.setAccess }) },
      remove: { useMutation: () => ({ mutateAsync: mocks.pat.remove }) },
      editRepositories: { useMutation: () => ({ mutateAsync: mocks.pat.editRepositories }) },
      replace: { useMutation: () => ({ mutateAsync: mocks.pat.replace }) },
      list: {
        useQuery: () => mocks.pat.list,
        _def: () => ({ path: ["accountGitPat", "list"] }),
      },
      get: {
        useQuery: () => mocks.pat.get,
        _def: () => ({ path: ["accountGitPat", "get"] }),
      },
    },
    accountGithubApp: {
      refreshCoverage: {
        useMutation: () => ({
          isPending: false,
          isError: !!mocks.appRefreshError,
          error: mocks.appRefreshError,
          variables: mocks.appRefreshError ? { integrationId: "removed" } : undefined,
          mutate: vi.fn(),
          reset: vi.fn(),
        }),
      },
      listAvailableInstallations: {
        useQuery: () => ({ data: mocks.availableInstallations, error: mocks.installationError }),
      },
      connectInstallation: { useMutation: () => ({ isPending: false, mutateAsync: vi.fn() }) },
      installStatus: {
        useQuery: () => ({
          data: {
            appConfigured: mocks.appConfigured,
            githubLinked: mocks.githubLinked,
            appCreation:
              mocks.appConfigured && mocks.appSource === "db"
                ? { public: mocks.createdPublic, ownerLogin: "acme" }
                : null,
          },
        }),
      },
      startInstall: { useMutation: () => ({ isPending: false, mutateAsync: vi.fn() }) },
    },
    member: { list: { useQuery: () => ({ data: [] }) } },
    runtime: {
      create: {
        useMutation: (options: { onError?: (error: Error) => void }) => ({
          isPending: false,
          mutate: (input: object) => {
            const mutation = mutationClient.getMutationCache().build(mutationClient, {
              mutationFn: (input: object) => mocks.runtimeCreate(input),
              onError: options.onError,
            });
            void mutation.execute(input).catch(() => undefined);
          },
        }),
      },
      repositoryStatus: {
        useQuery: () => ({
          data: mocks.runtimeUnknown ? undefined : { connected: mocks.runtimeConnected },
          isFetching: mocks.runtimeUnknown,
          refetch: mocks.runtimeRefetch,
        }),
      },
      list: {
        useQuery: () => ({ data: [{ id: "runtime", status: "disconnected", connectedAt: null }] }),
      },
    },
    playbook: {
      list: { useQuery: () => ({ data: [], isLoading: false, error: mocks.playbookError }) },
    },
    project: {
      createForAccount: { useMutation: () => ({ isPending: false, mutateAsync: vi.fn() }) },
      listForAccount: {
        useQuery: () => mocks.pat.projects ?? { data: [], isLoading: false },
        _def: () => ({ path: ["project", "listForAccount"] }),
      },
      repositoryCoverage: {
        useQuery: () => ({
          data: mocks.coverage,
          isSuccess: true,
          isPlaceholderData: mocks.coveragePending,
        }),
      },
    },
    directory: {
      listAccountIntegrations: {
        useQuery: () => ({ data: mocks.inventory, refetch: () => Promise.resolve() }),
      },
    },
    externalFailure: {
      listForProject: { useQuery: () => ({ data: mocks.externalFailures }) },
      listForIntegration: { useQuery: () => ({ data: mocks.externalFailures }) },
      retry: { useMutation: () => ({ isPending: false, mutateAsync: vi.fn() }) },
    },
  },
}));
const { LoginForm } = await import("@/components/login-form");
const mutationClient = new QueryClient();

beforeEach(() => {
  mocks.createGitlabInstance.mockReset();
  mocks.linkedUnlink.mockReset();
  mocks.cloudUnlink.mockReset();
  mocks.linkedRows = [];
  mocks.hasCloudLink = false;
  mocks.kbsStatus = null;
  mocks.kbsRegister.mockReset();
  mocks.kbsRetry.mockReset().mockResolvedValue(undefined);
  mocks.kbsRotate.mockReset();
  mocks.kbsRetire.mockReset();
  mocks.appConfigured = false;
  mocks.appRefreshError = null;
  mocks.createdPublic = false;
  mocks.omitCreatedPublic = false;
  mocks.appSource = "db";
  mocks.githubLinked = false;
  mocks.installationError = null;
  mocks.playbookError = null;
  mocks.stateValues = null;
  mocks.stateCursor = 0;
  mocks.probeBot.mockReset();
  mocks.createBot.mockReset();
  mocks.remotesProbe
    .mockReset()
    .mockResolvedValue({ defaultBranch: "main", gitProvider: "github" });
  mocks.runtimeConnected = true;
  mocks.runtimeUnknown = false;
  mocks.runtimeRefetch.mockReset().mockResolvedValue({ data: { connected: true } });
  mocks.coverage = null;
  mocks.coveragePending = false;
  mocks.onboardingStep = null;
  mocks.onboardingCompleted = false;
  mocks.onboardingCreate.mockReset();
  mocks.realHealth = false;
  mocks.invalidateBootstrap.mockReset().mockResolvedValue(undefined);
  mocks.runtimeCreate.mockReset();
  mutationClient.clear();
  mocks.onboardingDraft = null;
  mocks.onboardingSources = null;
  mocks.onboardingRevision = 1;
  mocks.cachedRevision = 1;
  mocks.statusFetching = false;
  mocks.statusFetch.mockClear();
  mocks.saveProgress.mockReset();
  mocks.remotesCoverageInvalidate.mockClear();
  mocks.remotesCoverage = null;
  mocks.remotesCoverageError = null;
  mocks.remotesCoverageRefetch.mockReset();
  mocks.statusRead.mockReset();
  mocks.statusSetData.mockReset();
  mocks.captureEffects = false;
  mocks.effects = [];
  mocks.liveStores = false;
  mocks.replace.mockReset();
  mocks.push.mockReset();
  mocks.appLoading = false;
  mocks.inventory = [];
  mocks.params = new URLSearchParams();
  mocks.rememberedHost = null;
  mocks.publicOrigin = "https://unc.example.test";
  mocks.externalFailures = null;
  mocks.tenant = { policy: { canonicalOrigin: "", subdomains: false }, tenantSlug: null };
  mocks.signInSocial.mockReset();
  mocks.linkSocial.mockReset();
  mocks.prepareLink.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  setTenantHostBridge(null);
});

function gitProps(
  overrides: Partial<Parameters<typeof OnboardingGit>[0]> = {},
): Parameters<typeof OnboardingGit>[0] {
  return {
    accountId: "a",
    sources: { github: true, gitlab: false, pat: false },
    initialDraft: { ...EMPTY_ONBOARDING_DRAFT, repoUrl: "https://github.com/acme/repo" },
    revision: 1,
    runtimeId: "runtime",
    stagedToken: null,
    onStageToken: vi.fn(),
    outcome: null,
    save: vi.fn().mockResolvedValue(true),
    refresh: vi.fn().mockResolvedValue(undefined),
    saved: {
      draft: { ...EMPTY_ONBOARDING_DRAFT, repoUrl: "https://github.com/acme/repo" },
      sources: { github: true, gitlab: false, pat: false },
    },
    ...overrides,
  };
}

function text(html: string): string {
  return html.replace(/<[^>]*>/g, "");
}

const tenantOrigin = "https://acme.unc.example.test";
function setAcmeTenant() {
  mocks.tenant = {
    policy: { canonicalOrigin: "https://unc.example.test", subdomains: true },
    tenantSlug: "acme",
  };
  setTenantHostBridge(mocks.tenant);
  vi.stubGlobal("window", { location: { origin: tenantOrigin } });
}

describe("forge login", () => {
  it("brands and lists the tenant's configured instances, and sends absolute OAuth returns", () => {
    setAcmeTenant();
    mocks.params = new URLSearchParams({ next: "/web/42?planId=p" });
    mocks.signInSocial.mockResolvedValue({});
    const props = {
      tenantLogin: {
        accountSlug: "acme",
        exists: true,
        gitlabInstances: [
          { providerId: "gitlab:one", host: "git.acme.test" },
          { providerId: "gitlab:two", host: "internal.acme.test" },
        ],
      },
    };
    let tree: ReactNode = null;
    function Capture() {
      tree = LoginForm(props);
      return tree;
    }
    const html = renderToStaticMarkup(createElement(Capture));
    expect(text(html)).toContain("Sign in to acme");
    expect(text(html)).toContain("Sign in with git.acme.test");
    expect(text(html)).toContain("Sign in with internal.acme.test");
    expect(html).not.toContain('data-testid="login-self-hosted-form"');
    const options = jsxNodes<{
      children?: ReactNode;
      onTenantInstance?: (providerId: string) => void;
    }>(tree).find((node) => node.type === ForgeSignInOptions);
    if (!options?.props.onTenantInstance) throw new Error("Missing tenant sign-in handler");
    options.props.onTenantInstance("gitlab:two");
    expect(mocks.signInSocial).toHaveBeenCalledExactlyOnceWith({
      provider: "gitlab:two",
      callbackURL: `${tenantOrigin}/login/complete?next=%2Fweb%2F42%3FplanId%3Dp`,
      errorCallbackURL: `${tenantOrigin}/login?provider=gitlab-self-hosted&next=%2Fweb%2F42%3FplanId%3Dp`,
    });
  });

  it("brands the tenant's password recovery forms", () => {
    expect(
      text(renderToStaticMarkup(createElement(ForgotPasswordForm, { accountSlug: "acme" }))),
    ).toContain("Reset your password for acme");
    expect(
      text(
        renderToStaticMarkup(
          createElement(ResetPasswordForm, { accountSlug: "acme", token: null }),
        ),
      ),
    ).toContain("Choose a new password for acme");
  });

  it("canonicalizes the verification resend target from the tenant", () => {
    setAcmeTenant();
    mocks.params = new URLSearchParams({ next: "/web/42?planId=p#note" });
    mocks.signInEmail.mockReset();
    mocks.signInEmail.mockResolvedValue({ data: null, error: { code: "EMAIL_NOT_VERIFIED" } });
    let tree: ReactNode = null;
    function Capture() {
      tree = LoginForm({});
      return tree;
    }
    renderToStaticMarkup(createElement(Capture));
    const form = jsxNodes<{
      children?: ReactNode;
      onSubmit?: (event: { preventDefault: () => void }) => void;
    }>(tree).find((node) => node.type === "form");
    if (!form?.props.onSubmit) throw new Error("login form missing");
    form.props.onSubmit({ preventDefault: vi.fn() });
    expect(mocks.signInEmail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        callbackURL: "/login?next=%2Facme%2Fweb%2F42%3FplanId%3Dp%23note",
      }),
    );
  });

  it("keeps forge link and reconnect returns on the admitted tenant", async () => {
    setAcmeTenant();
    mocks.linkSocial.mockResolvedValue({});
    await expect(
      reconnectForgeLink("github", {
        callbackURL: "/onboarding",
        errorCallbackURL: "/api/onboarding/github/link-error",
      }),
    ).resolves.toBeNull();
    expect(mocks.linkSocial).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        provider: "github",
        callbackURL: `${tenantOrigin}/onboarding`,
        errorCallbackURL: `${tenantOrigin}/api/onboarding/github/link-error`,
      }),
    );
  });

  it("sends both unc cloud returns to the canonical app host", async () => {
    setAcmeTenant();
    mocks.prepareLink.mockResolvedValue({ ready: true });
    mocks.linkSocial.mockResolvedValue({});
    let tree: ReactNode = null;
    function Capture() {
      tree = UncSignInButton({
        reason: "account",
        label: "Link",
        visibility: { state: "enabled" },
        returnTo: { kind: "profile" },
      });
      return null;
    }
    renderToStaticMarkup(createElement(Capture));
    const action = jsxNodes<{ children?: ReactNode; onClick?: () => void }>(tree).find(
      (node) => node.props.onClick,
    );
    if (!action?.props.onClick) throw new Error("Missing unc cloud link handler");
    action.props.onClick();
    await vi.waitFor(() => {
      expect(mocks.linkSocial).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          provider: "unc_cloud",
          callbackURL: "https://unc.example.test/home?settings=account-linked-accounts&cloudLink=1",
          errorCallbackURL:
            "https://unc.example.test/home?settings=account-linked-accounts&cloudLinkError=1",
        }),
      );
    });
  });

  it("server-renders self-hosted sign-in when it is the only configured provider", () => {
    const html = renderToStaticMarkup(
      createElement(LoginForm, {
        providers: { github: false, gitlabCom: false, gitlabSelfHosted: true },
      }),
    );
    expect(text(html)).toContain("Organization");
    expect(text(html)).toContain("GitLab URL");
    expect(html).toContain('data-testid="login-self-hosted-submit"');
    expect(text(html)).toContain("Continue with self-hosted GitLab");
    expect(html).not.toContain('data-testid="login-gitlab"');
    expect(html).not.toContain('data-testid="login-github"');
    expect(html).toContain('data-testid="login-email"');
    expect(html).toContain('data-testid="login-password"');
    expect(html).not.toMatch(/<input[^>]*name="(?:password|email|host|orgSlug)"/);
  });

  it("renders public GitLab without an unusable self-hosted toggle", () => {
    const html = renderToStaticMarkup(
      createElement(LoginForm, {
        providers: { github: true, gitlabCom: true, gitlabSelfHosted: false },
      }),
    );
    expect(text(html)).toContain("Continue with GitHub");
    expect(text(html)).toContain("Continue with GitLab");
    expect(html).not.toContain('data-testid="login-self-hosted-toggle"');
    expect(html).not.toContain('data-testid="login-self-hosted-form"');
  });

  it("renders one GitLab row with a plain trailing toggle and a truncating label", () => {
    const html = renderToStaticMarkup(
      createElement(LoginForm, {
        providers: { github: true, gitlabCom: true, gitlabSelfHosted: true },
      }),
    );
    expect(html).toContain('data-testid="login-gitlab-row"');
    expect(html).toContain('<span class="truncate sm:hidden">GitLab</span>');
    expect(html).toContain('<span class="hidden truncate sm:inline">Continue with GitLab</span>');
    expect(/<button[^>]*data-testid="login-github"/u.exec(html)?.[0]).toContain("h-8");
    expect(/<button[^>]*data-testid="login-gitlab"/u.exec(html)?.[0]).toContain("h-full");
    const toggle = /<button[^>]*data-testid="login-self-hosted-toggle"/u.exec(html)?.[0];
    expect(toggle).toContain('aria-expanded="false"');
    expect(toggle).toContain("h-full");
    expect(toggle).not.toContain("btn-ghost");
    expect(html).not.toContain("min-h-9");
    expect(html).not.toContain("mb-5");
  });

  it("expands when the browser store supplies a remembered organization and host", () => {
    mocks.rememberedHost = JSON.stringify({ orgSlug: "acme", host: "https://git.acme.internal" });
    const html = renderToStaticMarkup(
      createElement(LoginForm, {
        providers: { github: true, gitlabCom: true, gitlabSelfHosted: true },
      }),
    );
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('data-testid="login-self-hosted-form"');
    expect(text(html)).toContain("Prefilled from your last self-hosted sign-in.");
  });

  it.each(['{"orgSlug":"","host":"git.acme.internal"}', '{"orgSlug":"acme"}', "broken-json"])(
    "ignores an invalid remembered entry %s",
    (entry) => {
      mocks.rememberedHost = entry;
      const html = renderToStaticMarkup(
        createElement(LoginForm, {
          providers: { github: false, gitlabCom: true, gitlabSelfHosted: true },
        }),
      );
      expect(html).toContain('aria-expanded="false"');
      expect(html).not.toContain('data-testid="login-self-hosted-form"');
    },
  );

  it("renders the fixed refusal copy above the OAuth controls", () => {
    mocks.params = new URLSearchParams({
      provider: "github",
      error: "no_linked_user",
      error_description: "sensitive-provider-content",
    });
    const html = renderToStaticMarkup(
      createElement(LoginForm, {
        providers: { github: true, gitlabCom: false, gitlabSelfHosted: false },
      }),
    );
    expect(text(html)).toContain(
      "No unc user is linked to this GitHub account. Sign in to unc and link it in Profile settings. If you don’t have an account, ask an admin for an invitation.",
    );
    expect(html.indexOf('data-testid="login-alert-title"')).toBeLessThan(
      html.indexOf('data-testid="login-github"'),
    );
    expect(html).not.toContain("sensitive-provider-content");
    expect(forgeSignInErrorMessage("arbitrary-provider-message", "github")).toBe(
      "Sign-in could not be completed. Try again.",
    );
    expect(forgeSignInErrorMessage("signup_disabled", "gitlab-self-hosted")).toContain(
      "GitLab account",
    );
  });

  it.each([
    "https://evil.test",
    "//evil.test",
    "/\\evil.test",
    "/%5cevil.test",
    "javascript:alert(1)",
  ])("rejects a foreign post-login destination %s", (path) => {
    expect(safeNextPath(path)).toBeNull();
  });
  it("preserves a relative post-login path", () => {
    expect(safeNextPath("/home?settings=account-linked-accounts")).toBe(
      "/home?settings=account-linked-accounts",
    );
  });

  it.each([
    ["/oauth/consent?request=abc", "/login?next=%2Foauth%2Fconsent%3Frequest%3Dabc"],
    ["https://evil.test", "/login"],
    ["//evil.test", "/login"],
  ])("sends password sign-in from next=%s a verification callback of %s", (next, callback) => {
    mocks.params = new URLSearchParams({ next });
    mocks.signInEmail.mockReset();
    mocks.signInEmail.mockResolvedValue({ data: null, error: { code: "EMAIL_NOT_VERIFIED" } });
    let tree: ReactNode = null;
    // Calling the component inside a rendered wrapper runs its hooks under React's dispatcher.
    function Capture() {
      tree = LoginForm({});
      return tree;
    }
    renderToStaticMarkup(createElement(Capture));
    const form = jsxNodes<{
      children?: ReactNode;
      onSubmit?: (event: { preventDefault: () => void }) => void;
    }>(tree).find((node) => node.type === "form");
    if (!form?.props.onSubmit) throw new Error("login form missing");
    // `submit` calls the client before its first await.
    form.props.onSubmit({ preventDefault: vi.fn() });
    expect(mocks.signInEmail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ callbackURL: callback }),
    );
  });
});

const link: LinkedAccountView = {
  providerId: "gitlab:instance",
  kind: "gitlab_self_hosted",
  displayName: "git.acme.internal",
  host: "git.acme.internal",
  orgSlug: "acme",
  configured: true,
  canLink: false,
  canUnlink: false,
  canReconnect: false,
  link: { forgeLogin: "joe", linkedAt: "2026-10-18T00:00:00.000Z" },
};
const visibleSettingsControlGeometry = {
  isConnected: true,
  closest: () => null,
  getClientRects: () => [{ width: 40 }],
};
const visibleSettingsControl = visibleSettingsControlGeometry as object as HTMLDivElement;

interface ScopedFormNode {
  ref?: { current: HTMLElement | null };
  id?: string;
  children?: ReactNode;
  error?: string | null;
  onClick?: () => void;
  onChange?: (value: string) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
  "data-testid"?: string;
}

function mountScopedForm(render: () => ReactNode) {
  mocks.stateValues = new Map();
  mocks.liveStores = true;
  let tree: ReactNode;
  function Capture() {
    mocks.stateCursor = 0;
    tree = render();
    return tree;
  }
  const html = () => renderToStaticMarkup(createElement(Capture));
  const controls = <P extends object>() => {
    html();
    return jsxNodes<P>(tree);
  };
  return {
    html,
    controls,
    control: (predicate: (props: ScopedFormNode) => boolean) => {
      const match = controls<ScopedFormNode>().find(({ props }) => predicate(props));
      if (!match) throw new Error("Missing settings control");
      return match.props;
    },
  };
}

it("puts GitLab URL refusals on the input and drops only stale field refusals", async () => {
  using errorToast = vi.spyOn(toast, "error").mockReturnValue(1);
  const form = mountScopedForm(() => GitlabInstanceSubview({ accountId: "a", onDone: vi.fn() }));
  const input = (id: string) => form.control((props) => props.id === id);
  const submit = () =>
    form.control((props) => !!props.onSubmit).onSubmit?.({ preventDefault: vi.fn() });
  const host = form.control((props) => !!props.onSubmit).ref;
  if (!host) throw new Error("Missing GitLab instance form ref");
  host.current = visibleSettingsControl;
  const url = "gitlab-instance-url";
  const duplicate = gitlabInstanceErrorMessage("host_exists");
  input(url).onChange?.("https://old.example.test");
  input("gitlab-instance-application-id").onChange?.("123");
  input("gitlab-instance-secret").onChange?.("test-only-value");

  mocks.createGitlabInstance.mockRejectedValueOnce(new Error("host_exists"));
  submit();
  await vi.waitFor(() => {
    expect(input(url).error).toBe(duplicate);
  });
  expect(text(form.html()).split(duplicate)).toHaveLength(2);
  expect(errorToast).not.toHaveBeenCalled();
  input(url).onChange?.("https://edited.example.test");
  expect(text(form.html())).not.toContain(duplicate);

  const stale = deferred<undefined>();
  mocks.createGitlabInstance.mockReturnValueOnce(stale.promise);
  submit();
  await vi.waitFor(() => {
    expect(mocks.createGitlabInstance).toHaveBeenCalledTimes(2);
  });
  input(url).onChange?.("https://other.example.test");
  expect(form.html()).toContain('data-async="saving"');
  stale.reject(new Error("host_exists"));
  await vi.waitFor(() => {
    expect(form.html()).not.toContain('data-async="saving"');
  });
  expect(text(form.html())).not.toContain(duplicate);
  expect(errorToast).not.toHaveBeenCalled();

  const general = deferred<undefined>();
  mocks.createGitlabInstance.mockReturnValueOnce(general.promise);
  submit();
  await vi.waitFor(() => {
    expect(mocks.createGitlabInstance).toHaveBeenCalledTimes(3);
  });
  input(url).onChange?.("https://new.example.test");
  general.reject(new Error("invalid_reservation"));
  const message = gitlabInstanceErrorMessage("invalid_reservation");
  await vi.waitFor(() => {
    expect(text(form.html()).split(message)).toHaveLength(2);
  });
  expect(input(url).error).toBeFalsy();
  expect(errorToast).not.toHaveBeenCalled();
});

it("keys unlink failures to the provider, including unc cloud, and toasts a late failure once for a missing row", async () => {
  using errorToast = vi.spyOn(toast, "error").mockReturnValue(1);
  mocks.linkedRows = [
    { ...link, canUnlink: true },
    { ...link, kind: "github", providerId: "github", displayName: "GitHub", canUnlink: true },
  ];
  mocks.hasCloudLink = true;
  const form = mountScopedForm(() => LinkedAccountsSettings({ email: "member@example.test" }));
  const linkedView = () => {
    const props = form
      .controls<Parameters<typeof LinkedAccountsView>[0]>()
      .find(({ type }) => type === LinkedAccountsView)?.props;
    if (!props) throw new Error("Missing linked accounts view");
    return props;
  };
  linkedView().onRowRef?.("gitlab:instance", visibleSettingsControl);
  linkedView().onRowRef?.("unc_cloud", visibleSettingsControl);
  const clickProvider = (providerId: string) => {
    linkedView().onUnlink(providerId);
  };
  function rowContains(provider: string, message: string) {
    const container = form
      .html()
      .split(`data-testid="linked-account-${provider}"`)[1]
      ?.split(/data-testid="linked-account-(?:github|gitlab:instance|unc_cloud)"/)[0];
    expect(container).toContain(message);
    expect(text(form.html()).split(message)).toHaveLength(2);
  }

  mocks.linkedUnlink.mockRejectedValueOnce(new Error("SESSION_NOT_FRESH"));
  clickProvider("gitlab:instance");
  await vi.waitFor(() => {
    rowContains("gitlab:instance", "Sign in again to unlink this account.");
  });
  expect(errorToast).not.toHaveBeenCalled();
  const cloud = form
    .controls<Parameters<typeof LinkedAccountsView>[0]>()
    .find(({ type }) => type === LinkedAccountsView)?.props.cloudAccount;
  const unlinkCloud = findByTestId(cloud?.action, "linked-account-unlink-unc_cloud");
  expect(unlinkCloud).not.toBeNull();
  mocks.cloudUnlink.mockRejectedValueOnce(new Error("cloud fixture refusal"));
  unlinkCloud?.onClick?.();
  await vi.waitFor(() => {
    rowContains("unc_cloud", "Couldn&#x27;t unlink unc cloud");
  });
  expect(text(form.html())).not.toContain("Sign in again to unlink this account.");

  const pending = deferred<undefined>();
  mocks.linkedUnlink.mockReturnValueOnce(pending.promise);
  clickProvider("gitlab:instance");
  await vi.waitFor(() => {
    expect(mocks.linkedUnlink).toHaveBeenCalledTimes(2);
  });
  mocks.linkedRows = mocks.linkedRows.filter((route) => route.providerId !== "gitlab:instance");
  linkedView().onRowRef?.("gitlab:instance", null);
  pending.reject(new Error("SESSION_NOT_FRESH"));
  await vi.waitFor(() => {
    expect(errorToast).toHaveBeenCalledExactlyOnceWith("Sign in again to unlink this account.");
  });
  expect(text(form.html())).not.toContain("Sign in again to unlink this account.");
});

function linkedRows(rows: LinkedAccountView[], hasPassword = false) {
  return renderToStaticMarkup(
    createElement(LinkedAccountsView, {
      accounts: rows,
      hasPassword,
      pendingProvider: null,
      onLink: vi.fn(),
      onUnlink: vi.fn(),
      onReconnect: vi.fn(),
      onSetPassword: vi.fn(),
    }),
  );
}

interface SettingsControlProps {
  onClick?: () => void;
  disabled?: boolean;
  onSubmit?: (event: { preventDefault: () => void }) => void;
  onChange?: (event: { target: { value: string } }) => void;
}
/** Depth-first search of an element tree's props for a `data-testid`. */
function findByTestId(node: ReactNode, testId: string): SettingsControlProps | null {
  if (Array.isArray(node)) {
    for (const child of node as ReactNode[]) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, ReactNode> & SettingsControlProps;
  if (props["data-testid"] === testId) return props;
  for (const [key, value] of Object.entries(props)) {
    if (key === "onClick") continue;
    const found = findByTestId(value, testId);
    if (found) return found;
  }
  return null;
}

describe("linked accounts", () => {
  it("disables the only method's Unlink and offers both password entry points", () => {
    const html = linkedRows([link]);
    expect(text(html)).toContain("@joe");
    expect(text(html)).toContain("acme");
    expect(text(html)).toContain("This is your only way to sign in.");
    expect(text(html)).toContain("set a password");
    expect(html).toContain('data-testid="linked-accounts-set-password"');
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="linked-account-unlink-gitlab:instance"/,
    );
  });

  it("uses shared row alignment and one dot per metadata separator", () => {
    const html = linkedRows([link]);
    expect(html).toMatch(
      /data-testid="linked-account-password"><div class="flex items-center gap-3"/u,
    );
    expect(html).toMatch(
      /data-testid="linked-account-gitlab:instance"><div class="flex items-center gap-3"/u,
    );
    expect(html.match(/aria-hidden="true">·<\/span>/gu)).toHaveLength(2);
    expect(html).not.toContain("· self-hosted GitLab");
    expect(html).not.toContain("· acme");
    expect(html).not.toContain("gap-x-2");
  });

  it("keeps Set password reachable with multiple linked providers", () => {
    const html = linkedRows([
      { ...link, canUnlink: true },
      {
        ...link,
        providerId: "github",
        kind: "github",
        displayName: "GitHub",
        host: null,
        orgSlug: null,
        canUnlink: true,
      },
    ]);
    expect(html).toContain('data-testid="linked-accounts-set-password"');
    expect(text(html)).not.toContain("This is your only way to sign in.");
    expect(html).not.toContain('disabled=""');
  });

  it("shows removed providers with Unlink and no Link control", () => {
    const html = linkedRows([{ ...link, configured: false, canUnlink: true }], true);
    expect(text(html)).toContain("Provider removed");
    expect(html).toContain('data-testid="linked-account-unlink-gitlab:instance"');
    expect(html).not.toContain('data-testid="linked-account-link-gitlab:instance"');
    expect(html).not.toContain('data-testid="linked-accounts-set-password"');
  });

  it("offers Reconnect only for a linked, configured GitHub row and calls onReconnect", () => {
    const github: LinkedAccountView = {
      ...link,
      providerId: "github",
      kind: "github",
      displayName: "GitHub",
      host: "github.com",
      orgSlug: null,
      canUnlink: true,
      canReconnect: true,
    };
    const rows = [
      github,
      { ...link, canUnlink: true },
      { ...github, providerId: "github-unlinked", link: null, canLink: true, canReconnect: false },
    ];
    const html = linkedRows(rows, true);
    expect(html.match(/data-testid="linked-account-reconnect-[^"]*"/gu)).toEqual([
      'data-testid="linked-account-reconnect-github"',
    ]);
    expect(html).toMatch(
      /<span class="flex shrink-0 gap-2"><button[^>]*class="btn btn-ghost"[^>]*data-testid="linked-account-reconnect-github"/u,
    );
    const onReconnect = vi.fn();
    const tree = LinkedAccountsView({
      accounts: rows,
      hasPassword: true,
      pendingProvider: null,
      onLink: vi.fn(),
      onUnlink: vi.fn(),
      onReconnect,
      onSetPassword: vi.fn(),
    });
    findByTestId(tree, "linked-account-reconnect-github")?.onClick?.();
    expect(onReconnect).toHaveBeenCalledWith("github");
    const pending = renderToStaticMarkup(
      createElement(LinkedAccountsView, {
        accounts: rows,
        hasPassword: true,
        pendingProvider: "reconnect:github",
        onLink: vi.fn(),
        onUnlink: vi.fn(),
        onReconnect,
        onSetPassword: vi.fn(),
      }),
    );
    expect(pending).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="linked-account-reconnect-github"/u,
    );
    expect(pending).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="linked-account-unlink-github"/u,
    );
  });

  it("sets a twelve-character minimum without named password inputs", () => {
    const html = renderToStaticMarkup(
      createElement(SetPasswordView, {
        email: "joe@acme.dev",
        pending: false,
        onSubmit: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
    expect(text(html)).toContain("joe@acme.dev");
    expect(html.match(/minLength="12"/g)).toHaveLength(2);
    expect(html).toContain('autoComplete="new-password"');
    expect(html).not.toMatch(/<input[^>]*name=/);
    expect(linkedAccountErrorMessage("SESSION_NOT_FRESH")).toBe(
      "Sign in again to unlink this account.",
    );
    expect(linkedAccountErrorMessage("linked_account_not_found", "github")).toBe(
      "github is not linked to your account.",
    );
    expect(linkedAccountErrorMessage("invalid_session")).toBe(
      "Your session is no longer valid. Sign in again.",
    );
    expect(linkedAccountErrorMessage("untrusted-description")).not.toContain(
      "untrusted-description",
    );
  });
});

it("shows GitLab instance configuration without project-grant controls", () => {
  const html = renderToStaticMarkup(
    createElement(GitlabInstanceDetailView, {
      integration: {
        id: "instance",
        provider: "gitlab_instance",
        host: "git.acme.internal",
        applicationId: "app-id",
        secretLast4: "3f9c",
        readOnly: false,
        status: "connected",
        selectedProjectCount: 0,
        totalProjectCount: 3,
        accessRevision: 0,
      },
      pending: false,
      onRemove: vi.fn(),
    }),
  );
  expect(text(html)).toContain("Configured");
  expect(text(html)).toContain("Sign-in only");
  expect(text(html)).toContain("••••3f9c");
  expect(text(html)).not.toContain("All projects");
  expect(html).toContain('data-testid="settings-gitlab-instance-remove"');
  expect(gitlabInstanceErrorMessage("private_host_not_allowed")).toContain("Private GitLab hosts");
  expect(gitlabInstanceErrorMessage("secret-provider-description")).not.toContain(
    "secret-provider-description",
  );
});

it("gives chip columns content width and preserves GitLab secret suffixes", () => {
  const integration: GitlabInstanceIntegrationView = {
    id: "long-id",
    provider: "gitlab_instance",
    host: "gitlab.gnome.org",
    applicationId: `a41b9e07${"b".repeat(52)}c2d1`,
    secretLast4: "3f9c",
    readOnly: false,
    status: "connected",
    selectedProjectCount: 0,
    totalProjectCount: 2,
    accessRevision: 0,
  };
  const html = renderToStaticMarkup(
    createElement(AccountIntegrationListView, {
      integrations: [integration],
      isLoading: false,
      canManage: true,
      onManage: vi.fn(),
      onAddMcp: vi.fn(),
      onConnectSlack: vi.fn(),
      onAddGitlabInstance: vi.fn(),
    }),
  );
  expect(html.match(/<th[^>]*class="[^"]*w-px whitespace-nowrap/gu)).toHaveLength(2);
  expect(html.match(/<td[^>]*class="[^"]*w-px whitespace-nowrap/gu)).toHaveLength(2);
  expect(html).toContain("w-full max-w-0");
  expect(text(html)).toContain("OAuth app a41b9e07…c2d1");
  expect(text(html)).toContain("secret ••••3f9c");
  expect(html).toContain(`title="${integration.applicationId}"`);
  expect(html).toContain(
    '<span class="hidden sm:inline">GitLab instance · </span>gitlab.gnome.org',
  );
});

const githubApp: GithubAppIntegrationView = {
  id: "gh-row",
  provider: "github_app",
  status: "connected",
  installationId: "42",
  targetLogin: "acme-inc",
  targetType: "Organization",
  repositorySelection: "selected",
  repoCount: 12,
  suspendedAt: null,
  coverageSyncedAt: "2026-10-19T09:00:00.000Z",
  boundBy: "joe",
  settingsUrl: "https://github.com/organizations/acme-inc/settings/installations/42",
  accessMode: "all_projects",
  selectedProjectIds: [],
  repositories: ["acme-inc/api", "acme-inc/web"],
  selectedProjectCount: 0,
  totalProjectCount: 5,
  accessRevision: 0,
};

function plain(html: string): string {
  return text(html)
    .replace(/&#x27;/gu, "'")
    .replace(/&gt;/gu, ">")
    .replace(/&amp;/gu, "&");
}

function githubAppDetail(overrides: Partial<GithubAppIntegrationView>): string {
  const integration = { ...githubApp, ...overrides };
  return renderToStaticMarkup(
    createElement(GithubAppDetailView, {
      integration,
      projects: [{ id: "p1", slug: "web" }],
      now: new Date("2026-10-19T10:00:00.000Z"),
      actions: {
        accessSource: {
          read: () => ({
            accessMode: integration.accessMode,
            grantedProjectIds: integration.selectedProjectIds,
            accessRevision: integration.accessRevision,
          }),
          refresh: vi.fn(() => Promise.resolve()),
        },
        previewAccess: vi.fn(),
        saveAccess: vi.fn(),
        refreshCoverage: vi.fn(),
        remove: vi.fn(),
      },
    }),
  );
}

describe("GitHub App integration", () => {
  it("renders the list row, add menu entry and GitHub App status copy", () => {
    const html = renderToStaticMarkup(
      createElement(AccountIntegrationListView, {
        integrations: [
          {
            ...githubApp,
            missingCapabilities: { events: ["check_suite", "create"], permissions: [] },
            appPermissionsUrl:
              "https://github.com/organizations/acme-inc/settings/apps/unc-app/permissions",
          },
          {
            ...githubApp,
            id: "gh-user",
            targetLogin: "alice",
            targetType: "User",
            repositorySelection: "all",
            repoCount: 40,
            boundBy: null,
            status: "suspended",
            accessMode: "selected_projects",
            selectedProjectCount: 2,
          },
        ],
        isLoading: false,
        canManage: true,
        onManage: vi.fn(),
        onAddMcp: vi.fn(),
        onConnectSlack: vi.fn(),
        onAddGithubApp: vi.fn(),
        onAddGitlabInstance: vi.fn(),
      }),
    );
    expect(html).toContain('<span class="hidden sm:inline">GitHub App · </span>acme-inc (org)');
    expect(html).toContain('<span class="hidden sm:inline">GitHub App · </span>alice (user)');
    expect(text(html)).toContain("12 selected repositories·bound by joe");
    // The warning is its own wrapping line under the repository line: inline
    // it inherited the cell's nowrap and painted over the Health and Project
    // access columns, and split "· bound by" off onto an orphaned line.
    expect(html).toMatch(
      /bound by joe<\/span><\/span><span class="[^"]*whitespace-normal[^"]*" role="status" data-testid="settings-github-app-capability-warning">Your GitHub App is missing events check_suite, create\./u,
    );
    // It says where: the App's own Permissions & events page, then the
    // installation, where the owner accepts the new permissions.
    expect(plain(html)).toContain(
      "Your GitHub App is missing events check_suite, create. Add them under the App's Permissions & events, then accept the new permissions on the installation.",
    );
    expect(html).toContain(
      'href="https://github.com/organizations/acme-inc/settings/apps/unc-app/permissions"',
    );
    expect(html).toContain(`href="${githubApp.settingsUrl}"`);
    expect(text(html)).toContain("All repositories (40)");
    expect(text(html)).not.toContain("bound by null");
    expect(text(html)).toContain("Active");
    expect(text(html)).toContain("Suspended");
    expect(text(html)).toContain("All projects");
    expect(text(html)).toContain("2 of 5 projects");
    expect(html).toContain('aria-label="Manage GitHub App acme-inc"');
    expect(integrationStatusPresentation("connected", "github_app").label).toBe("Active");
    expect(integrationStatusPresentation("connected", "mcp").label).toBe("Connected");
    expect(integrationStatusPresentation("uninstalled", "github_app").reason).toBe(
      "Uninstalled on GitHub. Projects can't use it. Remove it, or install the App again.",
    );
    expect(integrationStatusPresentation("uninstalled", "slack").reason).toContain(
      "provider app was uninstalled",
    );
    expect(integrationStatusPresentation("sync_failed").label).toBe("Sync failed");
    expect(githubAppReturnMessage("installed", "acme-inc").message).toBe(
      "GitHub App installed on acme-inc.",
    );
    expect(githubAppReturnMessage("<script>", null).message).not.toContain("<script>");
  });

  it("renders the add menu in Slack, MCP, GitHub App, GitLab order", () => {
    // The menu content renders in a portal, so the order is read from the source tree.
    const tree = AccountIntegrationListView({
      integrations: [],
      isLoading: false,
      canManage: true,
      onManage: vi.fn(),
      onAddMcp: vi.fn(),
      onConnectSlack: vi.fn(),
      onAddGithubApp: vi.fn(),
      onAddGitlabInstance: vi.fn(),
    });
    const ids: string[] = [];
    const collect = (node: ReactNode): void => {
      if (Array.isArray(node)) {
        for (const child of node as ReactNode[]) collect(child);
        return;
      }
      if (!isValidElement(node)) return;
      const props = node.props as Record<string, ReactNode>;
      const id = props["data-testid"];
      if (typeof id === "string" && /^settings-(connect|add)-/u.test(id)) ids.push(id);
      for (const value of Object.values(props)) collect(value);
    };
    collect(tree);
    expect(ids).toEqual([
      "settings-add-integration",
      "settings-connect-slack",
      "settings-add-mcp",
      "settings-add-github-app",
      "settings-add-gitlab-instance",
    ]);
  });

  it("gives the link_reauth toast a finite duration with the Reconnect action", () => {
    const error = vi.spyOn(toast, "error").mockReturnValue(1);
    showGithubAppReturnToast("link_reauth", null, "acme");
    expect(GITHUB_APP_REAUTH_TOAST_MS).toBe(20_000);
    const [message, options] = error.mock.calls[0] ?? [];
    expect(message).toBe(githubAppReturnMessage("link_reauth", null).message);
    expect(options?.duration).toBe(GITHUB_APP_REAUTH_TOAST_MS);
    expect(options?.action).toMatchObject({ label: "Reconnect GitHub" });
    error.mockRestore();
  });

  it("renders the detail per state", () => {
    const active = githubAppDetail({});
    expect(plain(active)).toContain("acme-inc (organization)");
    expect(plain(active)).toContain("Selected repositories");
    expect(plain(active)).toContain("Last synced 1h ago");
    expect(plain(active)).toContain("Refresh coverage");
    expect(plain(active)).toContain("2 repositories");
    expect(active).toContain(
      'class="shrink-0 truncate px-2 py-1 font-mono text-13" title="acme-inc/api"',
    );
    expect(active).toContain("settings-col flex max-h-72 flex-col overflow-y-auto");
    expect(active).toContain('data-testid="settings-github-app-open"');
    expect(active).toContain('data-testid="settings-github_app-project-access"');
    expect(plain(active)).toContain(
      "Unbinds acme-inc from unc and deletes its project access. The App stays installed on GitHub",
    );

    const suspended = githubAppDetail({ status: "suspended" });
    expect(plain(suspended)).toContain("GitHub suspended this installation.");
    expect(plain(suspended)).toContain("Refresh details");
    expect(plain(suspended)).not.toContain("Refresh coverage");

    const failed = githubAppDetail({ status: "sync_failed", repositories: ["acme-inc/api"] });
    expect(plain(failed)).toContain(
      "The last sync failed. This installation covers no repositories until Refresh coverage succeeds.",
    );
    expect(plain(failed)).toContain("1 repository, not in use until a refresh succeeds");

    const empty = githubAppDetail({ repositories: [] });
    expect(plain(empty)).toContain("No repositories selected on GitHub");

    const uninstalled = githubAppDetail({ status: "uninstalled", repositories: [] });
    expect(plain(uninstalled)).toContain(
      "Uninstalled on GitHub. Projects can't use it. Remove it, or install the App again from Add integration > GitHub App.",
    );
    expect(uninstalled).not.toContain('data-testid="settings-github-app-open"');
    expect(uninstalled).not.toContain('data-testid="settings-github-app-repositories"');
    expect(uninstalled).not.toContain("project-access");
    expect(plain(uninstalled)).toContain(
      "Deletes this uninstalled installation and its project access from unc.",
    );
    expect(uninstalled).toContain('data-testid="settings-github-app-remove"');
  });
});

describe("Degraded status slot", () => {
  const blocked = {
    canRetry: true,
    failures: [
      {
        id: "cause-1",
        provider: "GitHub",
        workLabel: "CI checks",
        reason: "access refused",
        hint: null,
        blockedAt: null,
      },
    ],
  };
  const listRow = (status: GithubAppIntegrationView["status"]): string =>
    renderToStaticMarkup(
      createElement(AccountIntegrationListView, {
        integrations: [{ ...githubApp, status }],
        isLoading: false,
        canManage: true,
        renderFailureStatus: (integrationId, healthyChip) =>
          createElement(ExternalFailureStatus, { integrationId, healthy: healthyChip }),
        onManage: vi.fn(),
        onAddMcp: vi.fn(),
        onConnectSlack: vi.fn(),
      }),
    );
  const detailSlot: FailureStatusSlot = (healthyChip) =>
    createElement(ExternalFailureStatus, {
      integrationId: "gh-row",
      healthy: healthyChip,
      retry: true,
    });

  it("replaces the healthy list chip with Degraded and offers no Retry on the row", () => {
    expect(text(listRow("connected"))).toContain("Active");
    mocks.externalFailures = blocked;
    const html = listRow("connected");
    expect(html).toContain('<span class="chip attention">Degraded</span>');
    expect(text(html)).not.toContain("Active");
    expect(html).not.toContain(">Retry<");
    expect(html).toContain('title="GitHub · CI checks: access refused.');
  });

  it("lets attention and error statuses keep the chip over Degraded", () => {
    mocks.externalFailures = blocked;
    expect(text(listRow("unchecked"))).toContain("Degraded");
    for (const [status, label] of [
      ["suspended", "Suspended"],
      ["uninstalled", "Uninstalled"],
      ["sync_failed", "Sync failed"],
    ] as const) {
      const html = listRow(status);
      expect(text(html)).toContain(label);
      expect(html).not.toContain("external-failure-degraded");
    }
  });

  it("renders Degraded with a ghost Retry inside the GitHub App Health row", () => {
    mocks.externalFailures = blocked;
    const html = renderToStaticMarkup(
      createElement(GithubAppDetailView, {
        integration: githubApp,
        projects: [],
        now: new Date("2026-10-19T10:00:00.000Z"),
        failureStatus: detailSlot,
        actions: {
          accessSource: {
            read: () => ({
              accessMode: githubApp.accessMode,
              grantedProjectIds: githubApp.selectedProjectIds,
              accessRevision: githubApp.accessRevision,
            }),
            refresh: vi.fn(() => Promise.resolve()),
          },
          previewAccess: vi.fn(),
          saveAccess: vi.fn(),
          refreshCoverage: vi.fn(),
          remove: vi.fn(),
        },
      }),
    );
    expect(html).toMatch(
      /Health<\/[a-z]+>[^]*?<span class="chip attention">Degraded<\/span><button type="button" class="btn btn-ghost">(?:<svg\b[^>]*>(?:<(?!\/svg>)[^>]*>)*<\/svg>)?Retry<\/button>/u,
    );
    expect(html.indexOf("external-failure-degraded")).toBeGreaterThan(html.indexOf("Installation"));
    expect(text(html)).not.toContain("Active");
  });

  it("renders Degraded with Retry inside the GitLab bot Health row", () => {
    mocks.externalFailures = blocked;
    const html = renderToStaticMarkup(
      createElement(GitlabBotDetailView, {
        integration: {
          id: "bot-row",
          provider: "gitlab_bot",
          status: "connected",
          host: "gitlab.com",
          botUserId: "7",
          botLogin: "unc-bot",
          tokenKind: "group_access_token",
          tokenExpiresAt: null,
          tokenLast4: "abcd",
          coverageRefreshedAt: "2026-10-19T09:00:00.000Z",
          namespaces: [],
          accessMode: "all_projects",
          selectedProjectIds: [],
          selectedProjectCount: 0,
          totalProjectCount: 1,
          accessRevision: 0,
        },
        projects: [],
        now: new Date("2026-10-19T10:00:00.000Z"),
        failureStatus: detailSlot,
        actions: {
          accessSource: {
            read: () => ({
              accessMode: "all_projects" as const,
              grantedProjectIds: [],
              accessRevision: 0,
            }),
            refresh: vi.fn(() => Promise.resolve()),
          },
          previewAccess: vi.fn(),
          saveAccess: vi.fn(),
          refresh: vi.fn(),
          remove: vi.fn(),
        },
      }),
    );
    expect(html).toMatch(
      /Health<\/[a-z]+>[^]*?<span class="chip attention">Degraded<\/span><button type="button" class="btn btn-ghost">(?:<svg\b[^>]*>(?:<(?!\/svg>)[^>]*>)*<\/svg>)?Retry<\/button>/u,
    );
    expect(html.indexOf("external-failure-degraded")).toBeGreaterThan(html.indexOf("unc-bot"));
  });
});

describe("GitHub App capability warning", () => {
  it("builds the App permissions URL for org- and user-owned Apps", () => {
    expect(
      githubAppPermissionsUrl({ slug: "unc-app", ownerLogin: "acme", ownerType: "Organization" }),
    ).toBe("https://github.com/organizations/acme/settings/apps/unc-app/permissions");
    expect(
      githubAppPermissionsUrl({ slug: "unc-app", ownerLogin: "alice", ownerType: "User" }),
    ).toBe("https://github.com/settings/apps/unc-app/permissions");
    expect(
      githubAppPermissionsUrl({ slug: "unc-app", ownerLogin: null, ownerType: null }),
    ).toBeNull();
  });

  it("shows the warning as an attention callout in the detail, with both links", () => {
    const html = githubAppDetail({
      missingCapabilities: { events: ["check_suite"], permissions: ["checks:read"] },
      appPermissionsUrl: "https://github.com/settings/apps/unc-app/permissions",
    });
    expect(html).toContain('data-testid="settings-github-app-capability-callout"');
    expect(plain(html)).toContain(
      "Your GitHub App is missing events check_suite and permissions checks:read. Add them under the App's Permissions & events, then accept the new permissions on the installation.",
    );
    expect(html).toContain('href="https://github.com/settings/apps/unc-app/permissions"');
    expect(html.indexOf("settings-github-app-capability-callout")).toBeLessThan(
      html.indexOf("Installation"),
    );
  });

  it("names the App page without a link while its owner is unknown, and hides when nothing is missing", () => {
    const unknown = githubAppDetail({
      missingCapabilities: { events: [], permissions: ["checks:read"] },
      appPermissionsUrl: null,
    });
    expect(unknown).not.toContain("settings-github-app-permissions-link");
    expect(unknown).toContain('data-testid="settings-github-app-installation-link"');
    expect(plain(unknown)).toContain("under the App's Permissions & events, then accept");
    expect(githubAppDetail({ missingCapabilities: { events: [], permissions: [] } })).not.toContain(
      "settings-github-app-capability-callout",
    );
    expect(
      githubAppDetail({
        status: "uninstalled",
        missingCapabilities: { events: ["push"], permissions: [] },
      }),
    ).not.toContain("settings-github-app-capability-callout");
  });
});

describe("GitHub App creation visibility", () => {
  it.each([true, false])("renders both choices with public=%s", (isPublic) => {
    const html = renderToStaticMarkup(
      createElement(GithubAppVisibility, { owner: "acme", isPublic, onChange: vi.fn() }),
    );
    expect(text(html)).toContain("Only acme");
    expect(text(html)).toContain("Any GitHub account");
    const privateHint = "Only this account can install the App and sign in with it.";
    const publicHint =
      "Needed for more than one organization. unc ignores installations no admin has bound.";
    expect(text(html)).toContain(isPublic ? publicHint : privateHint);
    expect(text(html)).not.toContain(isPublic ? privateHint : publicHint);
    expect(html).toMatch(
      isPublic
        ? /aria-pressed="true"[^>]*>Any GitHub account</
        : /aria-pressed="true"[^>]*>Only acme</,
    );
  });

  it("renders the settings creation choices with a public default", () => {
    const html = renderToStaticMarkup(createElement(InstanceGithubAppSettings));
    expect(text(html)).toContain("Who can install");
    expect(html).toMatch(/aria-pressed="true"[^>]*>Any GitHub account</);
    expect(text(html)).toContain(
      "An installation does nothing until an organization admin connects it in Integrations.",
    );
    expect(html).not.toContain("<fieldset");
  });

  it("renders the onboarding visibility choice as a segmented control", () => {
    const html = renderToStaticMarkup(
      createElement(GithubAppVisibility, { owner: "acme", isPublic: true, onChange: vi.fn() }),
    );
    expect(html).toContain('<span class="text-14">Who can install</span>');
    expect(html).toContain('data-testid="github-app-visibility-choice"');
    expect(html).not.toContain('type="radio"');
    expect(html).not.toContain("<fieldset");
  });

  it("interprets missing creation visibility on a cached stored App as private", () => {
    mocks.appConfigured = true;
    mocks.omitCreatedPublic = true;
    const html = renderToStaticMarkup(createElement(InstanceGithubAppSettings));
    expect(text(html)).toContain("Created as private (owner only)");
  });

  it.each([true, false])("labels stored creation public=%s", (isPublic) => {
    mocks.appConfigured = true;
    mocks.createdPublic = isPublic;
    const html = renderToStaticMarkup(createElement(InstanceGithubAppSettings));
    expect(text(html)).toContain(
      isPublic ? "Created as public" : "Created as private (owner only)",
    );
    expect(text(html)).toContain("Visibility can be changed in the App&#x27;s settings on GitHub.");
  });

  it.each([false, true])("hides visibility for env Apps with omitted field=%s", (omit) => {
    mocks.appConfigured = true;
    mocks.appSource = "env";
    mocks.omitCreatedPublic = omit;
    const html = renderToStaticMarkup(createElement(InstanceGithubAppSettings));
    expect(html).not.toContain('data-testid="github-app-visibility"');
    expect(text(html)).not.toContain("Created as");
  });

  it.each([
    { source: "db" as const, isPublic: false, hint: true },
    { source: "db" as const, isPublic: true, hint: false },
    { source: "env" as const, isPublic: false, hint: false },
  ])("shows install guidance for source=$source public=$isPublic", ({ source, isPublic, hint }) => {
    mocks.appConfigured = true;
    mocks.appSource = source;
    mocks.createdPublic = isPublic;
    const settings = renderToStaticMarkup(
      createElement(GithubAppInstallSubview, {
        accountId: "account",
        accountSlug: "account",
        onDone: vi.fn(),
      }),
    );
    const onboarding = renderToStaticMarkup(
      createElement(
        OnboardingGit,
        gitProps({
          accountId: "account",
          sources: { github: true, gitlab: false, pat: false },
          outcome: null,
          save: vi.fn().mockResolvedValue(true),
          refresh: vi.fn(),
        }),
      ),
    );
    // Connect existing sits in the actions row, ahead of Cancel and the submit.
    const actions = settings.slice(
      settings.search(/<div class="mt-4 flex flex-row[^"]*justify-between/),
    );
    expect(actions.length).toBeLessThan(settings.length);
    const connect = actions.indexOf('data-testid="settings-github-app-connect-existing"');
    expect(connect).toBeGreaterThan(-1);
    expect(connect).toBeLessThan(actions.indexOf(">Cancel<"));
    expect(connect).toBeLessThan(
      actions.indexOf('data-testid="settings-github-app-install-submit"'),
    );
    for (const html of [settings, onboarding]) {
      expect(html.includes('data-testid="github-app-private-install-hint"')).toBe(hint);
      if (hint)
        expect(text(html)).toContain(
          "This App was created as private, so GitHub only allows installing it on acme unless it was made public on GitHub.",
        );
    }
  });
});

describe("onboarding Git panels", () => {
  function panel(outcome: Parameters<typeof OnboardingGit>[0]["outcome"] = null) {
    return renderToStaticMarkup(
      createElement(
        OnboardingGit,
        gitProps({
          accountId: "account",
          sources: { github: true, gitlab: false, pat: false },
          outcome,
          save: vi.fn().mockResolvedValue(true),
          refresh: vi.fn().mockResolvedValue(undefined),
        }),
      ),
    );
  }
  it("renders owner segments, a checklist and only the first incomplete action", () => {
    const html = panel();
    expect(text(html)).toContain("Create the App under");
    expect(html).toMatch(/aria-pressed="true"[^>]*>My GitHub account</);
    expect(html).not.toContain('type="radio"');
    expect(html).not.toContain('aria-label="GitHub organization"');
    expect(text(html)).toContain("Who can install");
    expect(html).toMatch(/aria-pressed="true"[^>]*>Any GitHub account</);
    expect(text(html)).toContain("Org owners only.");
    expect(html).not.toContain("GITHUB_APP_");
    expect(html).toContain("max-sm:flex-col");
    expect(text(html)).toContain("Link your GitHub account");
    expect(text(html)).toContain("Install on GitHub");
    expect(html).not.toContain("Link GitHub account</button>");
    expect(html).not.toContain("Install on GitHub</button>");
    expect(html.indexOf("Pick the account and the repositories agents may use.")).toBeLessThan(
      html.indexOf("Create GitHub App</button>"),
    );
    expect(html).toMatch(
      /<button[^>]*>(?:<svg\b[^>]*>(?:<(?!\/svg>)[^>]*>)*<\/svg>)?Continue<\/button>/,
    );
  });
  it("disables an unconfigured GitHub App without a usable public origin", () => {
    mocks.publicOrigin = null;
    const html = panel();
    expect(html).toContain('data-testid="onboarding-github-needs-origin"');
    expect(html).toMatch(
      /aria-label="GitHub App"[^>]*data-disabled=""|data-disabled=""[^>]*aria-label="GitHub App"/,
    );
    expect(text(html)).not.toContain("Create the App under");
    expect(html).not.toContain("Create GitHub App");
  });
  it("keeps a configured GitHub App available without a usable public origin", () => {
    mocks.publicOrigin = null;
    mocks.appConfigured = true;
    const html = panel();
    expect(html).not.toContain('data-testid="onboarding-github-needs-origin"');
    expect(text(html)).toContain("GitHub App configured.");
  });
  it.each([true, false])(
    "displays creation visibility public=%s after success and remount",
    (isPublic) => {
      mocks.appConfigured = true;
      mocks.createdPublic = isPublic;
      for (const outcome of [{ step: "create" as const, code: "created" as const }, null]) {
        const html = panel(outcome);
        expect(text(html)).toContain(
          isPublic ? "Created as public" : "Created as private (owner only)",
        );
        expect(text(html)).toContain(
          "Visibility can be changed in the App&#x27;s settings on GitHub.",
        );
        expect(html).toContain('data-testid="onboarding-github-created-visibility"');
        if (outcome) expect(text(html)).toContain("GitHub App created.");
      }
    },
  );
  it.each([false, true])(
    "hides creation visibility for configured env Apps with omitted field=%s",
    (omit) => {
      mocks.appConfigured = true;
      mocks.appSource = "env";
      mocks.omitCreatedPublic = omit;
      const html = panel();
      expect(html).not.toContain('data-testid="onboarding-github-created-visibility"');
      expect(text(html)).not.toContain("Created as");
      expect(text(html)).not.toContain("Visibility can be changed");
    },
  );
  it("defaults a cached stored onboarding App's missing visibility to private", () => {
    mocks.appConfigured = true;
    mocks.omitCreatedPublic = true;
    expect(text(panel())).toContain("Created as private (owner only)");
  });
  it("keeps completed Create visible and places reauthorization inline at Link", () => {
    mocks.appConfigured = true;
    mocks.githubLinked = true;
    const html = panel({ step: "link", code: "link_reauth" });
    expect(text(html)).toContain("Create App");
    expect(text(html)).not.toContain("Create the App under");
    expect(text(html)).toContain("Reconnect GitHub");
    expect(html.indexOf("Connect existing installation</button>")).toBeLessThan(
      html.indexOf("Reconnect GitHub</button>"),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("text-destructive");
    expect(html).not.toContain("Install on GitHub</button>");
    expect(html).not.toContain("Add integration");
  });
  it.each([
    ["create_expired", "This GitHub request expired. Create the App again."],
    [
      "install_expired",
      "This install request expired or was already used. Install on GitHub again.",
    ],
  ])(
    "renders %s as display-only guidance without clearing Link reauthorization",
    (notice, copy) => {
      mocks.appConfigured = notice === "install_expired";
      mocks.githubLinked = true;
      mocks.params.set("githubNotice", notice);
      const html = panel({ step: "link", code: "link_reauth" });
      expect(html).toContain(copy);
      expect(html).toContain('role="alert"');
      expect(html).toContain("text-destructive");
      if (notice === "install_expired") expect(text(html)).toContain("Reconnect GitHub");
      expect(html).not.toContain("Install on GitHub</button>");
    },
  );
  it("hides create expiry guidance when the App is configured", () => {
    mocks.appConfigured = true;
    mocks.params.set("githubNotice", "create_expired");
    const html = panel();
    expect(text(html)).toContain("GitHub App configured.");
    expect(text(html)).not.toContain("Create GitHub App");
    expect(text(html)).not.toContain("This GitHub request expired.");
    expect(html).not.toContain('role="alert"');
  });
  it("shows create expiry guidance in the checklist before the available Create action", () => {
    mocks.params.set("githubNotice", "create_expired");
    const html = panel();
    expect(html).toMatch(
      /<button[^>]*>(?:<svg\b[^>]*>(?:<(?!\/svg>)[^>]*>)*<\/svg>)?Create GitHub App<\/button>/,
    );
    expect(html).toContain(
      '<p role="alert" class="mt-2 text-13 text-destructive">This GitHub request expired. Create the App again.</p>',
    );
    expect(html.indexOf("Create GitHub App")).toBeGreaterThan(
      html.indexOf("This GitHub request expired."),
    );
  });
  it.each(["create_expired", "install_expired"])(
    "hides %s guidance when the App is installed",
    (notice) => {
      mocks.appConfigured = true;
      mocks.githubLinked = true;
      mocks.inventory = [
        {
          id: "app",
          provider: "github_app",
          status: "connected",
          githubApp: { targetLogin: "acme", repositorySelection: "all" },
        },
      ];
      mocks.params.set("githubNotice", notice);
      mocks.coverage = { kind: "github_app", integrationId: "app", label: "App" };
      const html = panel();
      expect(text(html)).toContain("Installed on acme · All repositories");
      expect(text(html)).not.toContain("Install on GitHub");
      expect(text(html)).not.toContain("expired");
      expect(html).not.toContain('role="alert"');
    },
  );
  it("shows install expiry guidance in the checklist before the available Install action", () => {
    mocks.appConfigured = true;
    mocks.githubLinked = true;
    mocks.params.set("githubNotice", "install_expired");
    const html = panel();
    expect(html).toMatch(
      /<button[^>]*>(?:<svg\b[^>]*>(?:<(?!\/svg>)[^>]*>)*<\/svg>)?Install on GitHub<\/button>/,
    );
    expect(html).not.toMatch(
      /<button[^>]*disabled=""[^>]*>(?:<svg\b[^>]*>(?:<(?!\/svg>)[^>]*>)*<\/svg>)?Install on GitHub/,
    );
    expect(html).toContain(
      '<p role="alert" class="mt-2 text-13 text-destructive">This install request expired or was already used. Install on GitHub again.</p>',
    );
    expect(html.indexOf("Install on GitHub</button>")).toBeGreaterThan(
      html.indexOf("This install request expired"),
    );
  });
  it("shows expiry guidance instead of an earlier approval notice without accepting arbitrary URL outcomes", () => {
    mocks.appConfigured = true;
    mocks.githubLinked = true;
    const outcome = { step: "install", code: "install_requested" } as const;
    mocks.params.set("githubNotice", "install_expired");
    expect(text(panel(outcome))).toContain("This install request expired or was already used.");
    expect(text(panel(outcome))).not.toContain("Waiting for the organization owners");
    for (const value of ["created", "linked", "installed", "link_reauth", "invalid_state"]) {
      mocks.params.set("githubNotice", value);
      const html = panel(outcome);
      expect(text(html)).not.toContain("This install request expired");
      expect(text(html)).toContain("Waiting for the organization owners");
    }
  });
  it("renders generic approval guidance and the approved action label", () => {
    mocks.appConfigured = true;
    mocks.githubLinked = true;
    const html = panel({ step: "install", code: "install_requested" });
    expect(text(html)).toContain(
      "Waiting for the organization owners to approve the installation.",
    );
    expect(text(html)).toContain("Continue on GitHub");
    expect(text(html)).toContain(
      "After the owners approve, open GitHub again to finish the install.",
    );
    expect(onboardingGithubMessage({ step: "install", code: "invalid_state" })).toContain(
      "Install on GitHub again.",
    );
  });
  it("shows loading inside the panel and an all-repository installation summary", () => {
    mocks.appLoading = true;
    expect(text(panel())).toContain("Loading");
    mocks.appLoading = false;
    mocks.inventory = [
      {
        id: "app",
        provider: "github_app",
        status: "connected",
        githubApp: { targetLogin: "acme", repositorySelection: "all" },
      },
    ];
    mocks.coverage = { kind: "github_app", integrationId: "app", label: "App" };
    const html = panel();
    expect(text(html)).toContain("Installed on acme · All repositories");
    expect(text(html)).not.toContain("Create App");
    expect(text(html)).not.toContain("Install on another owner");
  });
  it("uses equal-size icons and renders the PAT token field", () => {
    const html = renderToStaticMarkup(
      createElement(
        OnboardingGit,
        gitProps({
          accountId: "account",
          sources: { github: false, gitlab: false, pat: true },
          outcome: null,
          save: vi.fn().mockResolvedValue(true),
          refresh: vi.fn(),
        }),
      ),
    );
    expect(html.match(/size-6 shrink-0/g)).toHaveLength(3);
    expect(html).not.toMatch(/>(GH|GL|PAT)</);
    expect(html).toContain('data-testid="onboarding-token"');
  });
  it("reuses singular repository summaries and shows add-bot for uncovered repositories", () => {
    mocks.inventory = [
      {
        id: "app",
        provider: "github_app",
        status: "connected",
        githubApp: { targetLogin: "acme", repositorySelection: "selected", repoCount: 1 },
      },
    ];
    mocks.coverage = { kind: "github_app", integrationId: "app", label: "App" };
    expect(text(panel())).toContain("1 selected repository");
    expect(text(panel())).not.toContain("1 selected repositories");
    expect(panel()).toContain("size-7 shrink-0");
    mocks.inventory = [
      {
        id: "bot",
        accessMode: "all_projects",
        provider: "gitlab_bot",
        status: "connected",
        gitlabBot: { botLogin: "unc-bot", host: "gitlab.com", namespaces: [] },
      },
    ];
    const html = renderToStaticMarkup(
      createElement(
        OnboardingGit,
        gitProps({
          accountId: "account",
          sources: { github: false, gitlab: true, pat: false },
          initialDraft: { ...EMPTY_ONBOARDING_DRAFT, repoUrl: "https://gitlab.com/acme/repo" },
          outcome: null,
          save: vi.fn().mockResolvedValue(true),
          refresh: vi.fn(),
        }),
      ),
    );
    expect(text(html)).toContain("Your bot doesn&#x27;t cover this repository yet.");
    expect(html).toContain('data-testid="settings-gitlab-bot-form"');
    expect(html).toContain('data-testid="settings-gitlab-bot-requirements"');
    expect(text(html)).toContain("Scopes: api, write_repository.");
    expect(text(html)).toContain("Select the api and write_repository scopes");
    mocks.coverage = { kind: "gitlab_bot", integrationId: "bot", label: "GitLab bot" };
    const covered = renderToStaticMarkup(
      createElement(
        OnboardingGit,
        gitProps({
          sources: { github: false, gitlab: true, pat: false },
          initialDraft: { ...EMPTY_ONBOARDING_DRAFT, repoUrl: "https://gitlab.com/acme/repo" },
        }),
      ),
    );
    expect(text(covered)).toContain("Covered by @unc-bot");
    expect(covered).not.toContain('data-testid="settings-gitlab-bot-form"');
  });
});

it.each([
  [["acme"], "Must be under acme."],
  [["acme", "platform/api"], "Must be under acme or platform/api."],
  [["a", "b", "c"], "Must be under a, b or c."],
  [["a", "b", "c", "d"], "Must be under a, b, c or d."],
])("places the full GitLab hint under the URL label for %j", (paths, hint) => {
  mocks.inventory = [
    {
      id: "bot",
      accessMode: "all_projects",
      provider: "gitlab_bot",
      status: "connected",
      gitlabBot: {
        botLogin: "unc-bot",
        host: "gitlab.com",
        namespaces: paths.map((path) => ({ kind: "group", path, accessLevel: 30 })),
      },
    },
  ];
  const html = renderToStaticMarkup(
    createElement(
      OnboardingGit,
      gitProps({
        sources: { github: false, gitlab: true, pat: false },
        initialDraft: { ...EMPTY_ONBOARDING_DRAFT, repoUrl: "https://outside.example/team/repo" },
      }),
    ),
  );
  expect(text(html)).toContain(hint);
  expect(html.indexOf(hint)).toBeLessThan(html.indexOf('id="onboarding-repo-url"'));
  expect(html.indexOf("outside the selected bot")).toBeLessThan(html.indexOf('id="git-github"'));
});

it("returns all top-level pushable paths while keeping subtitle abbreviation", () => {
  const namespaces = [
    { kind: "group" as const, path: "a", accessLevel: 30 },
    { kind: "group" as const, path: "a/sub", accessLevel: 40 },
    { kind: "project" as const, path: "a/repo", projectId: "1", accessLevel: 30 },
    { kind: "group" as const, path: "b", accessLevel: 40 },
    { kind: "project" as const, path: "c/repo", projectId: "2", accessLevel: 30 },
    { kind: "group" as const, path: "read-only", accessLevel: 20 },
  ];
  expect(gitlabBotPushablePaths(namespaces)).toEqual(["a", "b", "c/repo"]);
  expect(gitlabBotSubtitle({ host: "gitlab.com", namespaces })).toBe("gitlab.com · a, b +1");
  expect(gitlabBotPushablePaths([])).toEqual([]);
  expect(gitlabBotSubtitle({ host: "gitlab.com", namespaces: [] })).toBe(
    "gitlab.com · no namespaces it can push to",
  );
});

it("keeps the settings repository URL row free of onboarding description and alignment", () => {
  const row = RepoUrlRow({
    id: "project-attach-repo-url",
    testId: "project-repo-attach-url",
    value: "https://gitlab.com/acme/repo",
    onChange: vi.fn(),
    disabled: false,
  });
  const html = renderToStaticMarkup(row);
  expect(html).toContain('for="project-attach-repo-url"');
  expect(html).toContain('data-testid="project-repo-attach-url"');
  expect(html).not.toContain("shead-desc");
  expect(html).not.toContain("sm:items-start");
});

describe("GitHub App manifest callback copy", () => {
  it.each([
    [
      "invalid_state",
      "The GitHub round trip expired or started in another session. Start again from GitHub App settings.",
    ],
    ["forbidden", "Only an instance admin can create the GitHub App."],
    ["env_override", "The GitHub App comes from environment variables; nothing was stored."],
    [
      "already_configured",
      "A GitHub App is already configured. Remove it before creating another.",
    ],
    [
      "github_exchange_failed",
      "GitHub did not hand over the App credentials. The App may exist on GitHub; delete it there and try again.",
    ],
    ["provider supplied text", "Creating the GitHub App failed."],
    ["toString", "Creating the GitHub App failed."],
  ])("maps %s to fixed callback copy", (code, message) => {
    expect(githubAppManifestErrorMessage(code)).toBe(message);
  });
});

describe("Connect existing installation view", () => {
  it("shows the target organization and linked identity step", () => {
    mocks.appConfigured = true;
    const html = text(
      renderToStaticMarkup(
        createElement(GithubAppConnectSubview, {
          accountId: "a",
          accountSlug: "confirmed-org",
          installationHint: "42",
          onDone: () => undefined,
        }),
      ),
    );
    expect(html).toContain("Installed on GitHub. Choose the unc organization to connect it to.");
    expect(html).toContain("confirmed-org");
    expect(html).toContain("Link GitHub");
  });

  it("keeps Cancel in settings but hides it in the onboarding chooser; Retry precedes Link", () => {
    mocks.appConfigured = true;
    const settings = renderToStaticMarkup(
      createElement(GithubAppConnectSubview, { accountId: "a", onDone: vi.fn() }),
    );
    expect(settings).toContain("Cancel</button>");
    mocks.params.set("githubApp", "connect");
    const onboarding = renderToStaticMarkup(
      createElement(
        OnboardingGit,
        gitProps({
          accountId: "a",
          sources: { github: true, gitlab: false, pat: false },
          outcome: null,
          save: vi.fn().mockResolvedValue(true),
          refresh: vi.fn(),
        }),
      ),
    );
    expect(onboarding).not.toContain("Cancel</button>");
    expect(onboarding.indexOf("Retry</button>")).toBeGreaterThan(-1);
    expect(onboarding.indexOf("Link GitHub</button>")).toBeGreaterThan(
      onboarding.indexOf("Retry</button>"),
    );
  });

  it("clears the callback when the GitHub card switches off", () => {
    mocks.appConfigured = true;
    mocks.params = new URLSearchParams("githubApp=connect&installationId=42&linkError=1&keep=1");
    const save = vi.fn().mockResolvedValue(true);
    let tree: ReactNode = null;
    function Capture() {
      tree = OnboardingGit(
        gitProps({
          accountId: "a",
          sources: { github: true, gitlab: false, pat: false },
          outcome: null,
          save,
          refresh: vi.fn(),
        }),
      );
      return null;
    }
    renderToStaticMarkup(createElement(Capture));
    const toggle = jsxNodes<{
      children?: ReactNode;
      id?: string;
      onCheckedChange?: (value: boolean) => void;
    }>(tree).find((n) => n.props.id === "git-github");
    toggle?.props.onCheckedChange?.(false);
    expect(mocks.replace).toHaveBeenCalledWith("/onboarding?keep=1");
    expect(save).toHaveBeenCalledWith(
      {
        sources: { github: false, gitlab: false, pat: false },
        draft: {
          repoUrl: "https://github.com/acme/repo",
          slug: "repo",
          source: "pat",
          integrationId: "",
        },
      },
      1,
    );
  });

  it("preselects a visible hint and labels installations bound elsewhere", () => {
    mocks.appConfigured = true;
    mocks.githubLinked = true;
    const html = renderToStaticMarkup(
      createElement(GithubAppConnectSubview, {
        accountId: "a",
        installationHint: "42",
        onDone: () => undefined,
      }),
    );
    expect(html).toMatch(/checked=""[^>]*value="42"|value="42"[^>]*checked=""/);
    expect(text(html)).toContain("acme Organization");
    expect(text(html)).toContain("personal User");
    // The disabled choice stands under its name, described by the reason in its tooltip.
    const reason = /role="group"[^>]*aria-label="personal User"[^>]*/.exec(html)?.[0];
    const id = /aria-describedby="([^"]+)"/.exec(reason ?? "")?.[1];
    expect(html).toMatch(
      new RegExp(`id="${id ?? "missing"}"[^>]*class="sr-only"[^>]*>Bound to another organization<`),
    );
    expect(html).not.toMatch(/role="group"[^>]*aria-label="acme Organization"/);
    expect(text(html)).toContain("Connect to confirmed-org");
  });

  it("refuses an unseen hint and offers reconnect for a rejected user token", () => {
    mocks.appConfigured = true;
    mocks.githubLinked = true;
    const props = { accountId: "a", installationHint: "99", onDone: () => undefined };
    const html = renderToStaticMarkup(createElement(GithubAppConnectSubview, props));
    const warning = html.indexOf("cannot access the returned installation");
    expect(warning).toBeGreaterThan(html.indexOf("<legend"));
    expect(warning).toBeLessThan(html.indexOf('name="github-installation"'));
    expect(text(html)).toContain("Choose an accessible installation below.");
    const installations = mocks.availableInstallations;
    mocks.availableInstallations = installations.filter(({ boundElsewhere }) => boundElsewhere);
    expect(text(renderToStaticMarkup(createElement(GithubAppConnectSubview, props)))).not.toContain(
      "Choose an accessible installation below.",
    );
    mocks.availableInstallations = installations;
    const available = renderToStaticMarkup(
      createElement(GithubAppConnectSubview, {
        ...props,
        installationHint: "42",
      }),
    );
    expect(text(available)).not.toContain("cannot access the returned installation");
    expect(html).toMatch(/data-testid="settings-github-app-connect-submit"[^>]*disabled/);
    mocks.installationError = new Error("link_reauth");
    expect(text(renderToStaticMarkup(createElement(GithubAppConnectSubview, props)))).toContain(
      "Reconnect GitHub",
    );
  });
});

it.each([true, false])(
  "honors an onboarding Connect return with an active installation and github source %s",
  (github) => {
    mocks.appConfigured = true;
    mocks.githubLinked = true;
    mocks.inventory = [
      {
        id: "personal-installation",
        provider: "github_app",
        status: "connected",
        githubApp: { targetLogin: "existing-personal", repositorySelection: "all" },
      },
    ];
    mocks.params = new URLSearchParams("githubApp=connect&installationId=42");
    const html = renderToStaticMarkup(
      createElement(
        OnboardingGit,
        gitProps({
          accountId: "a",
          sources: { github, gitlab: false, pat: false },
          outcome: null,
          save: vi.fn().mockResolvedValue(true),
          refresh: vi.fn().mockResolvedValue(undefined),
        }),
      ),
    );
    expect(html).toContain('data-testid="settings-github-app-connect"');
    expect(html).not.toContain('data-testid="onboarding-github-installed"');
    expect(html).toMatch(/checked=""[^>]*value="42"|value="42"[^>]*checked=""/);
    expect(text(html)).toContain("Connect to confirmed-org");
  },
);

describe("Trustee key rotation settings", () => {
  const activeKid = "22222222-2222-4222-8222-222222222222";
  const oldKid = "11111111-1111-4111-8111-111111111111";
  const newKid = "33333333-3333-4333-8333-333333333333";
  const createdAt = new Date("2026-11-16T09:00:00.000Z");
  type Status = Parameters<typeof KbsKeyGenerations>[0]["status"];
  function status(overrides: Partial<Status> = {}): Status {
    return {
      accountId: "account",
      url: "https://trustee.example.test",
      trustAnchor: null,
      hosted: true,
      pending: false,
      generations: [
        { kid: activeKid, status: "active", createdAt, retireRequestedAt: null, retiredAt: null },
      ],
      runtimes: [],
      rotation: null,
      ...overrides,
    };
  }
  function rotation(
    overrides: Partial<NonNullable<Status["rotation"]>> = {},
  ): NonNullable<Status["rotation"]> {
    return {
      retiringKid: oldKid,
      oldSecrets: 3,
      pendingPushes: 2,
      resealError: null,
      converged: false,
      phase: "resealing",
      ...overrides,
    };
  }
  function view(data: Status, canManage = true, pending = false) {
    const onRotate = vi.fn();
    const onRetire = vi.fn();
    const onConfirm = vi.fn();
    const tree = KbsKeyGenerations({
      status: data,
      canManage,
      pending,
      onRotate,
      onRetire,
      onConfirm,
    });
    return { tree, html: renderToStaticMarkup(tree), onRotate, onRetire, onConfirm };
  }
  const draft = {
    kid: newKid,
    publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    signature: "synthetic-authority-signature",
  };
  it("keeps a provisioning refusal with Retry and clears it on a second press", async () => {
    using errorToast = vi.spyOn(toast, "error").mockReturnValue(1);
    mocks.kbsStatus = status({ pending: true });
    const panel = mountScopedForm(() =>
      KbsSettingsPanel({ accountId: "account", canManage: true }),
    );
    const retry = panel.control((props) => props.children === "Retry provisioning");
    if (!retry.ref) throw new Error("Missing provisioning button ref");
    retry.ref.current = visibleSettingsControl;
    mocks.kbsRetry.mockRejectedValueOnce(new Error("Authority did not provision the account key"));
    retry.onClick?.();
    await vi.waitFor(() => {
      const html = panel.html();
      const line = html.indexOf('data-testid="kbs-provisioning-error"');
      expect(line).toBeGreaterThan(html.indexOf("Retry provisioning"));
      expect(text(html).split("Authority did not provision the account key")).toHaveLength(2);
      expect(html).not.toContain('id="kbs-bundle-error"');
    });
    expect(errorToast).not.toHaveBeenCalled();
    panel.control((props) => props.children === "Retry provisioning").onClick?.();
    expect(panel.html()).not.toContain('data-testid="kbs-provisioning-error"');
  });

  it("routes a rotation refusal only to the active dialog and clears on reopen", async () => {
    using errorToast = vi.spyOn(toast, "error").mockReturnValue(1);
    mocks.kbsStatus = status();
    const panel = mountScopedForm(() =>
      KbsSettingsPanel({ accountId: "account", canManage: true }),
    );
    const startRotation = () => {
      const generations = panel
        .controls<Parameters<typeof KbsKeyGenerations>[0]>()
        .find(({ type }) => type === KbsKeyGenerations);
      if (!generations) throw new Error("Missing generation controls");
      generations.props.onRotate(activeKid);
    };
    const dialog = () =>
      panel
        .controls<Parameters<typeof KbsRotationForm>[0]>()
        .find(({ type }) => type === KbsRotationForm)?.props;

    startRotation();
    const open = dialog();
    const ref = open?.formRef;
    if (!open || !ref || typeof ref === "function")
      throw new Error("Missing rotation dialog controls");
    ref.current = {
      ...visibleSettingsControlGeometry,
      dataset: { kid: activeKid },
    } as object as HTMLFormElement;
    mocks.kbsRotate.mockRejectedValueOnce(new Error("kbs_rotation_failed"));
    open.onSubmit({ accountId: "account", expectedKid: activeKid });
    const message = kbsSettingsErrorMessage("kbs_rotation_failed");
    await vi.waitFor(() => {
      expect(dialog()?.error).toBe(message);
    });
    expect(panel.html()).not.toContain('data-testid="kbs-provisioning-error"');
    expect(errorToast).not.toHaveBeenCalled();
    dialog()?.onCancel();
    expect(dialog()).toBeUndefined();
    startRotation();
    expect(dialog()?.error).toBeFalsy();
  });

  it("keeps a held hosted retirement refusal with the same key as the phase advances", async () => {
    using errorToast = vi.spyOn(toast, "error").mockReturnValue(1);
    mocks.kbsStatus = status({ rotation: rotation({ phase: "ready", converged: true }) });
    const panel = mountScopedForm(() =>
      KbsSettingsPanel({ accountId: "account", canManage: true }),
    );
    const response = deferred<undefined>();
    mocks.kbsRetire.mockReturnValueOnce(response.promise);
    const press = () => {
      const row = panel
        .controls<Parameters<typeof KbsKeyGenerations>[0]>()
        .find(({ type }) => type === KbsKeyGenerations);
      const ref = row?.props.progressRef;
      if (!row || !ref || typeof ref === "function")
        throw new Error("Missing key generation controls");
      ref.current = visibleSettingsControl;
      row.props.onRetire(oldKid);
    };
    press();
    expect(mocks.kbsRetire).toHaveBeenCalledExactlyOnceWith({ accountId: "account", kid: oldKid });
    mocks.kbsStatus = status({
      rotation: rotation({ phase: "awaiting_authority", converged: true }),
    });
    panel.html();
    response.reject(new Error("kbs_retirement_pending"));
    const copy = kbsSettingsErrorMessage("kbs_retirement_pending");
    await vi.waitFor(() => {
      const html = panel.html();
      const progress = html.indexOf('data-testid="kbs-rotation-progress"');
      expect(progress).toBeGreaterThan(-1);
      expect(html.indexOf('data-testid="kbs-retirement-error"')).toBeGreaterThan(progress);
      expect(text(html).split(copy)).toHaveLength(2);
      expect(html).toContain('data-testid="kbs-retire-retry"');
    });
    expect(errorToast).not.toHaveBeenCalled();
    press();
    expect(panel.html()).not.toContain('data-testid="kbs-retirement-error"');
  });

  it("clears bundle errors on edit and drops only a stale value refusal", async () => {
    using errorToast = vi.spyOn(toast, "error").mockReturnValue(1);
    mocks.kbsStatus = status({ hosted: false, pending: true });
    const panel = mountScopedForm(() =>
      KbsSettingsPanel({ accountId: "account", canManage: true }),
    );
    const bundle = JSON.stringify({ ...draft, accountId: "account" });
    const edit = (value: string) => {
      const field = panel
        .controls<{
          id?: string;
          ref?: { current: HTMLElement | null };
          onChange?: (event: { target: { value: string } }) => void;
        }>()
        .find(({ props }) => props.id === "kbs-bundle");
      if (!field?.props.ref) throw new Error("Missing bundle textarea ref");
      field.props.ref.current = visibleSettingsControl;
      field.props.onChange?.({ target: { value } });
    };
    const register = () => {
      const button = panel
        .controls<ScopedFormNode>()
        .find(
          ({ props }) =>
            Array.isArray(props.children) && props.children.includes("Register account key"),
        );
      if (!button?.props.onClick) throw new Error("Missing registration button");
      button.props.onClick();
    };
    edit("{");
    register();
    expect(panel.html()).toMatch(/<textarea[^>]*aria-describedby="kbs-bundle-error"/);
    expect(panel.html()).toContain("Paste a valid signed account key bundle");
    edit(bundle);
    expect(panel.html()).not.toContain('id="kbs-bundle-error"');

    const stale = deferred<undefined>();
    mocks.kbsRegister.mockReturnValueOnce(stale.promise);
    register();
    await vi.waitFor(() => {
      expect(mocks.kbsRegister).toHaveBeenCalledTimes(1);
    });
    edit(bundle.replace("synthetic-authority-signature", "corrected-bundle"));
    expect(panel.html()).toContain('data-async="saving"');
    stale.reject(new Error("Invalid account key bundle"));
    await vi.waitFor(() => {
      expect(panel.html()).not.toContain('data-async="saving"');
    });
    expect(panel.html()).not.toContain("Invalid account key bundle");
    expect(errorToast).not.toHaveBeenCalled();

    const general = deferred<undefined>();
    mocks.kbsRegister.mockReturnValueOnce(general.promise);
    register();
    await vi.waitFor(() => {
      expect(mocks.kbsRegister).toHaveBeenCalledTimes(2);
    });
    edit(bundle);
    general.reject(new Error("Registration authority unavailable"));
    await vi.waitFor(() => {
      expect(text(panel.html()).split("Registration authority unavailable")).toHaveLength(2);
    });
    expect(errorToast).not.toHaveBeenCalled();
  });

  function form(hosted: boolean, options: Partial<Parameters<typeof KbsRotationForm>[0]> = {}) {
    const onSubmit = vi.fn();
    const onInvalid = vi.fn();
    const onDraftChange = vi.fn();
    const props = {
      accountId: "account",
      expectedKid: activeKid,
      hosted,
      draft,
      pending: false,
      error: null,
      onSubmit,
      onInvalid,
      onDraftChange,
      onCancel: vi.fn(),
      ...options,
    };
    const tree = KbsRotationForm(props);
    return {
      tree,
      html: renderToStaticMarkup(tree),
      onSubmit,
      onInvalid,
      onDraftChange,
      submit: () => {
        findByTestId(tree, "kbs-rotation-form")?.onSubmit?.({ preventDefault: vi.fn() });
      },
    };
  }
  it("shows generation dates and secrets/push progress, gating retirement on all convergence checks", () => {
    const data = status({
      generations: [
        {
          kid: oldKid,
          status: "retiring",
          createdAt,
          retireRequestedAt: new Date("2026-11-16T10:00:00.000Z"),
          retiredAt: null,
        },
        { kid: activeKid, status: "active", createdAt, retireRequestedAt: null, retiredAt: null },
        {
          kid: "44444444-4444-4444-8444-444444444444",
          status: "retired",
          createdAt,
          retireRequestedAt: createdAt,
          retiredAt: new Date("2026-11-16T11:00:00.000Z"),
        },
      ],
      rotation: rotation({ resealError: "1 secret could not be re-sealed" }),
      runtimes: [
        {
          id: "one",
          name: "Old store",
          storeEncrypted: true,
          storeKeyKid: oldKid,
          state: "old_key",
        },
        {
          id: "two",
          name: "Unreported store",
          storeEncrypted: null,
          storeKeyKid: null,
          state: "not_reported",
        },
        {
          id: "three",
          name: "New store",
          storeEncrypted: true,
          storeKeyKid: activeKid,
          state: "converged",
        },
        {
          id: "four",
          name: "Plain store",
          storeEncrypted: false,
          storeKeyKid: null,
          state: "plain",
        },
      ],
    });
    const progress = view(data);
    expect(progress.html).toContain('data-testid="kbs-generations"');
    expect(progress.html).toContain('dateTime="2026-11-16T09:00:00.000Z"');
    expect(text(progress.html)).toContain("Retirement requested");
    expect(text(progress.html)).toContain("2026-11-16 10:00 UTC");
    expect(text(progress.html)).toContain("2026-11-16 11:00 UTC");
    expect(text(progress.html)).toContain("Secrets on old key3");
    expect(text(progress.html)).toContain("Pending pushes on old key2");
    expect(text(progress.html)).toContain("1 secret could not be re-sealed");
    for (const state of ["old key", "not reported", "converged", "plain"])
      expect(text(progress.html)).toContain(state);
    expect(findByTestId(progress.tree, "kbs-retire")?.disabled).toBe(true);
    expect(findByTestId(progress.tree, "kbs-rotate")?.disabled).toBe(true);
    const ready = view({
      ...data,
      rotation: rotation({ oldSecrets: 0, pendingPushes: 0, converged: true, phase: "ready" }),
    });
    expect(findByTestId(ready.tree, "kbs-retire")?.disabled).toBe(false);
    findByTestId(ready.tree, "kbs-retire")?.onClick?.();
    expect(ready.onRetire).toHaveBeenCalledExactlyOnceWith(oldKid);
    expect(text(ready.html)).toContain("Ready to retire");
  });
  it("opens rotation with the active kid and submits the hosted confirmation without a BYO bundle", () => {
    const ready = view(status());
    findByTestId(ready.tree, "kbs-rotate")?.onClick?.();
    expect(ready.onRotate).toHaveBeenCalledExactlyOnceWith(activeKid);
    const hosted = form(true);
    expect(hosted.html).not.toContain('id="kbs-rotation-public-key"');
    hosted.submit();
    expect(hosted.onSubmit).toHaveBeenCalledExactlyOnceWith({
      accountId: "account",
      expectedKid: activeKid,
    });
  });
  it("submits a validated BYO public bundle and refuses malformed input before mutation", () => {
    const byo = form(false);
    expect(text(byo.html)).toContain("New key ID (kid)");
    expect(text(byo.html)).toContain("Public key");
    expect(text(byo.html)).toContain("Authority signature");
    findByTestId(byo.tree, "kbs-rotation-public-key")?.onChange?.({
      target: { value: "new public key" },
    });
    expect(byo.onDraftChange).toHaveBeenCalledExactlyOnceWith({
      ...draft,
      publicKey: "new public key",
    });
    byo.submit();
    expect(byo.onSubmit).toHaveBeenCalledExactlyOnceWith({
      accountId: "account",
      expectedKid: activeKid,
      bundle: draft,
    });
    const invalid = form(false, { draft: { ...draft, kid: "not-a-uuid" } });
    invalid.submit();
    expect(invalid.onSubmit).not.toHaveBeenCalled();
    expect(invalid.onInvalid).toHaveBeenCalledWith(
      "Enter a valid key ID, public key and authority signature.",
    );
    const waiting = form(false, { pending: true, error: "Authority refused the bundle" });
    waiting.submit();
    expect(waiting.onSubmit).not.toHaveBeenCalled();
    expect(waiting.html).toContain('role="alert"');
    expect(text(waiting.html)).toContain("Authority refused the bundle");
    expect(findByTestId(waiting.tree, "kbs-rotation-submit")?.disabled).toBe(true);
  });
  it("offers hosted retry or BYO confirm after retirement has been requested", () => {
    const awaiting = rotation({ phase: "awaiting_authority", converged: true });
    const hosted = view(status({ rotation: awaiting }));
    expect(text(hosted.html)).toContain("Authority retirement pending — retry");
    findByTestId(hosted.tree, "kbs-retire-retry")?.onClick?.();
    expect(hosted.onRetire).toHaveBeenCalledExactlyOnceWith(oldKid);
    expect(findByTestId(hosted.tree, "kbs-retire-confirm")).toBeNull();
    const byo = view(status({ hosted: false, rotation: awaiting }));
    expect(text(byo.html)).toContain(
      `Retire generation ${oldKid} at your authority, then confirm.`,
    );
    findByTestId(byo.tree, "kbs-retire-confirm")?.onClick?.();
    expect(byo.onConfirm).toHaveBeenCalledExactlyOnceWith(oldKid);
    expect(findByTestId(byo.tree, "kbs-retire-retry")).toBeNull();
    const pending = view(status({ hosted: false, rotation: awaiting }), true, true);
    expect(findByTestId(pending.tree, "kbs-retire-confirm")?.disabled).toBe(true);
  });
  it("keeps store warnings visible after retirement and presents members with read-only status", () => {
    const data = status({
      runtimes: [
        {
          id: "one",
          name: "Offline old store",
          storeEncrypted: true,
          storeKeyKid: oldKid,
          state: "old_key",
        },
      ],
    });
    const retired = view(data);
    expect(retired.html).toContain("A runtime store reports an old key");
    expect(retired.html).not.toContain('data-testid="kbs-rotation-progress"');
    for (const current of [
      data,
      { ...data, rotation: rotation() },
      { ...data, rotation: rotation({ phase: "awaiting_authority" }) },
    ]) {
      const member = view(current, false);
      for (const id of ["kbs-rotate", "kbs-retire", "kbs-retire-retry", "kbs-retire-confirm"])
        expect(findByTestId(member.tree, id)).toBeNull();
      expect(member.html).toContain('data-testid="kbs-runtime-stores"');
    }
  });
  it.each([
    ["kbs_rotation_failed", "The authority could not rotate the key. Retry the rotation."],
    [
      "kbs_retirement_pending",
      "Authority retirement is pending. Retry to finish retiring the old generation.",
    ],
    [
      'key_not_converged:{"oldSecrets":1}',
      "Retirement is blocked. Wait for secrets, pending pushes and runtime stores to converge.",
    ],
    ["Invalid account key bundle", "Invalid account key bundle"],
  ])("maps %s to inline error copy", (message, expected) => {
    expect(kbsSettingsErrorMessage(message)).toBe(expected);
  });
});

it("suppresses only the transport text in the onboarding workflow picker", () => {
  const picker = createElement(PlaybookPicker, {
    hasRepository: false,
    value: [],
    onChange: vi.fn(),
    disabled: false,
  });
  mocks.playbookError = new TRPCClientError("transport failure");
  expect(renderToStaticMarkup(picker)).toContain("transport failure");
  expect(renderToStaticMarkup(createElement(HideTransportErrors, null, picker))).not.toContain(
    "transport failure",
  );
  mocks.playbookError = new Error("application failure");
  expect(renderToStaticMarkup(createElement(HideTransportErrors, null, picker))).toContain(
    "application failure",
  );
});

it.each([
  ["CONFLICT", -32009, 409, "Onboarding progress changed"],
  ["INTERNAL_SERVER_ERROR", -32603, 500, "Runtime publication failed"],
] as const)(
  "refreshes a failed Runtime creation (%s) to the saved Connect step without replaying it",
  async (code, rpcCode, httpStatus, message) => {
    mocks.onboardingStep = "runtime";
    mocks.captureEffects = true;
    mocks.stateValues = new Map();
    let tree: ReactNode = null;
    function CapturePage() {
      mocks.stateCursor = 0;
      const page = OnboardingPage();
      if (!isValidElement<{ children: ReactNode }>(page) || !isValidElement(page.props.children))
        throw new Error("Missing page content");
      tree = callChild(page.props.children);
      return null;
    }
    renderToStaticMarkup(createElement(CapturePage));
    mocks.effects[0]?.();
    const unsubscribe = mocks.effects[1]?.();
    const runtime = jsxNodes<Parameters<typeof RuntimeCreateForm>[0] & { children?: ReactNode }>(
      tree,
    ).find((node) => node.type === RuntimeCreateForm);
    if (!runtime) throw new Error("Missing Runtime form");
    const runtimeProps = runtime.props;
    mocks.runtimeCreate.mockRejectedValue(
      new TRPCClientError(message, {
        result: { error: { code: rpcCode, message, data: { code, httpStatus } } },
      }),
    );
    mocks.invalidateBootstrap.mockImplementation(async () => {
      mocks.onboardingStep = "connect";
      mocks.onboardingRevision = 2;
      await Promise.resolve();
    });
    mocks.captureEffects = false;
    mocks.stateValues = new Map();
    let form: ReactNode = null;
    function CaptureRuntime() {
      mocks.stateCursor = 0;
      form = RuntimeCreateForm(runtimeProps);
      return null;
    }
    function renderForm() {
      renderToStaticMarkup(createElement(CaptureRuntime));
      return jsxNodes<{
        children?: ReactNode;
        id?: string;
        onChange?: (name: string) => void;
        onSubmit?: (event: SyntheticEvent<HTMLFormElement>) => void;
      }>(form);
    }
    const errorToast = vi.spyOn(toast, "error").mockReturnValue(1);
    try {
      renderForm()
        .find((node) => node.props.id === "runtime-name")
        ?.props.onChange?.("stale-runtime");
      const preventDefault: () => void = vi.fn();
      renderForm()
        .find((node) => node.type === "form")
        ?.props.onSubmit?.({ preventDefault } as SyntheticEvent<HTMLFormElement>);
      await vi.waitFor(() => {
        expect(mocks.invalidateBootstrap).toHaveBeenCalledOnce();
      });
      expect(mocks.runtimeCreate).toHaveBeenCalledExactlyOnceWith({
        name: "stale-runtime",
        onboarding: { revision: 1 },
      });
      mocks.stateValues = null;
      const html = renderToStaticMarkup(createElement(OnboardingPage));
      expect(html).toContain('data-testid="onboarding-step-3" data-state="current"');
      expect(text(html)).toContain("Connect your runtime");
      expect(mocks.runtimeCreate).toHaveBeenCalledOnce();
      expect(errorToast).toHaveBeenCalledExactlyOnceWith(message);
    } finally {
      unsubscribe?.();
      errorToast.mockRestore();
    }
  },
);

it("resyncs a FORBIDDEN Project creation to completed onboarding and routes home", async () => {
  mocks.onboardingStep = "project";
  mocks.onboardingDraft = {
    ...EMPTY_ONBOARDING_DRAFT,
    connectRepository: false,
    slug: "first-project",
  };
  mocks.captureEffects = true;
  const pageState = new Map<number, object | string | number | boolean | null | undefined>();
  mocks.stateValues = pageState;
  let tree: ReactNode = null;
  function CapturePage() {
    mocks.stateCursor = 0;
    const page = OnboardingPage();
    if (!isValidElement<{ children: ReactNode }>(page) || !isValidElement(page.props.children))
      throw new Error("Missing page content");
    tree = callChild(page.props.children);
    return null;
  }
  renderToStaticMarkup(createElement(CapturePage));
  mocks.effects[0]?.();
  const project = jsxNodes<Parameters<typeof ProjectCreateForm>[0] & { children?: ReactNode }>(
    tree,
  ).find((node) => node.type === ProjectCreateForm);
  if (!project) throw new Error("Missing Project form");
  const projectProps = project.props;
  mocks.onboardingCreate.mockRejectedValue(
    new TRPCClientError("Onboarding already completed", {
      result: {
        error: {
          code: -32003,
          message: "Onboarding already completed",
          data: { code: "FORBIDDEN", httpStatus: 403 },
        },
      },
    }),
  );
  mocks.invalidateBootstrap.mockImplementation(async () => {
    mocks.onboardingCompleted = true;
    mocks.onboardingStep = null;
    await Promise.resolve();
  });
  mocks.captureEffects = false;
  mocks.stateValues = new Map();
  let form: ReactNode = null;
  function CaptureProject() {
    mocks.stateCursor = 0;
    form = ProjectCreateForm(projectProps);
    return null;
  }
  const errorToast = vi.spyOn(toast, "error").mockReturnValue(1);
  try {
    renderToStaticMarkup(createElement(CaptureProject));
    const preventDefault: () => void = vi.fn();
    jsxNodes<{ children?: ReactNode; onSubmit?: (event: SyntheticEvent<HTMLFormElement>) => void }>(
      form,
    )
      .find((node) => node.type === "form")
      ?.props.onSubmit?.({ preventDefault } as SyntheticEvent<HTMLFormElement>);
    await vi.waitFor(() => {
      expect(mocks.invalidateBootstrap).toHaveBeenCalledOnce();
    });
    expect(mocks.onboardingCreate).toHaveBeenCalledOnce();
    expect(errorToast).toHaveBeenCalledExactlyOnceWith("Onboarding already completed");
    mocks.stateValues = pageState;
    mocks.captureEffects = true;
    mocks.effects = [];
    renderToStaticMarkup(createElement(CapturePage));
    // Terminal status redirect runs when the create fence has cleared.
    mocks.effects[2]?.();
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/home");
    expect(mocks.onboardingCreate).toHaveBeenCalledOnce();
  } finally {
    errorToast.mockRestore();
    mocks.captureEffects = false;
  }
});

it("renders status-only setup rail entries on the Project step", () => {
  mocks.onboardingStep = "project";
  const html = renderToStaticMarkup(createElement(OnboardingPage));
  const rail = html.slice(html.indexOf("<nav"), html.indexOf("</nav>"));
  expect(rail).toContain('data-testid="onboarding-step-4" data-state="done"');
  expect(rail).not.toContain("<button");
  expect(rail).not.toContain("<a ");
});

it.each([
  ["pat", "Enter the token again on the Git step."],
  ["github", "Check the repository again on the Git step."],
  ["gitlab", "Check the repository again on the Git step."],
] as const)("maps a reloaded %s repository draft to the Project callout", (source, message) => {
  mocks.onboardingStep = "project";
  mocks.onboardingDraft = {
    ...EMPTY_ONBOARDING_DRAFT,
    source,
    slug: "acme",
    description: "Example project",
    repoUrl: "https://github.com/acme/repo",
  };
  mocks.onboardingSources = {
    github: source === "github",
    gitlab: source === "gitlab",
    pat: source === "pat",
  };
  const html = renderToStaticMarkup(createElement(OnboardingPage));
  expect(text(html)).toContain(message);
  expect(html).toContain('data-testid="new-project-back-git"');
  expect(html).toContain('data-testid="new-project-description"');
  expect(html).toContain("Example project");
  expect(html).not.toContain('data-testid="new-project-repo"');
});

it("places lost-key runtime replacement next to Skip in the Connect footer", () => {
  mocks.onboardingStep = "connect";
  const html = renderToStaticMarkup(createElement(OnboardingPage));
  expect(text(html)).toContain("runtime key is shown only once");
  const footer = html.slice(html.indexOf('class="mt-4 flex justify-end gap-2"'));
  expect(footer).toContain("Replace runtime</button>");
  expect(footer).toContain('data-testid="onboarding-connect-skip"');
  expect(html.indexOf("Waiting for connection")).toBeLessThan(
    html.indexOf("Replace runtime</button>"),
  );
  expect(footer.indexOf("Replace runtime</button>")).toBeLessThan(
    footer.indexOf('data-testid="onboarding-connect-skip"'),
  );
});

it.each([true, false])(
  "reports a network failed forge link and keeps text in settings only (onboarding=%s)",
  async (onboarding) => {
    setAcmeTenant();
    mocks.appConfigured = true;
    mocks.linkSocial.mockRejectedValue(new TypeError("network failed"));
    const reporter = browserServerReachability();
    if (!reporter) throw new Error("Missing browser reachability");
    const observe = vi.spyOn(reporter, "observeNetworkFailure").mockImplementation(() => undefined);
    const refresh = vi.fn().mockResolvedValue(undefined);
    const errorToast = vi.spyOn(toast, "error").mockReturnValue(1);
    mocks.stateValues = new Map();
    let tree: ReactNode = null;
    function Capture() {
      mocks.stateCursor = 0;
      if (onboarding) {
        const git = OnboardingGit(
          gitProps({
            accountId: "a",
            sources: { github: true, gitlab: false, pat: false },
            outcome: null,
            save: vi.fn().mockResolvedValue(true),
            refresh,
          }),
        );
        const panel = jsxNodes<{ children?: ReactNode }>(git).find(
          (node) => typeof node.type === "function" && node.type.name === "GithubPanel",
        );
        if (!panel) throw new Error("Missing GitHub panel");
        tree = callChild(panel);
      } else {
        tree = GithubAppConnectSubview({ accountId: "a", onDone: vi.fn() });
      }
      return tree;
    }
    const view = createElement(Capture);
    const render = () =>
      renderToStaticMarkup(onboarding ? createElement(HideTransportErrors, null, view) : view);
    try {
      render();
      const link = jsxNodes<{ children?: ReactNode; onClick?: () => void }>(tree).find(
        (node) =>
          node.type === "button" &&
          node.props.children === (onboarding ? "Link GitHub account" : "Link GitHub"),
      );
      if (!link?.props.onClick) throw new Error("Missing link action");
      link.props.onClick();
      await vi.waitFor(() => {
        expect(observe).toHaveBeenCalledWith(
          expect.objectContaining({ message: "network failed" }),
        );
        if (onboarding) expect(refresh).toHaveBeenCalled();
        else
          expect(errorToast).toHaveBeenCalledWith(
            "GitHub could not be reconnected: network failed",
          );
      });
      if (onboarding) {
        expect(render()).not.toContain("network failed");
        expect(errorToast).not.toHaveBeenCalled();
      }
    } finally {
      mocks.stateValues = null;
      observe.mockRestore();
      errorToast.mockRestore();
    }
  },
);

it.each([true, false])(
  "hides unshaped GitLab bot probe errors only inside onboarding (onboarding=%s)",
  async (onboarding) => {
    mocks.stateValues = new Map();
    mocks.probeBot.mockRejectedValue(new TRPCClientError("probe transport failure"));
    let tree: ReactNode = null;
    function Capture() {
      mocks.stateCursor = 0;
      tree = GitlabBotAddSubview({
        accountId: "a",
        projects: [],
        onDone: vi.fn(),
        embedded: onboarding,
      });
      return tree;
    }
    const view = createElement(Capture);
    const render = () =>
      renderToStaticMarkup(onboarding ? createElement(HideTransportErrors, null, view) : view);
    const tokenControl = () =>
      jsxNodes<{
        children?: ReactNode;
        id?: string;
        onChange?: (value: string) => void;
        onBlur?: () => void;
      }>(tree).find((node) => node.props.id === "gitlab-bot-token");
    try {
      render();
      tokenControl()?.props.onChange?.("test-token");
      render();
      tokenControl()?.props.onBlur?.();
      await vi.waitFor(() => {
        expect(mocks.probeBot).toHaveBeenCalledOnce();
        expect(render()).not.toContain("Checking the token with GitLab");
      });
      expect(render().includes("probe transport failure")).toBe(!onboarding);
    } finally {
      mocks.stateValues = null;
    }
  },
);

describe("GitLab bot add form field errors", () => {
  interface Control {
    children?: ReactNode;
    id?: string;
    error?: string | null;
    onChange?: (value: string) => void;
    onBlur?: () => void;
    onSubmit?: (event: { preventDefault: () => void }) => void;
  }
  function refusal(message: string) {
    return new TRPCClientError(message, {
      result: {
        error: { code: -32600, message, data: { code: "BAD_REQUEST", httpStatus: 400 } },
      },
    });
  }
  const probed = (accessLevel: number) => ({
    host: "gitlab.com",
    botLogin: "unc-bot",
    tokenKind: "group_access_token" as const,
    tokenExpiresAt: null,
    namespaces: [{ kind: "group" as const, path: "acme", accessLevel }],
  });
  function mountBotForm(props: { requirePush?: boolean } = {}) {
    mocks.stateValues = new Map();
    let tree: ReactNode = null;
    function Capture() {
      mocks.stateCursor = 0;
      tree = GitlabBotAddSubview({ accountId: "a", projects: [], onDone: vi.fn(), ...props });
      return tree;
    }
    const html = () => renderToStaticMarkup(createElement(Capture));
    const control = (predicate: (props: Control) => boolean) => {
      html();
      const node = jsxNodes<Control>(tree).find((entry) => predicate(entry.props));
      if (!node) throw new Error("Missing control");
      return node.props;
    };
    const input = (id: string) => control((props) => props.id === id);
    const enter = async (id: string, value: string) => {
      input(id).onChange?.(value);
      input(id).onBlur?.();
      await vi.waitFor(() => {
        expect(html()).not.toContain("Checking the token with GitLab");
      });
    };
    const submit = () => {
      control((props) => props.onSubmit !== undefined).onSubmit?.({ preventDefault: vi.fn() });
    };
    return { html, input, enter, submit };
  }
  afterEach(() => {
    mocks.stateValues = null;
  });

  it.each([
    ["token_invalid", "gitlab-bot-token", "GitLab rejected this token."],
    [GITLAB_BOT_NOT_A_BOT_MESSAGE, "gitlab-bot-token", GITLAB_BOT_NOT_A_BOT_MESSAGE],
    ["gitlab_unreachable", null, "GitLab could not be reached."],
  ])("places the probe refusal %s", async (code, id, message) => {
    mocks.probeBot.mockRejectedValue(refusal(code));
    const form = mountBotForm();
    await form.enter("gitlab-bot-token", "test-token");
    expect(mocks.probeBot).toHaveBeenCalledOnce();
    for (const field of ["gitlab-bot-url", "gitlab-bot-token"])
      if (field === id) expect(form.input(field).error).toContain(message);
      else expect(form.input(field).error).toBeNull();
    expect(form.html().includes('data-testid="settings-gitlab-bot-error"')).toBe(id === null);
    if (id) {
      form.input(id).onChange?.("edited");
      expect(form.input(id).error).toBeNull();
    }
  });

  it("shows a non-HTTPS host under GitLab URL without probing", async () => {
    const form = mountBotForm();
    form.input("gitlab-bot-url").onChange?.("http://gitlab.example.test");
    await form.enter("gitlab-bot-token", "test-token");
    expect(mocks.probeBot).not.toHaveBeenCalled();
    expect(form.input("gitlab-bot-url").error).toContain("Enter an HTTPS GitLab URL");
    expect(form.html()).not.toContain('data-testid="settings-gitlab-bot-error"');
  });

  it("shows a bot that cannot push under Bot token when push is required", async () => {
    mocks.probeBot.mockResolvedValue(probed(20));
    const form = mountBotForm({ requirePush: true });
    await form.enter("gitlab-bot-token", "test-token");
    expect(form.html()).toContain("unc-bot");
    expect(form.input("gitlab-bot-token").error).toContain("This bot cannot push anywhere.");
    expect(form.html()).not.toContain("settings-gitlab-bot-no-push");
  });

  it.each([
    ["gitlab-bot-token", "token_invalid", null],
    ["gitlab-bot-url", "token_invalid", null],
    ["gitlab-bot-token", "gitlab_unreachable", "GitLab could not be reached."],
  ])(
    "after an edit to %s, a create refusal %s shows only when it is form-level",
    async (edited, code, alert) => {
      mocks.probeBot.mockResolvedValue(probed(30));
      let refuse: (failure: Error) => void = () => undefined;
      const created = new Promise<never>((_, reject) => {
        refuse = reject;
      });
      mocks.createBot.mockReturnValue(created);
      const form = mountBotForm();
      await form.enter("gitlab-bot-token", "test-token");
      form.submit();
      await vi.waitFor(() => {
        expect(mocks.createBot).toHaveBeenCalledOnce();
      });
      form.input(edited).onChange?.(edited === "gitlab-bot-url" ? "https://gitlab.com/" : "next");
      refuse(refusal(code));
      // The form awaited the same promise first, so its catch has run once this settles.
      await created.catch(() => undefined);
      if (alert) expect(form.html()).toContain(alert);
      expect(form.html().includes('data-testid="settings-gitlab-bot-error"')).toBe(alert !== null);
      expect(form.input("gitlab-bot-token").error).toBeNull();
      expect(form.input("gitlab-bot-url").error).toBeNull();
    },
  );

  it("shows an unedited create refusal under Bot token", async () => {
    mocks.probeBot.mockResolvedValue(probed(30));
    mocks.createBot.mockRejectedValue(refusal("token_invalid"));
    const form = mountBotForm();
    await form.enter("gitlab-bot-token", "test-token");
    form.submit();
    await vi.waitFor(() => {
      expect(form.input("gitlab-bot-token").error).toContain("GitLab rejected this token.");
    });
    expect(form.html()).not.toContain('data-testid="settings-gitlab-bot-error"');
  });
});

it.each([
  [new Response("proxy unavailable", { status: 503 }), true],
  [Response.json({ message: "app refused" }, { status: 503 }), false],
])(
  "classifies forge link HTTP failure by response type (transport=%s)",
  async (response, transport) => {
    setAcmeTenant();
    const reporter = browserServerReachability();
    if (!reporter) throw new Error("Missing reachability reporter");
    const observe = vi.spyOn(reporter, "observeResponse").mockImplementation(() => undefined);
    mocks.linkSocial.mockImplementation(
      (input: { fetchOptions: { onResponse: (context: { response: Response }) => void } }) => {
        input.fetchOptions.onResponse({ response });
        return Promise.resolve({ error: { message: "link failed", status: 503 } });
      },
    );
    try {
      await expect(
        reconnectForgeLink("github", {
          callbackURL: "/onboarding",
          errorCallbackURL: "/onboarding",
        }),
      ).resolves.toEqual({ transport, message: "link failed" });
      expect(observe).toHaveBeenCalledWith(response);
    } finally {
      observe.mockRestore();
    }
  },
);

/** The Continue action a guarded step save carries into the page's save queue. */
function isActionGuard(value: { current?: () => boolean }): boolean {
  return typeof value.current === "function";
}

describe("onboarding repository choice", () => {
  const pat = { github: false, gitlab: false, pat: true };
  const none = { github: false, gitlab: false, pat: false };
  const staged: OnboardingStagedToken = {
    envelope: TEST_SEALED_ENVELOPE,
    origin: "https://github.com",
    last4: "abcd",
  };
  function gitHtml(overrides: Partial<Parameters<typeof OnboardingGit>[0]> = {}) {
    return renderToStaticMarkup(createElement(OnboardingGit, gitProps(overrides)));
  }
  function captureGit(overrides: Partial<Parameters<typeof OnboardingGit>[0]> = {}) {
    mocks.stateValues = new Map();
    let tree: ReactNode = null;
    const props = gitProps(overrides);
    function Capture() {
      mocks.stateCursor = 0;
      tree = OnboardingGit(props);
      return null;
    }
    function render() {
      renderToStaticMarkup(createElement(Capture));
      return tree;
    }
    function nodes() {
      return jsxNodes<{
        children?: ReactNode;
        id?: string;
        "data-testid"?: string;
        open?: boolean;
        checked?: boolean;
        disabled?: boolean;
        onCheckedChange?: (value: boolean) => void;
        onChange?: (value: string) => void;
        onClick?: () => void;
        beforeRedirect?: () => Promise<boolean>;
      }>(render());
    }
    return { render, nodes, props };
  }
  it.each(["network", "proxy"] as const)(
    "recovers the GitHub card when the health read alone fails (%s)",
    async (failure) => {
      setAcmeTenant();
      const reporter = browserServerReachability();
      if (!reporter) throw new Error("Missing reachability reporter");
      const transitions: boolean[] = [];
      onlineManager.setEventListener((setOnline) =>
        reporter.subscribe((reachable) => {
          transitions.push(reachable);
          setOnline(reachable);
        }),
      );
      mocks.realHealth = true;
      mocks.captureEffects = true;
      const probe = Promise.withResolvers<Response>();
      const health = () =>
        Response.json({
          status: "ok",
          externalPublicOrigin: "https://unc.example.test",
          externalPublicOriginConfigured: true,
        });
      const fetchHealth = vi.fn<() => Promise<Response>>();
      if (failure === "network")
        fetchHealth.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      else fetchHealth.mockResolvedValueOnce(new Response("Proxy unavailable", { status: 503 }));
      fetchHealth.mockImplementationOnce(() => probe.promise).mockResolvedValueOnce(health());
      vi.stubGlobal("fetch", fetchHealth);
      const git = captureGit({ sources: none });
      const first = git.nodes();
      expect(first.find((node) => node.props.id === "git-github")?.props.disabled).toBe(true);
      expect(
        first.some((node) => node.props["data-testid"] === "onboarding-github-needs-origin"),
      ).toBe(true);
      const cleanup = mocks.effects[0]?.();
      try {
        await vi.waitFor(() => {
          expect(fetchHealth).toHaveBeenCalledTimes(2);
          expect(reporter.isReachable()).toBe(false);
          expect(onlineManager.isOnline()).toBe(false);
        });
        probe.resolve(health());
        await vi.waitFor(() => {
          expect(reporter.isReachable()).toBe(true);
          expect(onlineManager.isOnline()).toBe(true);
          const nodes = git.nodes();
          expect(nodes.find((node) => node.props.id === "git-github")?.props.disabled).toBe(false);
          expect(
            nodes.some((node) => node.props["data-testid"] === "onboarding-github-needs-origin"),
          ).toBe(false);
        });
        expect(transitions).toEqual([false, true]);
        expect(fetchHealth).toHaveBeenCalledTimes(3);
      } finally {
        cleanup?.();
        probe.resolve(health());
        onlineManager.setEventListener(() => () => undefined);
        mocks.captureEffects = false;
      }
    },
  );

  it.each([
    ["old", "new"],
    ["custom-project", "custom-project"],
  ])(
    "flushes a URL change and follows only a repository-derived slug before a GitHub redirect (%s)",
    async (slug, expectedSlug) => {
      const save = vi.fn().mockResolvedValue(true);
      const git = captureGit({
        save,
        initialDraft: {
          ...EMPTY_ONBOARDING_DRAFT,
          source: "github",
          repoUrl: "https://github.com/acme/old",
          slug,
        },
      });
      git
        .nodes()
        .find((node) => node.type === RepoUrlRow)
        ?.props.onChange?.("https://github.com/acme/new");
      const flush = git.nodes().find((node) => node.props.beforeRedirect)?.props.beforeRedirect;
      if (!flush) throw new Error("Missing GitHub redirect flush");
      await expect(flush()).resolves.toBe(true);
      expect(save).toHaveBeenCalledExactlyOnceWith(
        {
          sources: { github: true, gitlab: false, pat: false },
          draft: {
            repoUrl: "https://github.com/acme/new",
            source: "github",
            integrationId: "",
            slug: expectedSlug,
          },
        },
        1,
      );
    },
  );
  it("shows the repository URL before any connection cards and keeps Continue disabled without a URL", () => {
    const html = gitHtml({ initialDraft: EMPTY_ONBOARDING_DRAFT, sources: none });
    expect(html).toContain('data-testid="onboarding-repo-url"');
    expect(html).not.toContain('id="git-github"');
    expect(html).toMatch(/data-testid="onboarding-git-continue"[^>]*disabled/);
    const cards = gitHtml({ sources: none });
    expect(cards.indexOf('data-testid="onboarding-repo-url"')).toBeLessThan(
      cards.indexOf('id="git-github"'),
    );
  });
  it.each([
    ["https://github.com/acme/repo", "git-gitlab"],
    ["https://www.github.com:443/acme/repo", "git-gitlab"],
    ["https://github.com.example/acme/repo", "git-github"],
    ["https://gitlab.example/acme/repo", "git-github"],
  ])("gates cards by parsed default-port HTTPS origin for %s", (repoUrl, blocked) => {
    const git = captureGit({ initialDraft: { ...EMPTY_ONBOARDING_DRAFT, repoUrl }, sources: none });
    const nodes = git.nodes();
    expect(nodes.find((n) => n.props.id === blocked)?.props.disabled).toBe(true);
    expect(
      nodes.find((n) => n.props.id === (blocked === "git-github" ? "git-gitlab" : "git-github"))
        ?.props.disabled,
    ).toBe(false);
    expect(nodes.find((n) => n.props.id === "git-pat")?.props.disabled).toBe(false);
  });
  it("blocks Continue for an unsupported GitHub port", () => {
    const git = captureGit({
      initialDraft: {
        ...EMPTY_ONBOARDING_DRAFT,
        repoUrl: "https://github.com:8443/acme/repo",
      },
    });
    expect(
      git.nodes().find((node) => node.props["data-testid"] === "onboarding-git-continue")?.props
        .disabled,
    ).toBe(true);
  });

  it("shows only the first configured choice and saves one-hot with the draft when another card turns on", async () => {
    const save = vi.fn().mockResolvedValue(true);
    const git = captureGit({ sources: { github: true, gitlab: true, pat: true }, save });
    const controls = git.nodes();
    expect(controls.find((n) => n.props.id === "git-github")?.props.checked).toBe(true);
    expect(controls.find((n) => n.props.id === "git-pat")?.props.checked).toBe(false);
    controls.find((n) => n.props.id === "git-pat")?.props.onCheckedChange?.(true);
    await vi.waitFor(() => {
      expect(save).toHaveBeenCalledWith(
        {
          sources: pat,
          draft: {
            repoUrl: "https://github.com/acme/repo",
            slug: "repo",
            source: "pat",
            integrationId: "",
          },
        },
        1,
      );
    });
    expect(git.nodes().find((n) => n.props.id === "git-github")?.props.checked).toBe(false);
    expect(git.nodes().find((n) => n.props.id === "git-pat")?.props.checked).toBe(true);
  });
  it.each([null, "runtime"])(
    "saves the URL and leaves the source off when runtime connection is unknown (runtime=%s)",
    async (runtimeId) => {
      mocks.runtimeUnknown = true;
      mocks.runtimeRefetch.mockResolvedValue({ data: { connected: false } });
      const save = vi.fn().mockResolvedValue(true);
      const git = captureGit({ sources: none, runtimeId, save });
      git
        .nodes()
        .find((n) => n.props.id === "git-pat")
        ?.props.onCheckedChange?.(true);
      await vi.waitFor(() => {
        expect(mocks.runtimeRefetch).toHaveBeenCalledOnce();
        expect(save).toHaveBeenCalledWith(
          {
            sources: none,
            draft: {
              repoUrl: "https://github.com/acme/repo",
              slug: "repo",
              source: "pat",
              integrationId: "",
            },
          },
          1,
        );
        expect(git.nodes().find((n) => n.type === AlertDialog)?.props.open).toBe(true);
      });
      expect(git.nodes().find((n) => n.props.id === "git-pat")?.props.checked).toBe(false);
      const copy = runtimeId
        ? "Repositories are cloned and checked on a runtime, and yours isn't connected yet. Want to go back and connect it?"
        : "Repositories are cloned and checked on a runtime, and that step was skipped. Want to go back and set one up?";
      expect(git.nodes().some((node) => node.props.children === copy)).toBe(true);
    },
  );
  it("shows a replacement's missing grant instead of the prior installation's refusal", () => {
    mocks.appConfigured = true;
    mocks.githubLinked = true;
    mocks.appRefreshError = new Error("uninstalled");
    mocks.remotesCoverage = {
      at: 1,
      data: {
        ready: false,
        kind: null,
        integrationId: null,
        label: "Not connected",
        problems: [],
        warnings: [],
        missingAppPermissions: ["Workflows write"],
        appRefreshIntegrationId: "replacement",
      },
    };
    const html = gitHtml();
    expect(html).toContain("Workflows write");
    expect(html).toContain("Refresh installation");
    expect(html).not.toContain("installation is no longer available");
    expect(html).toMatch(/data-testid="onboarding-git-continue"[^>]*disabled/);
  });
  it("offers setup instead of retry when refresh cannot find the installation", () => {
    mocks.appConfigured = true;
    mocks.githubLinked = true;
    mocks.appRefreshError = Object.assign(new Error("integration_not_found"), {
      data: { code: "NOT_FOUND" },
    });
    const html = gitHtml();
    expect(html).toContain("This GitHub installation is no longer available.");
    expect(html).toContain("Install on GitHub</button>");
    expect(html).toContain("Connect existing installation</button>");
    expect(html).not.toContain("Retry installation refresh");
    expect(html).toMatch(/data-testid="onboarding-git-continue"[^>]*disabled/);
  });
  it("uses selected-repository coverage, not the mere existence of an App or a placeholder result", () => {
    mocks.appConfigured = true;
    mocks.githubLinked = true;
    mocks.inventory = [
      {
        id: "other",
        provider: "github_app",
        status: "connected",
        githubApp: { targetLogin: "other", repositorySelection: "all" },
      },
    ];
    const uncovered = gitHtml();
    expect(text(uncovered)).toContain("Your App doesn&#x27;t cover this repository yet.");
    expect(uncovered).toContain("Install on GitHub</button>");
    expect(uncovered).not.toContain('data-testid="onboarding-github-installed"');
    mocks.coverage = { kind: "github_app", integrationId: "other", label: "App" };
    mocks.coveragePending = true;
    expect(gitHtml()).toMatch(/data-testid="onboarding-git-continue"[^>]*disabled/);
    mocks.coveragePending = false;
    expect(gitHtml()).toContain("Installed on other");
    expect(gitHtml()).not.toContain("Install on GitHub</button>");
  });
  it("shows a staged token replacement and clears the token on Replace or origin change", () => {
    const onStageToken = vi.fn();
    const initial = gitHtml({ sources: pat, stagedToken: staged });
    const git = captureGit({ sources: pat, stagedToken: staged, onStageToken });
    expect(text(initial)).toContain("••••abcd · Replace");
    git
      .nodes()
      .find((n) => n.props["data-testid"] === "onboarding-token-replace")
      ?.props.onClick?.();
    expect(onStageToken).toHaveBeenCalledWith(null);
    onStageToken.mockClear();
    git
      .nodes()
      .find((n) => n.type === RepoUrlRow)
      ?.props.onChange?.("https://gitlab.example/one/repo");
    expect(onStageToken).toHaveBeenCalledWith(null);
  });
  it("flushes Skip, clears staged token and resets incompatible playbooks", async () => {
    const save = vi.fn().mockResolvedValue(2);
    const onStageToken = vi.fn();
    const git = captureGit({
      sources: pat,
      stagedToken: staged,
      onStageToken,
      save,
      initialDraft: {
        ...EMPTY_ONBOARDING_DRAFT,
        repoUrl: "https://github.com/acme/repo",
        connectRepository: true,
        playbookIds: ["feature"],
      },
    });
    git
      .nodes()
      .find((n) => n.props["data-testid"] === "onboarding-git-skip")
      ?.props.onClick?.();
    await vi.waitFor(() => {
      expect(save).toHaveBeenLastCalledWith(
        { step: "project", draft: { connectRepository: false, playbookIds: [] } },
        1,
      );
    });
    expect(onStageToken).toHaveBeenCalledWith(null);
  });
  it("probes the chosen URL, stages the token and clears repo-less playbooks on Continue", async () => {
    const save = vi.fn().mockResolvedValue(2);
    const onStageToken = vi.fn();
    const git = captureGit({
      sources: pat,
      stagedToken: staged,
      onStageToken,
      save,
      initialDraft: {
        ...EMPTY_ONBOARDING_DRAFT,
        repoUrl: "https://github.com/acme/repo",
        connectRepository: false,
        playbookIds: ["discussion"],
      },
    });
    git
      .nodes()
      .find((n) => n.props["data-testid"] === "onboarding-git-continue")
      ?.props.onClick?.();
    await vi.waitFor(() => {
      expect(save).toHaveBeenLastCalledWith(
        {
          step: "project",
          sources: pat,
          draft: {
            repoUrl: "https://github.com/acme/repo",
            source: "pat",
            integrationId: "",
            connectRepository: true,
            slug: "repo",
            playbookIds: [],
          },
        },
        1,
        2,
        expect.toSatisfy(isActionGuard),
      );
    });
    // Continue flushes under the same action, then moves only the progress it saved.
    expect(save).toHaveBeenNthCalledWith(
      1,
      expect.any(Object),
      1,
      undefined,
      expect.toSatisfy(isActionGuard),
    );
    expect(mocks.remotesProbe).toHaveBeenCalledWith({
      accountId: "a",
      repoUrl: "https://github.com/acme/repo",
      gitToken: { envelope: staged.envelope, last4: staged.last4 },
      revision: 2,
      step: "git",
    });
    expect(onStageToken).toHaveBeenCalledWith(staged);
  });
  it("seals a freshly typed token and does not include it in progress patches", async () => {
    const save = vi.fn().mockResolvedValue(2);
    const onStageToken = vi.fn();
    const git = captureGit({ sources: pat, save, onStageToken });
    git
      .nodes()
      .find((n) => n.props.id === "onboarding-token")
      ?.props.onChange?.("test-token-long");
    git
      .nodes()
      .find((n) => n.props["data-testid"] === "onboarding-git-continue")
      ?.props.onClick?.();
    await vi.waitFor(() => {
      expect(onStageToken).toHaveBeenCalledWith({
        envelope: TEST_SEALED_ENVELOPE,
        last4: "long",
        origin: "https://github.com",
      });
      expect(save).toHaveBeenLastCalledWith(
        {
          step: "project",
          sources: pat,
          draft: {
            repoUrl: "https://github.com/acme/repo",
            source: "pat",
            integrationId: "",
            connectRepository: true,
            slug: "repo",
          },
        },
        1,
        2,
        expect.toSatisfy(isActionGuard),
      );
    });
    expect(JSON.stringify(save.mock.calls)).not.toContain("test-token-long");
    expect(JSON.stringify(save.mock.calls)).not.toContain("envelope");
  });
  it("opens the runtime dialog when the selected repository probe loses its runtime", async () => {
    const save = vi.fn().mockResolvedValue(2);
    mocks.remotesProbe.mockRejectedValue(
      new TRPCClientError("repository_runtime_required", {
        result: {
          error: {
            code: -32012,
            message: "repository_runtime_required",
            data: { code: "PRECONDITION_FAILED", httpStatus: 412 },
          },
        },
      }),
    );
    const git = captureGit({ sources: pat, stagedToken: staged, save });
    git
      .nodes()
      .find((n) => n.props["data-testid"] === "onboarding-git-continue")
      ?.props.onClick?.();
    await vi.waitFor(() => {
      expect(git.nodes().find((n) => n.type === AlertDialog)?.props.open).toBe(true);
      expect(save).toHaveBeenLastCalledWith(
        {
          sources: none,
          draft: {
            repoUrl: "https://github.com/acme/repo",
            slug: "repo",
            source: "pat",
            integrationId: "",
          },
        },
        1,
      );
    });
  });
  it("discards a probe completion after an edit", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.remotesProbe.mockReturnValue(pending);
    const save = vi.fn().mockResolvedValue(2);
    const onStageToken = vi.fn();
    const git = captureGit({ sources: pat, stagedToken: staged, onStageToken, save });
    git
      .nodes()
      .find((n) => n.props["data-testid"] === "onboarding-git-continue")
      ?.props.onClick?.();
    await vi.waitFor(() => {
      expect(mocks.remotesProbe).toHaveBeenCalledOnce();
    });
    git
      .nodes()
      .find((n) => n.type === RepoUrlRow)
      ?.props.onChange?.("https://gitlab.example/new/repo");
    release();
    await pending;
    await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(1);
    expect(onStageToken.mock.calls).toEqual([[null]]);
  });
  it("cancels the pending debounce when the form is remounted after a revision advance", async () => {
    vi.useFakeTimers();
    mocks.captureEffects = true;
    const save = vi.fn().mockResolvedValue(true);
    try {
      const first = captureGit({ sources: pat, save });
      void first.render();
      const cleanups = mocks.effects.map((effect) => effect());
      for (const cleanup of cleanups.reverse()) cleanup?.();
      await vi.advanceTimersByTimeAsync(400);
      expect(save).not.toHaveBeenCalled();
      mocks.effects = [];
      const second = captureGit({ sources: none, revision: 3, save });
      void second.render();
      const after = mocks.effects.map((effect) => effect());
      await vi.advanceTimersByTimeAsync(400);
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ sources: none }), 3);
      for (const cleanup of after.reverse()) cleanup?.();
    } finally {
      mocks.captureEffects = false;
      vi.useRealTimers();
    }
  });
  it("drops an already queued Git patch when the refreshed revision advances before it runs", async () => {
    mocks.onboardingStep = "git";
    mocks.captureEffects = true;
    mocks.stateValues = new Map();
    let tree: ReactNode = null;
    function Capture() {
      mocks.stateCursor = 0;
      const page = OnboardingPage();
      if (!isValidElement<{ children: ReactNode }>(page) || !isValidElement(page.props.children))
        throw new Error("Missing page content");
      tree = callChild(page.props.children);
      return null;
    }
    renderToStaticMarkup(createElement(Capture));
    // The page's progress-ref effect initializes the observed revision.
    mocks.effects[0]?.();
    const git = jsxNodes<Parameters<typeof OnboardingGit>[0] & { children?: ReactNode }>(tree).find(
      (node) => node.type === OnboardingGit,
    );
    if (!git) throw new Error("Missing Git step");
    let release!: (value: object) => void;
    mocks.saveProgress.mockReturnValue(
      new Promise<object>((resolve) => {
        release = resolve;
      }),
    );
    const first = git.props.save({ draft: { repoUrl: "https://github.com/acme/one" } }, 1);
    await vi.waitFor(() => {
      expect(mocks.saveProgress).toHaveBeenCalledOnce();
    });
    const second = git.props.save({ draft: { repoUrl: "https://github.com/acme/two" } }, 1);
    mocks.cachedRevision = 3;
    release({ revision: 2, step: "git", draft: EMPTY_ONBOARDING_DRAFT, sources: none });
    await expect(first).resolves.toBeNull();
    await expect(second).resolves.toBeNull();
    expect(mocks.saveProgress).toHaveBeenCalledOnce();
    mocks.captureEffects = false;
  });
  describe("on the project remotes contract", () => {
    const ready = (kind: "github_app" | "gitlab_bot", at: number) => ({
      data: {
        ready: true,
        label: "GitHub App · installation acme",
        kind,
        integrationId: "int-app",
        problems: [],
        warnings: [],
      },
      at,
    });
    const typed = "https://github.com/acme/repo/";
    const canonical = strictRepositoryUrl(typed).url;
    const denied = () =>
      new TRPCClientError("The token cannot read this repository.", {
        result: {
          error: {
            code: -32600,
            message: "The token cannot read this repository.",
            data: { code: "BAD_REQUEST", httpStatus: 400 },
          },
        },
      });
    const continueButton = (git: ReturnType<typeof captureGit>) =>
      git.nodes().find((n) => n.props["data-testid"] === "onboarding-git-continue");

    it("probes the canonical URL at the flushed revision and moves only from it (PAT)", async () => {
      const save = vi.fn().mockResolvedValueOnce(4).mockResolvedValueOnce(5);
      const git = captureGit({
        sources: pat,
        save,
        initialDraft: { ...EMPTY_ONBOARDING_DRAFT, repoUrl: typed },
      });
      git
        .nodes()
        .find((n) => n.props.id === "onboarding-token")
        ?.props.onChange?.("test-token-long");
      continueButton(git)?.props.onClick?.();
      await vi.waitFor(() => {
        expect(save).toHaveBeenCalledTimes(2);
      });
      expect(canonical).toBeDefined();
      expect(mocks.remotesProbe).toHaveBeenCalledExactlyOnceWith({
        accountId: "a",
        repoUrl: canonical,
        step: "git",
        revision: 4,
        gitToken: { envelope: TEST_SEALED_ENVELOPE, last4: "long" },
      });
      expect(save).toHaveBeenLastCalledWith(
        expect.objectContaining({ step: "project", sources: pat }),
        1,
        4,
        expect.toSatisfy(isActionGuard),
      );

      expect(JSON.stringify(save.mock.calls)).not.toContain("test-token-long");
      expect(JSON.stringify(save.mock.calls)).not.toContain("envelope");
    });

    it("probes a native source without a token once coverage answers", async () => {
      mocks.remotesCoverage = ready("github_app", 1);
      const save = vi.fn().mockResolvedValueOnce(4).mockResolvedValueOnce(5);
      const git = captureGit({
        save,
        initialDraft: { ...EMPTY_ONBOARDING_DRAFT, repoUrl: typed },
      });
      continueButton(git)?.props.onClick?.();
      await vi.waitFor(() => {
        expect(save).toHaveBeenCalledTimes(2);
      });
      expect(mocks.remotesProbe).toHaveBeenCalledExactlyOnceWith({
        accountId: "a",
        repoUrl: canonical,
        step: "git",
        revision: 4,
      });
    });

    it("needs a fresh coverage answer after a native denial", async () => {
      mocks.remotesCoverage = ready("github_app", 1);
      mocks.remotesProbe.mockRejectedValue(denied());
      const save = vi.fn().mockResolvedValue(4);
      const git = captureGit({
        save,
        initialDraft: { ...EMPTY_ONBOARDING_DRAFT, repoUrl: typed },
      });
      expect(continueButton(git)?.props.disabled).toBe(false);
      continueButton(git)?.props.onClick?.();
      await vi.waitFor(() => {
        expect(mocks.remotesCoverageInvalidate).toHaveBeenCalledWith({
          accountId: "a",
          repoUrl: canonical,
        });
      });
      await Promise.resolve();
      expect(continueButton(git)?.props.disabled).toBe(true);
      mocks.remotesCoverage = ready("github_app", Date.now() + 60_000);
      expect(continueButton(git)?.props.disabled).toBe(false);
    });

    it.each([
      ["saved PAT intent, Skip→Back left connect off", true, false],
      ["another saved intent", false, true],
    ])(
      "retries a PAT denial with a corrected token only for %s",
      async (_label, savedPat, connectRepository) => {
        mocks.remotesProbe.mockRejectedValue(denied());
        const save = vi.fn().mockResolvedValue(4);
        const draft = { ...EMPTY_ONBOARDING_DRAFT, repoUrl: typed, connectRepository };
        const git = captureGit({
          sources: pat,
          save,
          initialDraft: draft,
          saved: {
            draft: { ...draft, source: savedPat ? "pat" : "github" },
            sources: savedPat ? pat : { github: true, gitlab: false, pat: false },
          },
        });
        const token = () => git.nodes().find((n) => n.props.id === "onboarding-token");
        token()?.props.onChange?.("test-token-first");
        continueButton(git)?.props.onClick?.();
        await vi.waitFor(() => {
          expect(mocks.remotesProbe).toHaveBeenCalledOnce();
        });
        await vi.waitFor(() => {
          expect(continueButton(git)?.props.disabled).toBe(true);
        });
        // Coverage never answered; a PAT does not wait for it.
        token()?.props.onChange?.("test-token-second");
        expect(continueButton(git)?.props.disabled).toBe(!savedPat);
      },
    );
  });

  describe("a Continue bound to the draft it read", () => {
    it("offers Retry for a failed native coverage read, and PAT does not wait on it", async () => {
      mocks.remotesCoverageError = new Error("Coverage lookup failed");
      const native = captureGit();
      const retry = native
        .nodes()
        .find((n) => n.props["data-testid"] === "onboarding-coverage-retry");
      expect(retry).toBeDefined();
      retry?.props.onClick?.();
      expect(mocks.remotesCoverageRefetch).toHaveBeenCalledOnce();

      mocks.remotesProbe.mockResolvedValue({});
      const save = vi.fn().mockResolvedValueOnce(4).mockResolvedValueOnce(5);
      const git = captureGit({ sources: pat, save });
      git
        .nodes()
        .find((n) => n.props.id === "onboarding-token")
        ?.props.onChange?.("test-token-long");
      git
        .nodes()
        .find((n) => n.props["data-testid"] === "onboarding-git-continue")
        ?.props.onClick?.();
      await vi.waitFor(() => {
        expect(save).toHaveBeenCalledTimes(2);
      });
      expect(mocks.remotesProbe).toHaveBeenCalledOnce();
    });
  });

  describe("page fences", () => {
    const progressAt = (revision: number, step: "git" | "project" | "connect") => ({
      revision,
      step,
      draft: EMPTY_ONBOARDING_DRAFT,
      sources: none,
    });
    function capturePage(step: "git" | "project") {
      mocks.onboardingStep = step;
      mocks.captureEffects = true;
      mocks.stateValues = new Map();
      let tree: ReactNode = null;
      function Capture() {
        mocks.stateCursor = 0;
        const page = OnboardingPage();
        if (!isValidElement<{ children: ReactNode }>(page) || !isValidElement(page.props.children))
          throw new Error("Missing page content");
        tree = callChild(page.props.children);
        return null;
      }
      renderToStaticMarkup(createElement(Capture));
      // The page's progress-ref effect initializes the observed revision.
      mocks.effects[0]?.();
      return () => tree;
    }
    function gitStep(tree: ReactNode) {
      const git = jsxNodes<Parameters<typeof OnboardingGit>[0] & { children?: ReactNode }>(
        tree,
      ).find((node) => node.type === OnboardingGit);
      if (!git) throw new Error("Missing Git step");
      return git.props;
    }
    function projectStep(tree: ReactNode) {
      const form = jsxNodes<Parameters<typeof ProjectCreateForm>[0] & { children?: ReactNode }>(
        tree,
      ).find((node) => node.type === ProjectCreateForm);
      if (!form?.props.onboarding) throw new Error("Missing Project step");
      return form.props.onboarding;
    }
    afterEach(() => {
      mocks.captureEffects = false;
    });

    it("refuses the Git→Project move once another save landed after its flush", async () => {
      const tree = capturePage("git");
      mocks.saveProgress
        .mockResolvedValueOnce(progressAt(2, "git"))
        .mockResolvedValueOnce(progressAt(3, "git"));
      const { save } = gitStep(tree());
      await expect(save({ draft: { repoUrl: "https://github.com/acme/one" } }, 1)).resolves.toBe(2);
      await expect(save({ draft: { repoUrl: "https://github.com/acme/two" } }, 1)).resolves.toBe(3);
      await expect(save({ step: "project" }, 1, 2)).resolves.toBeNull();
      expect(mocks.saveProgress).toHaveBeenCalledTimes(2);
    });

    it("passes sequential Project autosaves and refuses one composed before an external advance", async () => {
      const tree = capturePage("project");
      mocks.saveProgress
        .mockResolvedValueOnce(progressAt(2, "project"))
        .mockResolvedValueOnce(progressAt(3, "project"));
      const { saveDraft } = projectStep(tree());
      await expect(saveDraft({ slug: "one" }, 1)).resolves.toBe(2);
      await expect(saveDraft({ slug: "two" }, 1)).resolves.toBe(3);
      mocks.cachedRevision = 5;
      await expect(saveDraft({ slug: "three" }, 3)).resolves.toBeNull();
      expect(mocks.saveProgress).toHaveBeenCalledTimes(2);
    });

    it("refuses a Project patch queued after Back to Git", async () => {
      const tree = capturePage("project");
      mocks.saveProgress.mockResolvedValueOnce(progressAt(2, "git"));
      const { saveDraft, onBack } = projectStep(tree());
      onBack(1);
      await expect(saveDraft({ slug: "late" }, 1)).resolves.toBeNull();
      expect(mocks.saveProgress).toHaveBeenCalledExactlyOnceWith({ step: "git", revision: 1 });
    });

    it("sends Connect a runtime to the runtime's step from the Project form's flush", async () => {
      const tree = capturePage("project");
      mocks.saveProgress.mockResolvedValueOnce(progressAt(2, "connect"));
      const { onConnectRuntime } = projectStep(tree());
      onConnectRuntime(1);
      await vi.waitFor(() => {
        expect(mocks.saveProgress).toHaveBeenCalledExactlyOnceWith({
          step: "connect",
          revision: 1,
        });
      });
    });

    /** A Continue or Create action: current until ended. */
    function action() {
      const state = { alive: true };
      return { state, guard: { current: () => state.alive } };
    }
    function holdFirstSave(result: ReturnType<typeof progressAt>) {
      const held = Promise.withResolvers<object>();
      mocks.saveProgress.mockReturnValueOnce(held.promise);
      return () => {
        held.resolve(result);
      };
    }

    it("drops a guarded Git save queued behind a held one once its action ended", async () => {
      const tree = capturePage("git");
      const release = holdFirstSave(progressAt(2, "git"));
      const { save } = gitStep(tree());
      const first = save({ draft: { repoUrl: "https://github.com/acme/one" } }, 1);
      await vi.waitFor(() => {
        expect(mocks.saveProgress).toHaveBeenCalledOnce();
      });
      const continued = action();
      const flush = save(
        { draft: { repoUrl: "https://github.com/acme/abandoned" } },
        1,
        undefined,
        continued.guard,
      );
      continued.state.alive = false;
      release();
      await expect(first).resolves.toBe(2);
      await expect(flush).resolves.toBeNull();
      expect(mocks.saveProgress).toHaveBeenCalledOnce();
    });

    function projectForm(tree: ReactNode) {
      const form = jsxNodes<Parameters<typeof ProjectCreateForm>[0] & { children?: ReactNode }>(
        tree,
      ).find((node) => node.type === ProjectCreateForm);
      if (!form) throw new Error("Missing Project step");
      return form.props;
    }

    it("refuses Skip on the mounted form after another save adopts newer progress", async () => {
      const tree = capturePage("project");
      const mounted = projectForm(tree());
      const revision = mounted.onboarding?.revision();
      if (revision === undefined) throw new Error("Missing mounted revision");
      mocks.cachedRevision = 5;
      await expect(projectStep(tree()).saveDraft({ slug: "old" }, revision)).resolves.toBeNull();
      expect(revision).toBe(1);
      expect(mounted.onboarding?.revision()).toBe(5);
      // The queue adopted the external draft but this mounted form still shows revision 1.
      mounted.onCancel?.(revision);
      await vi.waitFor(() => {
        expect(
          mocks.invalidateBootstrap.mock.calls.length + mocks.saveProgress.mock.calls.length,
        ).toBeGreaterThan(0);
      });
      expect(mocks.saveProgress).not.toHaveBeenCalled();
      expect(mocks.invalidateBootstrap).toHaveBeenCalledOnce();
      expect(mocks.push).not.toHaveBeenCalled();
    });

    it("refuses a queued Skip once another tab's newer Project status arrived, without leaving", async () => {
      const tree = capturePage("project");
      const release = holdFirstSave(progressAt(2, "project"));
      const { saveDraft } = projectStep(tree());
      void saveDraft({ slug: "one" }, 1);
      await vi.waitFor(() => {
        expect(mocks.saveProgress).toHaveBeenCalledOnce();
      });
      projectForm(tree()).onCancel?.(1);
      mocks.cachedRevision = 5;
      release();
      await vi.waitFor(() => {
        expect(mocks.invalidateBootstrap).toHaveBeenCalledOnce();
      });
      expect(mocks.saveProgress).toHaveBeenCalledOnce();
      expect(mocks.push).not.toHaveBeenCalled();
    });

    it("keeps the form usable after a Skip that failed before commit, and never sends the abandoned flush", async () => {
      const tree = capturePage("project");
      const release = holdFirstSave(progressAt(2, "project"));
      const { saveDraft } = projectStep(tree());
      void saveDraft({ slug: "one" }, 1);
      await vi.waitFor(() => {
        expect(mocks.saveProgress).toHaveBeenCalledOnce();
      });
      const abandoned = action();
      const flush = saveDraft({ slug: "abandoned" }, 1, abandoned.guard);
      // Skip ends the pending Create, then asks to complete setup.
      abandoned.state.alive = false;
      mocks.saveProgress.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      projectForm(tree()).onCancel?.(1);
      release();
      await expect(flush).resolves.toBeNull();
      await vi.waitFor(() => {
        expect(mocks.saveProgress).toHaveBeenCalledTimes(2);
      });
      // The refresh shows the same revision: setup is still in progress here.
      mocks.saveProgress.mockResolvedValueOnce(progressAt(3, "project"));
      const created = action();
      await expect(saveDraft({ slug: "later" }, 2, created.guard)).resolves.toBe(3);
      expect(mocks.saveProgress.mock.calls).toEqual([
        [{ draft: { slug: "one" }, revision: 1 }],
        [{ complete: true, revision: 2 }],
        [{ draft: { slug: "later" }, revision: 2 }],
      ]);
      expect(mocks.push).not.toHaveBeenCalled();
    });

    it("publishes no direct status read older than the progress already shown", async () => {
      const tree = capturePage("project");
      mocks.saveProgress.mockResolvedValueOnce(progressAt(4, "project"));
      const { saveDraft, reconcile } = projectStep(tree());
      const read = Promise.withResolvers<object>();
      mocks.statusRead.mockReturnValueOnce(read.promise);
      const settled = reconcile();
      // The edited draft saved and rendered while the read was out.
      await expect(saveDraft({ slug: "edited" }, 1)).resolves.toBe(4);
      mocks.statusSetData.mockClear();
      read.resolve({
        isFirstRun: false,
        progress: { ...progressAt(2, "project"), accountId: "a" },
      });
      await expect(settled).resolves.toBe("superseded");
      expect(mocks.statusSetData).not.toHaveBeenCalled();
    });

    it("waits for the page's status read queued behind its own and publishes nothing older", async () => {
      const tree = capturePage("project");
      const { reconcile } = projectStep(tree());
      const read = Promise.withResolvers<object>();
      mocks.statusRead.mockReturnValueOnce(read.promise);
      const page = Promise.withResolvers<undefined>();
      mocks.statusFetch.mockImplementationOnce(() =>
        page.promise.then(() => {
          mocks.cachedRevision = 4;
          mocks.statusFetching = false;
        }),
      );
      const settled = reconcile();
      await vi.waitFor(() => {
        expect(mocks.statusRead).toHaveBeenCalledOnce();
      });
      // The page read the status again after this read went out.
      mocks.statusFetching = true;
      mocks.statusSetData.mockClear();
      read.resolve({
        isFirstRun: false,
        progress: { ...progressAt(3, "project"), accountId: "a" },
      });
      await vi.waitFor(() => {
        expect(mocks.statusFetch).toHaveBeenCalledOnce();
      });
      expect(mocks.statusSetData).not.toHaveBeenCalled();
      page.resolve(undefined);
      // That read answered newer progress, so this one is dropped.
      await expect(settled).resolves.toBe("superseded");
      expect(mocks.statusSetData).not.toHaveBeenCalled();
      expect(mocks.statusRead).toHaveBeenCalledOnce();
    });

    it("keeps Project when a status read sent at Git answers after Skip saved it", async () => {
      capturePage("git");
      const sharing = mocks.statusSharing;
      if (!sharing) throw new Error("The page passed no status settlement");
      const client = new QueryClient();
      const queryKey = [["bootstrap", "status"], { type: "query" }];
      const git = { isFirstRun: false, progress: { ...progressAt(2, "git"), accountId: "a" } };
      const project = {
        isFirstRun: false,
        progress: { ...progressAt(3, "project"), accountId: "a" },
      };
      client.setQueryData(queryKey, git);
      // Returning to the tab at Git reads the status; its answer is computed at Git and held.
      const focus = Promise.withResolvers<StatusFixture>();
      const observer = new QueryObserver(client, {
        queryKey,
        queryFn: () => focus.promise,
        structuralSharing: (cached, next) =>
          sharing(cached as StatusFixture | undefined, next as StatusFixture),
        staleTime: Infinity,
      });
      const unsubscribe = observer.subscribe(() => undefined);
      const refreshed = observer.refetch();
      // Skip saves, and its answer publishes the Project step.
      client.setQueryData(queryKey, project);
      focus.resolve(git);
      await refreshed;
      // The older answer landed last, and Project stays on screen with its draft.
      expect(client.getQueryData(queryKey)).toStrictEqual(project);
      expect(observer.getCurrentResult().data).toStrictEqual(project);
      // Completion stands the same way: no progress read after it brings a step back.
      const completed = { isFirstRun: false, progress: null };
      client.setQueryData(queryKey, completed);
      client.setQueryData(queryKey, project);
      expect(client.getQueryData(queryKey)).toStrictEqual(completed);
      unsubscribe();
      client.clear();
    });

    it("never replaces a completed status with an older progress read", async () => {
      const tree = capturePage("project");
      const { reconcile } = projectStep(tree());
      mocks.onboardingCompleted = true;
      mocks.statusRead.mockResolvedValueOnce({
        isFirstRun: false,
        progress: { ...progressAt(3, "project"), accountId: "a" },
      });
      await expect(reconcile()).resolves.toBe("superseded");
      expect(mocks.statusSetData).not.toHaveBeenCalled();
      mocks.statusRead.mockResolvedValueOnce({ isFirstRun: false, progress: null });
      await expect(reconcile()).resolves.toBe("completed");
      expect(mocks.statusSetData).toHaveBeenCalledExactlyOnceWith(undefined, {
        isFirstRun: false,
        progress: null,
      });
    });

    it("refuses Back bound to a revision another save advanced, and refreshes", async () => {
      const tree = capturePage("project");
      mocks.saveProgress.mockResolvedValueOnce(progressAt(2, "project"));
      const { saveDraft, onBack } = projectStep(tree());
      await expect(saveDraft({ slug: "one" }, 1)).resolves.toBe(2);
      onBack(1);
      await vi.waitFor(() => {
        expect(mocks.invalidateBootstrap).toHaveBeenCalledOnce();
      });
      expect(mocks.saveProgress).toHaveBeenCalledOnce();
    });
  });
});

describe("Git personal access tokens", () => {
  const accountId = "a";
  const integrationId = "0a1b2c3d-4e5f-4000-8000-000000000001";
  const origin = "https://gitlab.example.test";
  const ok = { isError: false, error: null, isFetchedAfterMount: true };
  const plaintext = "ghp_plaintextSecret0001";

  function repo(path: string) {
    const coordinates = repositoryCoordinates(`${origin}/${path}`);
    return {
      forgeRepoId: String(100 + path.length),
      repoUrl: coordinates.repoUrl,
      repoUrlKey: coordinates.repoUrlKey,
      verifiedAt: "2026-12-15T09:00:00.000Z",
      membershipExpiresAt: null,
      membershipExpired: false,
    };
  }

  function patDetail(overrides: Partial<GitPatDetail> = {}): GitPatDetail {
    return {
      id: integrationId,
      gitProvider: "gitlab",
      origin,
      owner: { login: "alice", email: null },
      secretLast4: "wxyz",
      expiresAt: "2027-06-01T00:00:00.000Z",
      status: "verified",
      healthCheckedAt: new Date("2026-12-15T09:00:00.000Z"),
      accessMode: "selected_projects",
      grantedProjectIds: ["p1"],
      coverage: [repo("acme/api")],
      lifecycleRevision: 3,
      accessRevision: 5,
      impact: [
        {
          projectId: "p1",
          projectSlug: "api",
          remoteId: "r1",
          remoteName: "origin",
          repoUrl: `${origin}/acme/api`,
        },
      ],
      unavailableGrants: [],
      ...overrides,
    };
  }

  /** A response the server never sent: a tRPC client error without a shape. */
  function transportFailure() {
    return new TRPCClientError("fetch failed");
  }

  /** `disabled` of the rendered `<button data-testid=…>`, read from markup. */
  function buttonDisabled(html: string, id: string): boolean {
    const tag = new RegExp(`<button[^>]*data-testid="${id}"[^>]*>`, "u").exec(html)?.[0];
    if (!tag) throw new Error(`Missing button ${id}`);
    return tag.includes('disabled=""');
  }

  /** Markup text with the entities React escapes decoded. */
  function plain(html: string): string {
    return text(html).replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
  }

  /** A session storage for one test: a lost create's flag outlives a reload in it. */
  function memoryStorage(): Storage {
    const items = new Map<string, string>();
    return {
      get length() {
        return items.size;
      },
      key: (index: number) => [...items.keys()][index] ?? null,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        items.set(key, value);
      },
      removeItem: (key: string) => {
        items.delete(key);
      },
      clear: () => {
        items.clear();
      },
    };
  }

  /** The text of a JSX subtree, without rendering its components. */
  function nodeText(node: ReactNode): string {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map((child: ReactNode) => nodeText(child)).join("");
    if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
    return "";
  }

  function patRefusal(message: string, code = "PRECONDITION_FAILED") {
    return new TRPCClientError(message, {
      result: { error: { code: -32600, message, data: { code, httpStatus: 412 } } },
    });
  }

  /** Runs every already-queued promise continuation (no timer involved). */
  const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  interface Props {
    children?: ReactNode;
    id?: string;
    value?: string;
    error?: string | null;
    disabled?: boolean;
    open?: boolean;
    title?: ReactNode;
    action?: ReactNode;
    "data-testid"?: string;
    rows?: { id: number; value: string }[];
    errors?: (string | null)[];
    onChange?: (value: never) => void;
    onClick?: (event?: { preventDefault: () => void }) => void;
    onSubmit?: (event: { preventDefault: () => void }) => void;
    onModeChange?: (mode: "all_projects" | "selected_projects") => void;
    onProjectChange?: (projectId: string, checked: boolean) => void;
    onSelectedChange?: (selected: Set<string>) => void;
    selected?: ReadonlySet<string>;
    pending?: boolean;
    onRetry?: () => void;
    onReload?: () => void;
    onReview?: () => void;
    onStale?: () => void;
    onOpenChange?: (open: boolean) => void;
    onCancel?: () => void;
    cancelDisabled?: boolean;
    checking?: boolean;
    retrying?: boolean;
    fence?: { addAnyway: () => void };
    calloutRef?: { current: object | null };
    reloadRef?: { current: object | null };
    onCheck?: () => void;
    onReturn?: () => void;
    repairOutcome?: string | null;
    projectsFailed?: { retrying: boolean; onRetry: () => void } | null;
    projectsRetry?: { retrying: boolean; onRetry: () => void };
    label?: string;
    projects?: readonly { id: string; slug: string }[];
    notice?: string | null;
    actions?: GitPatDetailActions;
    busy?: boolean;
    impact?: object;
  }

  function mount<P extends object>(component: (props: P) => ReactNode, props: P) {
    // Each mount keeps its own hook slots, so an earlier mount can render again
    // (or settle its async work) after a later one opened.
    const values: NonNullable<typeof mocks.stateValues> = new Map();
    mocks.stateValues = values;
    let tree: ReactNode = null;
    function Capture() {
      mocks.stateValues = values;
      mocks.stateCursor = 0;
      tree = component(props);
      return tree;
    }
    const html = () => renderToStaticMarkup(createElement(Capture));
    const root = () => {
      html();
      return tree as ReactElement<Props>;
    };
    const nodes = () => jsxNodes<Props>(root());
    const find = (predicate: (props: Props, node: ReactElement<Props>) => boolean) => {
      const node = nodes().find((entry) => predicate(entry.props, entry));
      if (!node) throw new Error("Missing node");
      return node;
    };
    const testId = (id: string) => find((props) => props["data-testid"] === id).props;
    /** Renders once and runs that render's effects; returns their cleanups. */
    const effects = () => {
      mocks.captureEffects = true;
      mocks.effects = [];
      try {
        html();
      } finally {
        mocks.captureEffects = false;
      }
      const cleanups = mocks.effects.map((effect) => effect());
      mocks.effects = [];
      return () => {
        for (const cleanup of cleanups.reverse()) cleanup?.();
      };
    };
    /** The tree's effects, then their cleanups: the mount it had, then its unmount. */
    const unmount = () => {
      effects()();
    };
    return { html, root, nodes, find, testId, effects, unmount };
  }

  beforeEach(() => {
    resetGitPatFences();
    mocks.liveStores = true;
    mocks.viewer = { id: "admin-1", name: "Admin", email: "admin@example.test", image: null };
    mocks.pat.subview = {
      entryId: 7,
      open: vi.fn(),
      push: vi.fn(),
      pop: vi.fn(),
      close: vi.fn(),
      updateHeader: vi.fn(),
      isOpen: true,
    };
    mocks.pat.get = { data: patDetail(), ...ok };
    mocks.pat.list = { data: [], isLoading: false, isError: false, refetch: vi.fn() };
    mocks.pat.projects = { data: [{ id: "p1", slug: "api", repoUrl: null }], isLoading: false };
    for (const fn of [
      mocks.pat.probe,
      mocks.pat.create,
      mocks.pat.refresh,
      mocks.pat.setAccess,
      mocks.pat.remove,
      mocks.pat.editRepositories,
      mocks.pat.replace,
      mocks.pat.previewImpact,
      mocks.pat.getData,
      mocks.pat.listData,
      mocks.pat.projectsData,
      mocks.pat.setListData,
      mocks.pat.removeQueries,
    ])
      fn.mockReset();
    for (const fn of [mocks.pat.confirm, mocks.pat.confirmList, mocks.pat.confirmProjects])
      fn.mockReset().mockResolvedValue(undefined);
    for (const fn of [
      mocks.pat.invalidateGet,
      mocks.pat.invalidateList,
      mocks.pat.invalidateForProject,
    ])
      fn.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    mocks.stateValues = null;
    mocks.liveStores = false;
    for (const unsubscribe of mocks.storeSubscriptions ?? []) unsubscribe();
    mocks.storeSubscriptions = null;
    mocks.viewer = null;
    mocks.pat.subview = null;
    mocks.pat.projects = null;
    resetGitPatFences();
  });

  it("keeps admin detail and impact out of the persisted cache, but not the member list", () => {
    expect(isNonPersistedQuery([["accountGitPat", "get"], { input: {}, type: "query" }])).toBe(
      true,
    );
    expect(
      isNonPersistedQuery([["accountGitPat", "previewImpact"], { input: {}, type: "query" }]),
    ).toBe(true);
    expect(isNonPersistedQuery([["accountGitPat", "list"], { input: {}, type: "query" }])).toBe(
      false,
    );
  });

  it.each([
    "git_pat_invalid_token",
    "git_pat_invalid_repositories",
    "git_pat_invalid_grants",
    "git_pat_changed",
    "git_pat_admin_required",
    "git_pat_member_required",
    "integration_not_found",
    "transient",
    "git_pat_runtime_required",
    "unverified",
    "git_pat_membership_expired",
    "public_write_unverified",
    "write_denied",
    "repository_identity_mismatch",
    "credential_rejected",
    "git_pat_expired",
    "git_pat_disabled",
  ])("maps %s to copy for both providers", (code) => {
    for (const provider of ["github", "gitlab"] as const) {
      const message = gitPatErrorMessage(code, provider);
      expect(message).not.toContain(code);
      expect(message).toMatch(/\.$/u);
    }
  });

  it("phrases verification refusals as provider requirements", () => {
    expect(gitPatErrorMessage("unverified", "github")).toContain("classic token (ghp_…)");
    expect(gitPatErrorMessage("unverified", "github")).toContain("fine-grained tokens");
    expect(gitPatErrorMessage("unverified", "gitlab")).toContain("not a service account bot");
    expect(gitPatErrorMessage("unverified", "gitlab")).toContain("Developer or higher");
    expect(gitPatErrorMessage("unverified", "gitlab")).toContain("shared group");
    expect(gitPatErrorMessage("public_write_unverified", "github")).toContain(
      "public GitHub repositories cannot be verified yet",
    );
    expect(gitPatErrorMessage("git_pat_runtime_required", "github")).toContain("connected runtime");
    expect(gitPatErrorMessage("transient", "gitlab")).toContain("Try again");
    expect(gitPatErrorMessage("credential_rejected", "gitlab")).toContain("GitLab rejected");
  });

  it("validates repository URLs before any request", () => {
    const check = validateRepoUrls("gitlab", [
      "http://gitlab.example.test/acme/api",
      "https://gitlab.example.test/acme/web",
      "https://gitlab.other.test/acme/web",
      "https://github.com/acme/api",
      "https://gitlab.example.test/acme/WEB",
      "",
    ]);
    expect(check.ok).toBe(false);
    expect(check.errors).toEqual([
      "Use an HTTPS URL.",
      null,
      "All repositories must be on https://gitlab.example.test. Add a separate token for another host.",
      "This is a GitHub repository. Choose GitHub as the provider.",
      "This repository is already listed.",
      "Enter a repository URL.",
    ]);
    expect(validateRepoUrls("github", ["https://gitlab.com/acme/api"]).errors[0]).toContain(
      "Not a github.com repository",
    );
    expect(validateRepoUrls("gitlab", ["https://gitlab.com/acme/api"], origin).errors[0]).toBe(
      `This token is for ${origin}. Add a separate token for another host.`,
    );
    const many = Array.from({ length: 51 }, (_, index) => `${origin}/acme/r${String(index)}`);
    expect(validateRepoUrls("gitlab", many).formError).toContain("at most 50");
    expect(validateRepoUrls("gitlab", many.slice(0, 50))).toMatchObject({ ok: true, origin });
  });

  describe("add form", () => {
    const proof = {
      gitProvider: "github" as const,
      origin: "https://github.com",
      owner: { login: "alice", email: null },
      expiresAt: null,
      coverage: [
        {
          forgeRepoId: "1",
          repoUrl: "https://github.com/acme/api",
          repoUrlKey: "github.com/acme/api",
          verifiedAt: "2026-12-15T09:00:00.000Z",
        },
      ],
    };

    function mountAdd() {
      const view = mount(GitPatAddSubview, { accountId, onDone: vi.fn() });
      const fill = () => {
        (view.find((props) => props.id === "git-pat-token").props.onChange as (v: string) => void)(
          plaintext,
        );
        (
          view.find((props) => props.rows !== undefined).props.onChange as (
            rows: { id: number; value: string }[],
          ) => void
        )([{ id: 0, value: "https://github.com/acme/api" }]);
      };
      const verify = () => {
        view.testId("settings-git-pat-verify").onClick?.();
      };
      const saveDisabled = () =>
        view.find((_, node) => node.type === SettingsFormActions).props.disabled;
      const submit = () => {
        view
          .find((props) => props.onSubmit !== undefined)
          .props.onSubmit?.({
            preventDefault: vi.fn(),
          });
      };
      return { ...view, fill, verify, saveDisabled, submit };
    }

    it("verifies with a sealed token and never sends the plaintext", async () => {
      mocks.pat.probe.mockResolvedValue(proof);
      const form = mountAdd();
      expect(form.saveDisabled()).toBe(true);
      form.fill();
      form.verify();
      await vi.waitFor(() => {
        expect(text(form.html())).toContain("@alice");
      });
      const sent = mocks.pat.probe.mock.calls[0]?.[0] as object;
      expect(sent).toMatchObject({
        accountId,
        gitProvider: "github",
        repoUrls: ["https://github.com/acme/api"],
        token: { envelope: TEST_SEALED_ENVELOPE, last4: "0001" },
      });
      expect(JSON.stringify(sent)).not.toContain(plaintext);
      expect(text(form.html())).toContain("Not reported");
      expect(form.saveDisabled()).toBe(false);
    });

    it("drops a verification that resolves after the draft changed", async () => {
      const late = deferred<typeof proof>();
      mocks.pat.probe.mockReturnValue(late.promise);
      const form = mountAdd();
      form.fill();
      form.verify();
      await vi.waitFor(() => {
        expect(mocks.pat.probe).toHaveBeenCalledOnce();
      });
      (form.find((props) => props.id === "git-pat-token").props.onChange as (v: string) => void)(
        "ghp_another",
      );
      late.resolve(proof);
      await late.promise;
      await Promise.resolve();
      expect(text(form.html())).not.toContain("@alice");
      expect(form.saveDisabled()).toBe(true);
    });

    it("creates with all_projects access and closes its own entry", async () => {
      mocks.pat.probe.mockResolvedValue(proof);
      mocks.pat.create.mockResolvedValue({ integrationId });
      const success = vi.spyOn(toast, "success").mockImplementation(() => "");
      try {
        const form = mountAdd();
        form.fill();
        form.verify();
        await vi.waitFor(() => {
          expect(form.saveDisabled()).toBe(false);
        });
        form
          .find((_, node) => node.type === ProjectAccessControls)
          .props.onModeChange?.("all_projects");
        form.submit();
        await vi.waitFor(() => {
          expect(mocks.pat.subview?.close).toHaveBeenCalledWith(7);
        });
        expect(mocks.pat.create.mock.calls[0]?.[0]).toStrictEqual({
          accountId,
          gitProvider: "github",
          repoUrls: ["https://github.com/acme/api"],
          token: { envelope: TEST_SEALED_ENVELOPE, last4: "0001" },
          access: { mode: "all_projects" },
        });
        expect(success).toHaveBeenCalledWith("Personal access token added");
        expect(mocks.pat.invalidateList).toHaveBeenCalledWith({ accountId });
        expect(form.find((props) => props.id === "git-pat-token").props.value).toBe("");
      } finally {
        success.mockRestore();
      }
    });

    it("keeps the draft and shows the refusal when create fails", async () => {
      mocks.pat.probe.mockResolvedValue(proof);
      mocks.pat.create.mockRejectedValue(patRefusal("credential_rejected"));
      const form = mountAdd();
      form.fill();
      form.verify();
      await vi.waitFor(() => {
        expect(form.saveDisabled()).toBe(false);
      });
      form.submit();
      await vi.waitFor(() => {
        expect(form.testId("settings-git-pat-error").children).toContain(
          "GitHub rejected the token.",
        );
      });
      expect(form.html()).not.toContain("settings-git-pat-verify-error");
      expect(form.find((props) => props.id === "git-pat-token").props.value).toBe(plaintext);
      expect(form.saveDisabled()).toBe(false);
      expect(mocks.pat.subview?.close).not.toHaveBeenCalled();
    });

    it("shows the probe refusal beside Verify, above the project picker", async () => {
      mocks.pat.probe.mockRejectedValue(patRefusal("public_write_unverified"));
      const form = mountAdd();
      form.fill();
      form.verify();
      await vi.waitFor(() => {
        expect(form.html()).toContain('data-testid="settings-git-pat-verify-error"');
      });
      const html = form.html();
      expect(form.testId("settings-git-pat-verify-error").children).toContain(
        "public GitHub repositories cannot be verified yet",
      );
      expect(html.indexOf("settings-git-pat-verify-error")).toBeLessThan(
        html.indexOf("settings-git-pat-add-access"),
      );
      expect(html).not.toContain('data-testid="settings-git-pat-error"');
      expect(form.saveDisabled()).toBe(true);
    });

    it("never offers a project pending deletion as a grant", () => {
      mocks.pat.projects = {
        data: [
          { id: "p1", slug: "api", repoUrl: null, deletion: null },
          { id: "p2", slug: "old", repoUrl: null, deletion: { state: "blocked" } },
        ],
        isLoading: false,
      };
      const form = mountAdd();
      const controls = form.find((_, node) => node.type === ProjectAccessControls)
        .props as Props & { projects: { id: string }[] };
      expect(controls.projects.map((project) => project.id)).toEqual(["p1"]);
      expect(text(form.html())).toContain("0 of 1 selected");
    });

    it("waits for the account's projects instead of freezing an empty picker", () => {
      mocks.pat.projects = { data: undefined, isLoading: true };
      const form = mountAdd();
      expect(form.html()).toContain('data-testid="settings-git-pat-projects-loading"');
      expect(form.nodes().some((node) => node.type === ProjectAccessControls)).toBe(false);
      expect(form.saveDisabled()).toBe(true);
      mocks.pat.projects = {
        data: [
          { id: "p1", slug: "api", repoUrl: null },
          { id: "p2", slug: "web", repoUrl: null },
        ],
        isLoading: false,
      };
      const controls = form.find((_, node) => node.type === ProjectAccessControls)
        .props as Props & {
        projects: { id: string }[];
      };
      expect(controls.projects.map((project) => project.id)).toEqual(["p1", "p2"]);
      expect(text(form.html())).toContain("0 of 2 selected");
    });

    it("tells a failed project read from an empty organization and retries it, keeping the draft", async () => {
      const refetch = vi.fn();
      mocks.pat.probe.mockResolvedValue(proof);
      mocks.pat.projects = { data: undefined, isLoading: false, isError: true, refetch };
      const form = mountAdd();
      form.fill();
      form.verify();
      await vi.waitFor(() => {
        expect(form.html()).toContain("settings-git-pat-verified");
      });
      expect(form.html()).toContain('data-testid="settings-git-pat-projects-error"');
      expect(text(form.html())).not.toContain("0 of 0 selected");
      expect(form.nodes().some((node) => node.type === ProjectAccessControls)).toBe(false);
      expect(form.saveDisabled()).toBe(true);
      const failed = () =>
        form.find((props) => typeof props.onRetry === "function").props as Props & {
          retrying: boolean;
        };
      failed().onRetry?.();
      expect(refetch).toHaveBeenCalledOnce();
      mocks.pat.projects = { ...mocks.pat.projects, isFetching: true };
      expect(failed().retrying).toBe(true);
      mocks.pat.projects = { data: [{ id: "p1", slug: "api", repoUrl: null }], isLoading: false };
      expect(form.html()).not.toContain("settings-git-pat-projects-error");
      expect(text(form.html())).toContain("0 of 1 selected");
      expect(form.find((props) => props.id === "git-pat-token").props.value).toBe(plaintext);
      expect(form.saveDisabled()).toBe(false);
    });

    const saveActions = (view: ReturnType<typeof mountAdd>) =>
      view.find((_, node) => node.type === SettingsFormActions).props;
    const tokenField = (view: ReturnType<typeof mountAdd>) =>
      view.find((props) => props.id === "git-pat-token").props;
    async function verifyDraft(view: ReturnType<typeof mountAdd>) {
      view.fill();
      view.verify();
      await vi.waitFor(() => {
        expect(view.html()).toContain('data-testid="settings-git-pat-verified"');
      });
    }
    /** Clicks a button of the form's create-fence callout. */
    function clickFence(view: ReturnType<typeof mountAdd>, id: string) {
      const callout = view.find((props) => props.fence !== undefined);
      const button = jsxNodes<Props>(callChild(callout)).find(
        (node) => node.props["data-testid"] === id,
      );
      if (!button?.props.onClick) throw new Error(`Missing ${id}`);
      button.props.onClick();
    }
    /** The opaque session flag a lost create leaves for the signed-in admin. */
    const createFlag = (viewerId = "admin-1") =>
      `unc.sessionFlag:${viewerId}:gitPatCreate:${accountId}`;
    /** Clicks a button of the Integrations list's create notice. */
    function clickNotice(view: ReturnType<typeof mount>, id: string) {
      view.testId(id).onClick?.();
    }

    it.each([
      ["after the drop was shown", true],
      ["in the render that drops it", false],
    ] as const)(
      "drops a selected project that leaves the live list and sends only live ones (%s)",
      async (_when, shown) => {
        mocks.pat.probe.mockResolvedValue(proof);
        mocks.pat.create.mockResolvedValue({ integrationId });
        const success = vi.spyOn(toast, "success").mockImplementation(() => "");
        try {
          mocks.pat.projects = {
            data: [
              { id: "p1", slug: "api", repoUrl: null },
              { id: "p2", slug: "web", repoUrl: null },
            ],
            isLoading: false,
          };
          const form = mountAdd();
          await verifyDraft(form);
          form
            .find((_, node) => node.type === ProjectAccessControls)
            .props.onSelectedChange?.(new Set(["p1", "p2"]));
          expect(form.testId("settings-git-pat-add-count").children).toBe("2 of 2 selected");
          mocks.pat.projects = {
            data: [{ id: "p1", slug: "api", repoUrl: null }],
            isLoading: false,
          };
          if (shown) {
            // The render that sees the shorter list counts only live projects.
            expect(form.testId("settings-git-pat-add-count").children).toBe("1 of 1 selected");
            expect(
              nodeText(form.find((props) => props["data-testid"] === "settings-git-pat-dropped")),
            ).toBe("Removed web from the selection: it is no longer available.");
            expect(
              form.find((_, node) => node.type === ProjectAccessControls).props.selected,
            ).toEqual(new Set(["p1"]));
            expect(form.html()).toContain('data-testid="settings-git-pat-verified"');
            expect(tokenField(form).value).toBe(plaintext);
            expect(form.saveDisabled()).toBe(false);
          }
          form.submit();
          await drain();
          expect(mocks.pat.create).toHaveBeenCalledOnce();
          expect(mocks.pat.create.mock.calls[0]?.[0]).toMatchObject({
            access: { mode: "selected_projects", projectIds: ["p1"] },
          });
        } finally {
          success.mockRestore();
        }
      },
    );

    it("refuses a project read in error even when the cache still holds projects", async () => {
      mocks.pat.probe.mockResolvedValue(proof);
      mocks.pat.projects = {
        data: [{ id: "p1", slug: "api", repoUrl: null }],
        isLoading: false,
        isError: true,
        isFetching: false,
        refetch: vi.fn(),
      };
      const form = mountAdd();
      await verifyDraft(form);
      const html = form.html();
      expect(html).toContain('data-testid="settings-git-pat-projects-error"');
      expect(text(html)).not.toContain("of 1 selected");
      expect(form.nodes().some((node) => node.type === ProjectAccessControls)).toBe(false);
      expect(form.saveDisabled()).toBe(true);
      form.submit();
      await drain();
      expect(mocks.pat.create).not.toHaveBeenCalled();
    });

    it("locks Cancel and the token while its create is on its way", async () => {
      mocks.pat.probe.mockResolvedValue(proof);
      const created = deferred<{ integrationId: string }>();
      mocks.pat.create.mockReturnValue(created.promise);
      const success = vi.spyOn(toast, "success").mockImplementation(() => "");
      try {
        const form = mountAdd();
        await verifyDraft(form);
        expect(saveActions(form).cancelDisabled).toBe(false);
        expect(tokenField(form).disabled).toBe(false);
        form.submit();
        expect(mocks.pat.create).toHaveBeenCalledOnce();
        expect(saveActions(form)).toMatchObject({ pending: true, cancelDisabled: true });
        expect(tokenField(form).disabled).toBe(true);
        expect(form.html()).toContain('data-testid="settings-git-pat-dispatched"');
        created.resolve({ integrationId });
        await drain();
        expect(saveActions(form).cancelDisabled).toBe(false);
        expect(mocks.pat.subview?.close).toHaveBeenCalledWith(7);
      } finally {
        success.mockRestore();
      }
    });

    it("rechecks the projects after a refusal for grants, keeping the verified draft", async () => {
      mocks.pat.probe.mockResolvedValue(proof);
      mocks.pat.create.mockRejectedValue(patRefusal("git_pat_invalid_grants", "BAD_REQUEST"));
      const recheck = deferred<undefined>();
      mocks.pat.confirmProjects.mockReturnValueOnce(recheck.promise);
      const form = mountAdd();
      await verifyDraft(form);
      form.submit();
      await drain();
      expect(mocks.pat.confirmProjects).toHaveBeenCalledOnce();
      expect(form.html()).toContain('data-testid="settings-git-pat-rechecking"');
      expect(form.saveDisabled()).toBe(true);
      recheck.reject(new Error("offline"));
      await drain();
      const html = form.html();
      expect(html).not.toContain("settings-git-pat-rechecking");
      expect(html).toContain('data-testid="settings-git-pat-projects-error"');
      expect(form.saveDisabled()).toBe(true);
      expect(html).toContain('data-testid="settings-git-pat-verified"');
      expect(tokenField(form).value).toBe(plaintext);
      // Only a confirmed read lets the admin review the selection and save again.
      form.find((props) => typeof props.onRetry === "function").props.onRetry?.();
      await drain();
      expect(mocks.pat.confirmProjects).toHaveBeenCalledTimes(2);
      expect(form.testId("settings-git-pat-error").children).toBe(
        "Review the project selection, then save again.",
      );
      expect(form.saveDisabled()).toBe(false);
      expect(mocks.pat.create).toHaveBeenCalledOnce();
    });

    it("keeps a reopened Add from sending a second create while the first is open", async () => {
      mocks.pat.probe.mockResolvedValue(proof);
      const created = deferred<{ integrationId: string }>();
      mocks.pat.create.mockReturnValue(created.promise);
      const success = vi.spyOn(toast, "success").mockImplementation(() => "");
      try {
        const first = mountAdd();
        await verifyDraft(first);
        // Verified before the create left: only the fence can stop this one.
        const verifiedEarlier = mountAdd();
        await verifyDraft(verifiedEarlier);
        first.submit();
        expect(mocks.pat.create).toHaveBeenCalledOnce();
        first.unmount();
        const reopened = mountAdd();
        for (const view of [reopened, verifiedEarlier]) {
          expect(view.html()).toContain('data-testid="settings-git-pat-create-pending"');
          expect(view.saveDisabled()).toBe(true);
          view.submit();
        }
        await drain();
        expect(mocks.pat.create).toHaveBeenCalledOnce();
        const notice = mount(GitPatCreateFenceNotice, { accountId });
        expect(notice.html()).toContain('data-testid="settings-git-pat-list-create-pending"');
        created.resolve({ integrationId });
        await drain();
        expect(success).toHaveBeenCalledWith("Personal access token added");
        expect(notice.html()).toBe("");
        expect(reopened.html()).not.toContain("settings-git-pat-create-");
        expect(verifiedEarlier.saveDisabled()).toBe(false);
        // The form that sent it is gone: it does not close what is open now.
        expect(mocks.pat.subview?.close).not.toHaveBeenCalled();
      } finally {
        success.mockRestore();
      }
    });

    it("lifts the create fence on a structured refusal", async () => {
      mocks.pat.probe.mockResolvedValue(proof);
      mocks.pat.create.mockRejectedValue(patRefusal("credential_rejected"));
      const form = mountAdd();
      await verifyDraft(form);
      form.submit();
      await drain();
      expect(form.testId("settings-git-pat-error").children).toContain(
        "GitHub rejected the token.",
      );
      expect(form.saveDisabled()).toBe(false);
      expect(mount(GitPatCreateFenceNotice, { accountId }).html()).toBe("");
      expect(mountAdd().html()).not.toContain("settings-git-pat-create-");
    });

    const lostWarning =
      "A token may have been added, but its response was lost. Reload the token list and look for it before adding another: adding again may create a duplicate token that you'd need to remove.";
    /** Loses the response of a verified draft's create, leaving that form open. */
    async function loseCreate() {
      mocks.pat.probe.mockResolvedValue(proof);
      mocks.pat.create.mockRejectedValueOnce(transportFailure());
      const form = mountAdd();
      await verifyDraft(form);
      form.submit();
      await drain();
      return form;
    }
    const anywayDisabled = (view: { html: () => string }) =>
      buttonDisabled(view.html(), "settings-git-pat-add-anyway");

    it("unlocks Add anyway only after this form's confirmed reload shows the token list", async () => {
      mocks.pat.listData.mockReturnValue([
        { id: "old", gitProvider: "gitlab", status: "verified" },
        { id: integrationId, gitProvider: "github", status: "verified" },
      ]);
      const success = vi.spyOn(toast, "success").mockImplementation(() => "");
      try {
        const form = await loseCreate();
        expect(mocks.pat.create).toHaveBeenCalledOnce();
        let html = form.html();
        expect(html).toContain('data-testid="settings-git-pat-create-unconfirmed"');
        expect(plain(html)).toContain(lostWarning);
        expect(html).not.toContain('data-testid="settings-git-pat-error"');
        expect(form.saveDisabled()).toBe(true);
        // Nothing reviewed yet: the override is locked and pressing it does nothing.
        expect(anywayDisabled(form)).toBe(true);
        clickFence(form, "settings-git-pat-add-anyway");
        expect(form.saveDisabled()).toBe(true);

        // The list's own reload refreshes the list, but this form saw nothing of it.
        const notice = mount(GitPatCreateFenceNotice, { accountId });
        expect(plain(notice.html())).toContain(lostWarning);
        expect(notice.html()).not.toContain("settings-git-pat-add-anyway");
        clickNotice(notice, "settings-git-pat-check-list");
        await drain();
        expect(mocks.pat.confirmList).toHaveBeenCalledOnce();
        expect(anywayDisabled(form)).toBe(true);

        // A failed reload in the form keeps it locked and says so.
        mocks.pat.confirmList.mockRejectedValueOnce(new Error("offline"));
        clickFence(form, "settings-git-pat-check-list");
        await drain();
        html = form.html();
        expect(text(html)).toContain("The token list could not be loaded.");
        expect(html).not.toContain("settings-git-pat-reviewed-list");
        expect(anywayDisabled(form)).toBe(true);
        expect(form.saveDisabled()).toBe(true);

        // A confirmed reload lists every token for review; no row settles anything.
        // Reload keeps its focus while it checks, and a second press sends nothing.
        clickFence(form, "settings-git-pat-check-list");
        expect(buttonDisabled(form.html(), "settings-git-pat-check-list")).toBe(false);
        expect(form.html()).toMatch(
          /aria-disabled="true"[^>]*data-testid="settings-git-pat-check-list"/,
        );
        clickFence(form, "settings-git-pat-check-list");
        await drain();
        expect(mocks.pat.confirmList).toHaveBeenCalledTimes(3);
        html = form.html();
        expect(html).toContain('data-testid="settings-impact-list"');
        expect(plain(html)).toContain("2 tokens on this account");
        expect(plain(html)).toContain("GitLab PAT · old");
        expect(plain(html)).toContain("GitHub PAT · 0a1b2c3d");
        expect(html).toContain('data-testid="settings-git-pat-create-unconfirmed"');
        expect(form.saveDisabled()).toBe(true);
        expect(anywayDisabled(form)).toBe(false);

        clickFence(form, "settings-git-pat-add-anyway");
        html = form.html();
        // Pressed, not disabled: keyboard focus stays on it, ahead of its note.
        expect(anywayDisabled(form)).toBe(false);
        expect(html).toMatch(/aria-pressed="true"[^>]*data-testid="settings-git-pat-add-anyway"/);
        // Forward order: why the form is locked comes before the fields it
        // locks, then reload, the reviewed list, the override and its note.
        const at = (id: string) => html.indexOf(`data-testid="${id}"`);
        expect(at("settings-git-pat-create-unconfirmed")).toBeLessThan(
          at("settings-git-pat-token-section"),
        );
        expect(at("settings-git-pat-check-list")).toBeLessThan(
          at("settings-git-pat-reviewed-list"),
        );
        expect(at("settings-git-pat-reviewed-list")).toBeLessThan(
          at("settings-git-pat-add-anyway"),
        );
        expect(at("settings-git-pat-add-anyway")).toBeLessThan(at("settings-git-pat-override"));
        // The shared warning stays until the send: the list still shows it.
        expect(html).toContain('data-testid="settings-git-pat-create-unconfirmed"');
        expect(html).toContain('data-testid="settings-git-pat-override"');
        expect(plain(notice.html())).toContain(lostWarning);
        expect(form.saveDisabled()).toBe(false);

        mocks.pat.create.mockResolvedValue({ integrationId });
        form.submit();
        form.submit();
        await drain();
        expect(mocks.pat.create).toHaveBeenCalledTimes(2);
        expect(success).toHaveBeenCalledWith("Personal access token added");
        expect(mocks.pat.subview?.close).toHaveBeenCalledWith(7);
        expect(notice.html()).toBe("");
      } finally {
        success.mockRestore();
      }
    });

    /** Stands in for the mounted callout and its Reload, which a static render never attaches. */
    function attachFence(view: ReturnType<typeof mountAdd>) {
      const callout = view.find((props) => props.fence !== undefined).props;
      const scrollIntoView = vi.fn();
      const focus = vi.fn();
      if (!callout.calloutRef || !callout.reloadRef) throw new Error("Missing fence refs");
      callout.calloutRef.current = { scrollIntoView };
      callout.reloadRef.current = { focus };
      return { scrollIntoView, focus };
    }

    it("brings a lost Save's warning into view with focus on Reload, once, only where it was lost", async () => {
      const form = await loseCreate();
      const shown = attachFence(form);
      form.effects();
      // Save is at the end of the form and now locked: the way out comes to the admin.
      expect(shown.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
      expect(shown.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
      // Later renders leave the admin where they are.
      clickFence(form, "settings-git-pat-check-list");
      await drain();
      form.effects();
      expect(shown.scrollIntoView).toHaveBeenCalledOnce();
      expect(shown.focus).toHaveBeenCalledOnce();

      // A reopened Add leads with the warning but takes no focus.
      form.unmount();
      const reopened = mountAdd();
      const opened = attachFence(reopened);
      reopened.effects();
      expect(opened.scrollIntoView).not.toHaveBeenCalled();
      expect(opened.focus).not.toHaveBeenCalled();

      // A refused add-anyway keeps its error beside Save, where the admin is.
      clickFence(reopened, "settings-git-pat-check-list");
      await drain();
      clickFence(reopened, "settings-git-pat-add-anyway");
      mocks.pat.probe.mockResolvedValue(proof);
      await verifyDraft(reopened);
      mocks.pat.create.mockRejectedValueOnce(patRefusal("credential_rejected"));
      reopened.submit();
      await drain();
      expect(reopened.html()).toContain('data-testid="settings-git-pat-error"');
      const refused = attachFence(reopened);
      reopened.effects();
      expect(refused.scrollIntoView).not.toHaveBeenCalled();
      expect(refused.focus).not.toHaveBeenCalled();
    });

    it("leaves a form reopened while Save was on its way where it is when that Save is lost", async () => {
      mocks.pat.probe.mockResolvedValue(proof);
      const created = deferred<{ integrationId: string }>();
      mocks.pat.create.mockReturnValue(created.promise);
      const first = mountAdd();
      await verifyDraft(first);
      first.submit();
      // Back while it is on its way, then Add again.
      first.unmount();
      const reopened = mountAdd();
      expect(reopened.html()).toContain('data-testid="settings-git-pat-create-pending"');
      reopened.effects();
      created.reject(transportFailure());
      await drain();
      expect(plain(reopened.html())).toContain(lostWarning);
      // Only the form whose own Save was lost takes the admin to the warning.
      const shown = attachFence(reopened);
      reopened.effects();
      expect(shown.scrollIntoView).not.toHaveBeenCalled();
      expect(shown.focus).not.toHaveBeenCalled();
    });

    it("keeps the warning when Add anyway is abandoned before a send, across Cancel and a reload", async () => {
      const storage = memoryStorage();
      vi.stubGlobal("window", { sessionStorage: storage });
      const form = await loseCreate();
      clickFence(form, "settings-git-pat-check-list");
      await drain();
      clickFence(form, "settings-git-pat-add-anyway");
      expect(form.saveDisabled()).toBe(false);
      // Cancel: the form goes, its choice with it.
      form.unmount();
      const reopened = mountAdd();
      expect(plain(reopened.html())).toContain(lostWarning);
      expect(reopened.saveDisabled()).toBe(true);
      expect(anywayDisabled(reopened)).toBe(true);
      expect(storage.getItem(createFlag())).toBe("1");

      // A reload of the tab: only the flag is left, and it still locks Add.
      clickFence(reopened, "settings-git-pat-check-list");
      await drain();
      clickFence(reopened, "settings-git-pat-add-anyway");
      resetGitPatFences();
      reopened.unmount();
      const reloaded = mountAdd();
      expect(plain(reloaded.html())).toContain(lostWarning);
      expect(anywayDisabled(reloaded)).toBe(true);
      reloaded.submit();
      await drain();
      expect(mocks.pat.create).toHaveBeenCalledOnce();
    });

    it("keeps the earlier lost create when the add-anyway send is refused", async () => {
      const form = await loseCreate();
      clickFence(form, "settings-git-pat-check-list");
      await drain();
      clickFence(form, "settings-git-pat-add-anyway");
      mocks.pat.create.mockRejectedValueOnce(patRefusal("credential_rejected"));
      form.submit();
      await drain();
      expect(mocks.pat.create).toHaveBeenCalledTimes(2);
      const html = form.html();
      expect(plain(html)).toContain(lostWarning);
      expect(html).not.toContain("settings-git-pat-override");
      // The choice was spent on that send: another needs a new review.
      expect(anywayDisabled(form)).toBe(true);
      expect(form.saveDisabled()).toBe(true);
    });

    it("keeps only an opaque flag for the admin who lost a create, across a reload", async () => {
      const storage = memoryStorage();
      vi.stubGlobal("window", { sessionStorage: storage });
      await loseCreate();
      // Presence only: no host, owner, repository or token ID leaves the page.
      expect(storage.length).toBe(1);
      expect(storage.key(0)).toBe(createFlag());
      expect(storage.getItem(createFlag())).toBe("1");

      // A reload of the tab: nothing in memory, the flag still there.
      resetGitPatFences();
      const reloaded = mountAdd();
      expect(reloaded.html()).toContain('data-testid="settings-git-pat-create-unconfirmed"');
      expect(reloaded.saveDisabled()).toBe(true);

      // Another viewer in the same tab sees nothing of it.
      mocks.viewer = { id: "member-2", name: "Member", email: "m@example.test", image: null };
      expect(mountAdd().html()).not.toContain("settings-git-pat-create-");
      expect(mount(GitPatCreateFenceNotice, { accountId }).html()).toBe("");
    });

    it("drops a viewer's lost create on sign-out, even with the list still subscribed", async () => {
      const storage = memoryStorage();
      vi.stubGlobal("window", { sessionStorage: storage });
      storage.setItem(createFlag(), "1");
      mocks.storeSubscriptions = [];
      // The Integrations list stays mounted and subscribed through the purge.
      const list = mount(GitPatCreateFenceNotice, { accountId });
      expect(list.html()).toContain('data-testid="settings-git-pat-create-unconfirmed"');
      expect(mocks.storeSubscriptions.length).toBeGreaterThan(0);
      await clearAllClientCache();
      expect(storage.length).toBe(0);
      // The same viewer signing back in, in this tab, starts clean.
      expect(mountAdd().html()).not.toContain("settings-git-pat-create-");
      expect(list.html()).toBe("");
    });

    it("records nothing for a create that ends after the session changed", async () => {
      const storage = memoryStorage();
      vi.stubGlobal("window", { sessionStorage: storage });
      mocks.pat.probe.mockResolvedValue(proof);
      const created = deferred<{ integrationId: string }>();
      mocks.pat.create.mockReturnValue(created.promise);
      const form = mountAdd();
      await verifyDraft(form);
      form.submit();
      expect(storage.getItem(createFlag())).toBe("1");
      // Back, then sign out while the create is still on its way.
      form.unmount();
      await clearAllClientCache();
      created.reject(transportFailure());
      await drain();
      expect(storage.length).toBe(0);
      expect(mountAdd().html()).not.toContain("settings-git-pat-create-");
      expect(mount(GitPatCreateFenceNotice, { accountId }).html()).toBe("");
    });

    it("mirrors a pending create to session storage and clears it once it lands", async () => {
      const storage = memoryStorage();
      vi.stubGlobal("window", { sessionStorage: storage });
      mocks.pat.probe.mockResolvedValue(proof);
      const created = deferred<{ integrationId: string }>();
      mocks.pat.create.mockReturnValue(created.promise);
      const success = vi.spyOn(toast, "success").mockImplementation(() => "");
      try {
        const form = mountAdd();
        await verifyDraft(form);
        form.submit();
        expect(storage.getItem(createFlag())).toBe("1");
        created.resolve({ integrationId });
        await drain();
        expect(storage.getItem(createFlag())).toBeNull();
      } finally {
        success.mockRestore();
      }
    });
  });

  describe("detail view", () => {
    function actions(overrides: Partial<GitPatDetailActions> = {}): GitPatDetailActions {
      return {
        accessSource: { read: () => undefined, refresh: vi.fn(() => Promise.resolve()) },
        previewAccess: vi.fn(),
        saveAccess: vi.fn(),
        refresh: vi.fn(() => Promise.resolve()),
        remove: vi.fn(() => Promise.resolve()),
        editRepositories: vi.fn(),
        replaceToken: vi.fn(),
        confirmLatest: vi.fn(() => Promise.resolve(patDetail())),
        repairAccess: vi.fn(() => Promise.resolve()),
        ...overrides,
      };
    }
    const now = new Date("2026-12-15T10:00:00.000Z");

    it("replaces the access editor with Retry while the project read has failed", () => {
      const onRetry = vi.fn();
      const shownWith = (projectsFailed: Props["projectsFailed"]) =>
        mount(GitPatDetailView, {
          detail: patDetail(),
          projects: [],
          projectsFailed,
          actions: actions(),
          now,
        });
      const failed = shownWith({ retrying: false, onRetry });
      expect(failed.nodes().some((node) => node.type === IntegrationProjectAccessSection)).toBe(
        false,
      );
      expect(failed.html()).toContain('data-testid="settings-git-pat-projects-error"');
      expect(failed.html()).toContain('data-testid="settings-git-pat-detail"');
      const ready = shownWith(null);
      expect(ready.nodes().some((node) => node.type === IntegrationProjectAccessSection)).toBe(
        true,
      );
      expect(ready.html()).not.toContain("settings-git-pat-projects-error");
    });

    it("shows the masked suffix, owner, host and coverage without secrets", () => {
      const html = renderToStaticMarkup(
        createElement(GitPatDetailView, {
          detail: patDetail(),
          projects: [],
          actions: actions(),
          now,
        }),
      );
      expect(text(html)).toContain("••••wxyz");
      expect(text(html)).toContain("@alice");
      expect(text(html)).toContain(origin);
      expect(text(html)).toContain("1h ago");
      expect(text(html)).toContain("api· origin");
      expect(html).toContain('data-testid="settings-git-pat-refresh"');
      expect(html).toContain('data-testid="settings-git-pat-replace"');
      expect(html).not.toContain("settings-git-pat-status-callout");
    });

    it("marks the undated migrated repository unverified alongside its exact impact", () => {
      const html = renderToStaticMarkup(
        createElement(GitPatDetailView, {
          detail: patDetail({
            status: "unverified",
            healthCheckedAt: null,
            owner: null,
            coverage: [{ ...repo("acme/api"), verifiedAt: null }],
          }),
          projects: [],
          actions: actions(),
          now,
        }),
      );
      expect(text(html)).toContain("Unverified");
      expect(text(html)).not.toContain("Verified repositories");
      expect(text(html)).toContain("api· origin");
    });

    it("renders unknown fields and hides token actions without a stored origin", () => {
      const html = renderToStaticMarkup(
        createElement(GitPatDetailView, {
          detail: patDetail({
            gitProvider: null,
            origin: null,
            owner: null,
            secretLast4: null,
            expiresAt: null,
            healthCheckedAt: null,
            status: "unverified",
            coverage: [],
            impact: [],
          }),
          projects: [],
          actions: actions(),
          now,
        }),
      );
      expect(text(html)).toContain("Not reported");
      expect(text(html)).toContain("Never");
      expect(text(html)).toMatch(/Host.*Unknown/u);
      expect(text(html)).toMatch(/Owner.*Unknown/u);
      expect(text(html)).toContain("No verified repositories.");
      for (const id of ["refresh", "edit", "replace"])
        expect(html).not.toContain(`data-testid="settings-git-pat-${id}"`);
      expect(html).toContain('data-testid="settings-git-pat-remove"');
    });

    it.each([
      ["expired", "The token expired on", "Replace it"],
      ["membership_expired", "The token is still valid", "Renew the memberships on GitLab"],
      ["partially_verified", "1 of 2 repositories have an expired GitLab membership", "refresh"],
    ] as const)("tells %s apart with its recovery path", (status, cause, recovery) => {
      const html = renderToStaticMarkup(
        createElement(GitPatDetailView, {
          detail: patDetail({
            status,
            coverage: [
              { ...repo("acme/api"), membershipExpired: true },
              {
                ...repo("acme/web-app"),
                membershipExpiresAt: "2027-02-01T00:00:00.000Z",
                membershipExpired: false,
              },
            ],
          }),
          projects: [],
          actions: actions(),
          now,
        }),
      );
      const callout = /data-testid="settings-git-pat-status-callout">(.*?)<\//u.exec(html)?.[1];
      expect(callout).toContain(cause);
      expect(callout).toContain(recovery);
      expect(text(html)).toContain("Membership expired");
      expect(text(html)).toContain("Membership until");
    });

    it("shows a refused refresh inline until a later write commits", async () => {
      const refresh = vi.fn(() => Promise.reject(patRefusal("credential_rejected")));
      const props = {
        detail: patDetail(),
        projects: [],
        actions: actions({ refresh }),
        now,
        busy: false,
      };
      const view = mount(GitPatDetailView, props);
      const section = view.find((props) => props.title === "Repositories");
      const button = jsxNodes<Props>(section.props.action).find(
        (node) => node.props["data-testid"] === "settings-git-pat-refresh",
      );
      button?.props.onClick?.();
      await vi.waitFor(() => {
        expect(text(view.html())).toContain("Refresh failed. GitLab rejected the token.");
      });
      expect(refresh).toHaveBeenCalledWith({ lifecycleRevision: 3, accessRevision: 5 });
      props.busy = true;
      view.html();
      props.busy = false;
      expect(text(view.html())).not.toContain("Refresh failed");
    });

    it("binds Remove to the opened snapshot and turns stale on a changed token", async () => {
      const remove = vi.fn(() => Promise.reject(new StaleIntegrationAccessError()));
      const detail = mount(GitPatDetailView, {
        detail: patDetail(),
        projects: [],
        actions: actions({ remove }),
        now,
      });
      const section = detail.find((props) => props.title === "Remove token");
      const control = section.props.action as ReactElement<Props>;
      const view = mount(() => callChild(control), {});
      view.testId("settings-git-pat-remove").onClick?.();
      expect(view.find((_, node) => node.type === AlertDialog).props.open).toBe(true);
      expect(view.find((_, node) => node.type === GitPatRemovalEffects).props.impact).toMatchObject(
        { projectSlug: "api", remotes: [{ remoteName: "origin" }] },
      );
      view.testId("settings-git-pat-remove-confirm").onClick?.({ preventDefault: vi.fn() });
      await vi.waitFor(() => {
        expect(
          view
            .nodes()
            .some((node) => node.props["data-testid"] === "settings-git-pat-remove-stale"),
        ).toBe(true);
      });
      expect(remove).toHaveBeenCalledWith({ lifecycleRevision: 3, accessRevision: 5 });
    });

    describe("grants on projects being deleted", () => {
      const gone = { projectId: "p9", projectSlug: "old-docs" };
      const pair = { lifecycleRevision: 3, accessRevision: 5 };

      function mountRepair(
        overrides: Partial<GitPatDetail> = {},
        actionOverrides: Partial<GitPatDetailActions> = {},
      ) {
        const detail = patDetail({ unavailableGrants: [gone], ...overrides });
        const shown = actions({
          confirmLatest: vi.fn(() => Promise.resolve(detail)),
          ...actionOverrides,
        });
        const view = mount(GitPatDetailView, {
          detail,
          projects: [{ id: "p1", slug: "api" }],
          actions: shown,
          now,
        });
        const element = view.find(
          (_, node) =>
            typeof node.type === "function" && node.type.name === "GitPatUnavailableGrants",
        );
        const grants = mount(() => callChild(element), {});
        const dialog = () => grants.find((_, node) => node.type === AlertDialog);
        const open = () => {
          grants.testId("settings-git-pat-remove-unavailable").onClick?.();
        };
        const confirm = () => {
          grants
            .testId("settings-git-pat-remove-unavailable-confirm")
            .onClick?.({ preventDefault: vi.fn() });
        };
        const said = (id: string) => nodeText(grants.find((props) => props["data-testid"] === id));
        /** The list items under `id`, one name each. */
        const listed = (id: string) =>
          jsxNodes<Props>(grants.find((props) => props["data-testid"] === id))
            .filter((node) => node.type === "li")
            .map((node) => nodeText(node));
        return { view, grants, detail, actions: shown, dialog, open, confirm, said, listed };
      }

      it("names the grant and blocks every write until it is removed", () => {
        const { view } = mountRepair();
        const html = view.html();
        expect(html).toContain('data-testid="settings-git-pat-unavailable-grants"');
        expect(plain(html)).toContain(
          "This token still has access to a project being deleted: old-docs. Refresh, Edit, Replace and access changes stay blocked until you remove it.",
        );
        for (const id of ["refresh", "edit", "replace"])
          expect(buttonDisabled(html, `settings-git-pat-${id}`)).toBe(true);
        expect(buttonDisabled(html, "settings-git-pat-remove-unavailable")).toBe(false);
        expect(
          view.find((_, node) => node.type === IntegrationProjectAccessSection).props.disabled,
        ).toBe(true);
      });

      it.each([
        ["keeps the other grants", ["p1"], ["api"]],
        ["keeps nothing for a sole grant", [], []],
      ] as const)("removes only the unavailable grant and %s", async (_case, granted, kept) => {
        const repair = mountRepair({ grantedProjectIds: [...granted] });
        repair.open();
        expect(repair.dialog().props.open).toBe(true);
        expect(repair.listed("settings-git-pat-repair-removed")).toEqual(["old-docs"]);
        expect(repair.listed("settings-git-pat-repair-kept")).toEqual(kept);
        expect(repair.said("settings-git-pat-repair-kept")).toBe(
          kept.length > 0 ? "Keeps accessapi" : "Keeps accessNo projects will keep access.",
        );
        repair.confirm();
        await drain();
        expect(repair.actions.confirmLatest).toHaveBeenCalledOnce();
        expect(repair.actions.repairAccess).toHaveBeenCalledExactlyOnceWith(pair, [...granted]);
        expect(repair.dialog().props.open).toBe(false);
      });

      it("ends an attempt dismissed while its read runs, without writing", async () => {
        const read = deferred<GitPatDetail>();
        const repair = mountRepair({}, { confirmLatest: vi.fn(() => read.promise) });
        repair.open();
        repair.confirm();
        expect(repair.actions.confirmLatest).toHaveBeenCalledOnce();
        expect(repair.grants.testId("settings-git-pat-remove-unavailable-confirm").disabled).toBe(
          true,
        );
        expect(repair.grants.testId("settings-git-pat-remove-unavailable-cancel").disabled).toBe(
          false,
        );
        repair.dialog().props.onOpenChange?.(false);
        expect(repair.dialog().props.open).toBe(false);
        read.resolve(repair.detail);
        await drain();
        expect(repair.actions.repairAccess).not.toHaveBeenCalled();
        // The next confirmation is a new attempt, sent once.
        repair.open();
        repair.confirm();
        await drain();
        expect(repair.actions.repairAccess).toHaveBeenCalledExactlyOnceWith(pair, ["p1"]);
      });

      it("drops an attempt whose read lands after the view unmounted", async () => {
        const read = deferred<GitPatDetail>();
        const repair = mountRepair({}, { confirmLatest: vi.fn(() => read.promise) });
        repair.open();
        repair.confirm();
        repair.grants.unmount();
        read.resolve(repair.detail);
        await drain();
        expect(repair.actions.repairAccess).not.toHaveBeenCalled();
      });

      it.each<[string, Partial<GitPatDetail>]>([
        ["its revisions moved", { accessRevision: 6 }],
        ["its granted projects changed", { grantedProjectIds: ["p1", "p2"] }],
        [
          "another granted project started deletion",
          { unavailableGrants: [gone, { projectId: "p8", projectSlug: "old-web" }] },
        ],
      ])("writes nothing when the fresh read shows %s", async (_case, change) => {
        const repair = mountRepair(
          {},
          {
            confirmLatest: vi.fn(() =>
              Promise.resolve(patDetail({ unavailableGrants: [gone], ...change })),
            ),
          },
        );
        repair.open();
        repair.confirm();
        await drain();
        expect(repair.actions.repairAccess).not.toHaveBeenCalled();
        expect(repair.dialog().props.open).toBe(false);
        expect(repair.said("settings-git-pat-unavailable-grants")).toContain(
          "Project access changed elsewhere. Review the updated access and try again.",
        );
      });

      it("writes nothing when the fresh read fails, and keeps the confirmation open", async () => {
        const repair = mountRepair(
          {},
          { confirmLatest: vi.fn(() => Promise.reject(new Error("offline"))) },
        );
        repair.open();
        repair.confirm();
        await drain();
        expect(repair.actions.repairAccess).not.toHaveBeenCalled();
        expect(repair.dialog().props.open).toBe(true);
        expect(nodeText(repair.dialog())).toContain(
          "Project access could not be checked. Try again.",
        );
        expect(repair.grants.testId("settings-git-pat-remove-unavailable-confirm").disabled).toBe(
          false,
        );
      });

      it("keeps a long removal in the shared bounded list, beside its actions", () => {
        const doomed = Array.from({ length: 30 }, (_, index) => ({
          projectId: `d${String(index)}`,
          projectSlug: `old-${String(index)}`,
        }));
        const keptIds = Array.from({ length: 30 }, (_, index) => `k${String(index)}`);
        const repair = mountRepair({ unavailableGrants: doomed, grantedProjectIds: keptIds });
        repair.open();
        const lists = repair.grants.nodes().filter((node) => node.type === ImpactList);
        // One scroll region holds both lists: two would each claim half the viewport.
        expect(lists).toHaveLength(1);
        const [list] = lists;
        if (!list) throw new Error("Missing impact list");
        const inside = jsxNodes<Props>(list).map((node) => node.props["data-testid"]);
        expect(inside).toEqual(
          expect.arrayContaining([
            "settings-git-pat-repair-removed",
            "settings-git-pat-repair-kept",
          ]),
        );
        // Sorted by name, so a long list can be scanned.
        const byName = (left: string, right: string) => left.localeCompare(right);
        expect(repair.listed("settings-git-pat-repair-removed")).toEqual(
          doomed.map((grant) => grant.projectSlug).toSorted(byName),
        );
        expect(repair.listed("settings-git-pat-repair-kept")).toEqual(
          keptIds.map((id) => `project ${id}`).toSorted(byName),
        );
        // The actions sit in the footer, outside the scrolling list.
        for (const id of [
          "settings-git-pat-remove-unavailable-confirm",
          "settings-git-pat-remove-unavailable-cancel",
        ])
          expect(jsxNodes<Props>(list).some((node) => node.props["data-testid"] === id)).toBe(
            false,
          );
        const markup = renderToStaticMarkup(createElement(ImpactList, { label: "x" }, "y"));
        expect(markup).toContain('data-testid="settings-impact-list"');
        expect(markup).toMatch(/max-h-\[50dvh\][^"]*overflow-y-auto/u);
        expect(markup).toContain('tabindex="0"');
      });

      it("says nothing changed only when the server refused the removal", async () => {
        const repair = mountRepair(
          {},
          {
            repairAccess: vi.fn(() =>
              Promise.reject(patRefusal("git_pat_invalid_grants", "BAD_REQUEST")),
            ),
          },
        );
        repair.open();
        repair.confirm();
        await drain();
        expect(repair.actions.confirmLatest).toHaveBeenCalledOnce();
        expect(repair.said("settings-git-pat-unavailable-grants")).toContain(
          "Nothing has changed.",
        );
      });

      it("cannot be dismissed once the removal is sent", async () => {
        const write = deferred<undefined>();
        const repair = mountRepair({}, { repairAccess: vi.fn(() => write.promise) });
        repair.open();
        repair.confirm();
        await drain();
        expect(repair.actions.repairAccess).toHaveBeenCalledOnce();
        expect(repair.grants.testId("settings-git-pat-remove-unavailable-cancel").disabled).toBe(
          true,
        );
        repair.dialog().props.onOpenChange?.(false);
        expect(repair.dialog().props.open).toBe(true);
        expect(nodeText(repair.dialog())).toContain("Removing. Leaving won't stop it.");
        write.resolve(undefined);
        await drain();
        expect(repair.dialog().props.open).toBe(false);
        expect(repair.actions.repairAccess).toHaveBeenCalledOnce();
      });
    });
  });

  describe("detail container", () => {
    function mountDetail() {
      return mount(GitPatDetailSubview, { accountId, integrationId });
    }
    const failedRead = () => {
      mocks.pat.get = {
        ...mocks.pat.get,
        isError: true,
        error: { message: "boom", data: { code: "INTERNAL_SERVER_ERROR" } },
      };
      throw new Error("boom");
    };

    it("keeps projects pending deletion out of the picker, so All → Selected proposes only live ones", async () => {
      mocks.pat.get = {
        data: patDetail({ accessMode: "all_projects", grantedProjectIds: [] }),
        ...ok,
      };
      mocks.pat.projects = {
        data: [
          { id: "p1", slug: "api", repoUrl: null, deletion: null },
          { id: "p2", slug: "old", repoUrl: null, deletion: { state: "deleting" } },
          { id: "p3", slug: "stuck", repoUrl: null, deletion: { state: "blocked" } },
        ],
        isLoading: false,
      };
      const pair = { lifecycleRevision: 3, accessRevision: 5 };
      mocks.pat.previewImpact.mockResolvedValue({ current: [], proposed: [], lost: [], ...pair });
      const view = mountDetail();
      const { projects: shown, actions } = view.root().props;
      expect(shown?.map((project) => project.id)).toEqual(["p1"]);
      if (!actions) throw new Error("detail actions missing");
      const access = mount(IntegrationProjectAccessSection, {
        integrationName: "GitLab PAT",
        provider: "git_pat" as const,
        accessMode: "all_projects" as const,
        selectedProjectIds: [],
        ...pair,
        projects: shown ?? [],
        strictReview: true,
        actions: {
          ...actions,
          accessSource: {
            read: () => ({ accessMode: "all_projects" as const, grantedProjectIds: [], ...pair }),
            refresh: vi.fn(() => Promise.resolve()),
          },
        },
      });
      access
        .find((_, node) => node.type === ProjectAccessControls)
        .props.onModeChange?.("selected_projects");
      await vi.waitFor(() => {
        expect(mocks.pat.previewImpact).toHaveBeenCalled();
      });
      for (const [input] of mocks.pat.previewImpact.mock.calls)
        expect(input).toMatchObject({ access: { mode: "selected_projects", projectIds: ["p1"] } });
    });

    it("passes a failed project read to the view and retries it with a confirmed read", async () => {
      const refetch = vi.fn();
      mocks.pat.projects = {
        data: undefined,
        isLoading: false,
        isError: true,
        isFetching: false,
        refetch,
      };
      const view = mountDetail();
      const failed = view.root().props.projectsFailed;
      expect(failed).toMatchObject({ retrying: false });
      expect(view.html()).toContain('data-testid="settings-git-pat-projects-error"');
      const read = deferred<undefined>();
      mocks.pat.confirmProjects.mockReturnValueOnce(read.promise);
      failed?.onRetry();
      expect(mocks.pat.confirmProjects).toHaveBeenCalledOnce();
      expect(view.root().props.projectsFailed?.retrying).toBe(true);
      mocks.pat.projects = { data: [{ id: "p1", slug: "api", repoUrl: null }], isLoading: false };
      read.resolve(undefined);
      await drain();
      expect(view.root().props.projectsFailed).toBeNull();
      expect(view.html()).not.toContain("settings-git-pat-projects-error");
      expect(refetch).not.toHaveBeenCalled();
    });

    it("never paints cached detail before this open's read, and hides it when access is denied", () => {
      mocks.pat.get = { data: patDetail(), ...ok, isFetchedAfterMount: false };
      expect(mountDetail().html()).not.toContain("settings-git-pat-detail");
      mocks.pat.get = {
        data: patDetail(),
        isError: true,
        error: { message: "git_pat_admin_required", data: { code: "FORBIDDEN" } },
        isFetchedAfterMount: true,
      };
      const html = mountDetail().html();
      expect(html).toContain("settings-git-pat-unavailable");
      expect(html).not.toContain("wxyz");
    });

    it("saves access with both revisions, then waits for a confirmed read", async () => {
      const read = deferred<undefined>();
      mocks.pat.getData.mockReturnValue(patDetail());
      mocks.pat.setAccess.mockResolvedValue({ integrationId });
      // The first read is the precheck before the write; the second confirms it.
      mocks.pat.confirm.mockResolvedValueOnce(undefined).mockReturnValueOnce(read.promise);
      const view = mountDetail();
      const save = view.root().props.actions?.saveAccess({
        mode: "all_projects",
        projectIds: [],
        accessRevision: 5,
        lifecycleRevision: 3,
      });
      let settled = false;
      void save?.then(() => {
        settled = true;
      });
      await vi.waitFor(() => {
        expect(mocks.pat.confirm).toHaveBeenCalledTimes(2);
      });
      expect(mocks.pat.setAccess).toHaveBeenCalledWith({
        accountId,
        integrationId,
        lifecycleRevision: 3,
        accessRevision: 5,
        access: { mode: "all_projects" },
      });
      expect(view.root().props.busy).toBe(true);
      expect(settled).toBe(false);
      read.resolve(undefined);
      await save;
      expect(view.root().props.busy).toBe(false);
      expect(mocks.pat.invalidateList).toHaveBeenCalledWith({ accountId });
    });

    it("maps a changed token on save to a stale access decision", async () => {
      mocks.pat.getData.mockReturnValue(patDetail());
      mocks.pat.setAccess.mockRejectedValue(patRefusal("git_pat_changed", "CONFLICT"));
      const view = mountDetail();
      await expect(
        view.root().props.actions?.saveAccess({
          mode: "selected_projects",
          projectIds: [],
          accessRevision: 5,
          lifecycleRevision: 3,
        }),
      ).rejects.toBeInstanceOf(StaleIntegrationAccessError);
      expect(mocks.pat.invalidateGet).toHaveBeenCalledWith({ accountId, integrationId });
      expect(mocks.pat.invalidateList).toHaveBeenCalledWith({ accountId });
    });

    it.each([
      ["access", "Access saved"],
      ["edit", "Repositories saved"],
    ] as const)(
      "keeps a committed %s write visible when its reload fails, and retries only the read",
      async (kind, notice) => {
        const success = vi.spyOn(toast, "success").mockImplementation(() => "");
        try {
          mocks.pat.setAccess.mockResolvedValue({ integrationId });
          mocks.pat.getData.mockReturnValue(patDetail());
          // An access write reads once before it is sent.
          if (kind === "access") mocks.pat.confirm.mockResolvedValueOnce(undefined);
          mocks.pat.confirm.mockImplementationOnce(failedRead);
          const view = mountDetail();
          const actions = view.root().props.actions;
          if (!actions) throw new Error("Missing actions");
          if (kind === "access") {
            await actions.saveAccess({
              mode: "selected_projects",
              projectIds: ["p1"],
              accessRevision: 5,
              lifecycleRevision: 3,
            });
          } else {
            actions.editRepositories(patDetail());
            const pushed = mocks.pat.subview?.push.mock.calls[0]?.[0] as {
              content: ReactElement<{ onCommitted: (notice: string) => void }>;
            };
            pushed.content.props.onCommitted(notice);
            expect(success).toHaveBeenCalledWith(notice);
          }
          await vi.waitFor(() => {
            expect(text(view.html())).toContain(`${notice}. The latest state could not be loaded.`);
          });
          expect(view.html()).not.toContain("wxyz");
          mocks.pat.confirm.mockImplementationOnce(() => {
            mocks.pat.get = { data: patDetail(), ...ok };
            return Promise.resolve();
          });
          view.root().props.onRetry?.();
          await vi.waitFor(() => {
            expect(view.html()).toContain("settings-git-pat-detail");
          });
          expect(mocks.pat.confirm).toHaveBeenCalledTimes(kind === "access" ? 3 : 2);
          expect(mocks.pat.setAccess).toHaveBeenCalledTimes(kind === "access" ? 1 : 0);
          expect(mocks.pat.editRepositories).not.toHaveBeenCalled();
          expect(mocks.pat.replace).not.toHaveBeenCalled();
        } finally {
          success.mockRestore();
        }
      },
    );

    it("invalidates detail and list when refresh is refused", async () => {
      mocks.pat.refresh.mockRejectedValue(patRefusal("git_pat_expired"));
      const view = mountDetail();
      await expect(
        view.root().props.actions?.refresh({ lifecycleRevision: 3, accessRevision: 5 }),
      ).rejects.toThrow("git_pat_expired");
      expect(mocks.pat.invalidateGet).toHaveBeenCalledWith({ accountId, integrationId });
      expect(mocks.pat.invalidateList).toHaveBeenCalledWith({ accountId });
    });

    it("refreshes with the shown pair and confirms the reload", async () => {
      mocks.pat.refresh.mockResolvedValue({ integrationId });
      const view = mountDetail();
      await view.root().props.actions?.refresh({ lifecycleRevision: 3, accessRevision: 5 });
      expect(mocks.pat.refresh).toHaveBeenCalledWith({
        accountId,
        integrationId,
        lifecycleRevision: 3,
        accessRevision: 5,
      });
      await vi.waitFor(() => {
        expect(mocks.pat.confirm).toHaveBeenCalledOnce();
      });
    });

    it("removes the committed row from the list cache and closes to the list", async () => {
      mocks.pat.remove.mockResolvedValue({ integrationId });
      const view = mountDetail();
      await view.root().props.actions?.remove({ lifecycleRevision: 3, accessRevision: 5 });
      expect(mocks.pat.remove).toHaveBeenCalledWith({
        accountId,
        integrationId,
        lifecycleRevision: 3,
        accessRevision: 5,
      });
      const [key, update] = mocks.pat.setListData.mock.calls[0] as [
        object,
        (rows: { id: string }[]) => { id: string }[],
      ];
      expect(key).toEqual({ accountId });
      expect(update([{ id: integrationId }, { id: "other" }])).toEqual([{ id: "other" }]);
      expect(mocks.pat.subview?.close).toHaveBeenCalledWith(7);
      expect(mocks.pat.removeQueries).toHaveBeenCalledOnce();
      expect(mocks.pat.invalidateList).toHaveBeenCalledWith({ accountId });
    });

    it("splits a long Selected preview under the budget and unions the batches", async () => {
      const ids = Array.from(
        { length: 500 },
        (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      );
      const remotes = ids.map((projectId, index) => ({
        projectId,
        projectSlug: `p${String(index)}`,
        remoteId: `r${String(index)}`,
        remoteName: "origin",
        repoUrl: `${origin}/acme/api`,
      }));
      mocks.pat.previewImpact.mockImplementation(
        (input: { access: { mode: string; projectIds?: string[] } }) =>
          Promise.resolve({
            current: remotes,
            proposed: remotes.filter((remote) =>
              input.access.projectIds?.includes(remote.projectId),
            ),
            lost: [],
            lifecycleRevision: 3,
            accessRevision: 5,
          }),
      );
      const view = mountDetail();
      const actions = view.root().props.actions;
      const preview = await actions?.previewAccess({
        mode: "selected_projects",
        projectIds: ids.slice(0, 499),
      });
      const calls = mocks.pat.previewImpact.mock.calls.map(([input]) => input as object);
      expect(calls.length).toBeGreaterThan(1);
      for (const input of calls)
        expect(encodedQueryInputLength(input)).toBeLessThanOrEqual(GIT_PAT_PREVIEW_INPUT_BUDGET);
      expect(preview).toEqual({
        lifecycleRevision: 3,
        accessRevision: 5,
        affected: [
          {
            kind: "git_pat",
            projectId: ids[499],
            projectSlug: "p499",
            remotes: [{ remoteId: "r499", remoteName: "origin", repoUrl: `${origin}/acme/api` }],
          },
        ],
      });

      mocks.pat.previewImpact.mockImplementation(() =>
        Promise.resolve({
          current: [],
          proposed: [],
          lost: [],
          lifecycleRevision: 3,
          accessRevision: mocks.pat.previewImpact.mock.calls.length % 2 ? 5 : 6,
        }),
      );
      const mismatch = await actions?.previewAccess({ mode: "selected_projects", projectIds: ids });
      expect(mismatch?.accessRevision).toBe(-1);

      mocks.pat.setAccess.mockResolvedValue({ integrationId });
      mocks.pat.getData.mockReturnValue(patDetail());
      mocks.pat.projects = {
        data: ids.map((id) => ({ id, slug: id, repoUrl: null })),
        isLoading: false,
      };
      await actions?.saveAccess({
        mode: "selected_projects",
        projectIds: ids,
        accessRevision: 5,
        lifecycleRevision: 3,
      });
      expect(mocks.pat.setAccess.mock.calls[0]?.[0]).toMatchObject({
        access: { mode: "selected_projects", projectIds: ids },
      });
    });

    /** The detail view the container renders, mounted on its own to walk its tree. */
    function viewOf(container: ReturnType<typeof mountDetail>) {
      return mount(
        GitPatDetailView,
        container.root().props as Parameters<typeof GitPatDetailView>[0],
      );
    }
    const pair = { lifecycleRevision: 3, accessRevision: 5 };
    const writes = () => [
      mocks.pat.setAccess,
      mocks.pat.editRepositories,
      mocks.pat.replace,
      mocks.pat.refresh,
      mocks.pat.remove,
    ];
    function expectWritesLocked(html: string) {
      for (const id of ["replace", "edit", "refresh"])
        expect(buttonDisabled(html, `settings-git-pat-${id}`)).toBe(true);
    }

    it("shows only the token's own scope while the project read is in error, cache or not", () => {
      mocks.pat.projects = {
        data: [{ id: "p1", slug: "api", repoUrl: null }],
        isLoading: false,
        isError: true,
        isFetching: false,
        refetch: vi.fn(),
      };
      const view = mountDetail();
      const html = view.html();
      expect(html).toContain('data-testid="settings-git-pat-detail"');
      expect(html).toContain('data-testid="settings-git-pat-scope-summary"');
      expect(plain(html)).toContain("1 selected project; their names could not be loaded.");
      expect(html).toContain('data-testid="settings-git-pat-projects-error"');
      expect(
        viewOf(view)
          .nodes()
          .some((node) => node.type === IntegrationProjectAccessSection),
      ).toBe(false);
      expectWritesLocked(html);
    });

    it("locks writes while a granted project is missing from the loaded list", async () => {
      mocks.pat.get = { data: patDetail({ grantedProjectIds: ["p1", "docs"] }), ...ok };
      const view = mountDetail();
      const html = view.html();
      expect(html).toContain('data-testid="settings-git-pat-missing-projects"');
      expect(plain(html)).toContain("1 granted project isn't in the loaded project list.");
      expect(plain(html)).toContain("2 selected projects; their names could not be loaded.");
      expect(html).not.toContain('data-testid="settings-git-pat-projects-error"');
      expect(
        viewOf(view)
          .nodes()
          .some((node) => node.type === IntegrationProjectAccessSection),
      ).toBe(false);
      expectWritesLocked(html);
      view.root().props.projectsRetry?.onRetry();
      await drain();
      expect(mocks.pat.confirmProjects).toHaveBeenCalledOnce();
      expect(view.html()).toContain('data-testid="settings-git-pat-missing-projects"');
    });

    it("reviews a token that changed under edit: nothing shows until a confirmed read lands", async () => {
      const view = mountDetail();
      expect(view.html()).toContain('data-testid="settings-git-pat-detail"');
      const actions = view.root().props.actions;
      if (!actions) throw new Error("Missing actions");
      actions.editRepositories(patDetail());
      const pushed = mocks.pat.subview?.push.mock.calls[0]?.[0] as {
        content: ReactElement<Props>;
      };
      const detailRead = deferred<undefined>();
      const projectsRead = deferred<undefined>();
      mocks.pat.confirm.mockReturnValueOnce(detailRead.promise);
      mocks.pat.confirmProjects.mockReturnValueOnce(projectsRead.promise);
      pushed.content.props.onStale?.();
      expect(mocks.pat.confirm).toHaveBeenCalledOnce();
      expect(mocks.pat.confirmProjects).toHaveBeenCalledOnce();
      let html = view.html();
      expect(html).not.toContain("settings-git-pat-detail");
      expect(html).not.toContain("wxyz");

      detailRead.reject(new Error("offline"));
      projectsRead.resolve(undefined);
      await drain();
      expect(view.root().props.notice).toBe("This token changed elsewhere");
      html = view.html();
      expect(html).toContain('data-testid="settings-git-pat-reload"');
      expect(plain(html)).toContain(
        "This token changed elsewhere. The latest state could not be loaded.",
      );
      expect(html).toContain('data-testid="settings-git-pat-reload-retry"');
      expect(html).not.toContain("wxyz");

      view.root().props.onRetry?.();
      expect(view.html()).not.toContain("settings-git-pat-reload");
      expect(view.html()).not.toContain("settings-git-pat-detail");
      await drain();
      html = view.html();
      expect(html).toContain('data-testid="settings-git-pat-detail"');
      expect(html).toContain('data-testid="settings-git-pat-review-notice"');
      expect(view.root().props.notice).toBe(
        "This token changed elsewhere. Review its repositories and project access before you try again.",
      );
      expect(mocks.pat.confirm).toHaveBeenCalledTimes(2);
      expect(mocks.pat.confirmProjects).toHaveBeenCalledTimes(2);
      for (const write of writes()) expect(write).not.toHaveBeenCalled();
    });

    it("keeps access as the token's own scope when the review's project read fails", async () => {
      const view = mountDetail();
      view.root().props.actions?.editRepositories(patDetail());
      const pushed = mocks.pat.subview?.push.mock.calls[0]?.[0] as {
        content: ReactElement<Props>;
      };
      mocks.pat.confirmProjects.mockRejectedValueOnce(new Error("offline"));
      pushed.content.props.onStale?.();
      await drain();
      const html = view.html();
      expect(html).toContain('data-testid="settings-git-pat-review-notice"');
      expect(html).toContain('data-testid="settings-git-pat-scope-summary"');
      expect(html).toContain('data-testid="settings-git-pat-projects-error"');
      expect(view.root().props.projectsFailed).not.toBeNull();
      expectWritesLocked(html);
      for (const write of writes()) expect(write).not.toHaveBeenCalled();
    });

    it("repairs access with the frozen pair and only the projects that keep it", async () => {
      mocks.pat.setAccess.mockResolvedValue({ integrationId });
      const view = mountDetail();
      await view.root().props.actions?.repairAccess(pair, ["p1"]);
      expect(mocks.pat.setAccess).toHaveBeenCalledExactlyOnceWith({
        accountId,
        integrationId,
        ...pair,
        access: { mode: "selected_projects", projectIds: ["p1"] },
      });
      expect(mocks.pat.confirm).toHaveBeenCalledOnce();
    });

    it("keeps a lost repair's status and Check again above a failed token read", async () => {
      mocks.pat.setAccess.mockRejectedValueOnce(transportFailure());
      const read = deferred<undefined>();
      mocks.pat.confirm.mockReturnValueOnce(read.promise);
      const view = mountDetail();
      // A lost response resolves, so the repair dialog can close.
      await view.root().props.actions?.repairAccess(pair, ["p1"]);
      expect(view.root().props.checking).toBe(true);
      expect(plain(view.html())).toContain(
        "The removal's response was lost. Checking the current access",
      );
      expect(buttonDisabled(view.html(), "settings-git-pat-repair-check")).toBe(true);

      // The read fails and the token query errors: the generic reload must not replace the report.
      mocks.pat.get = {
        ...mocks.pat.get,
        isError: true,
        error: { message: "boom", data: { code: "INTERNAL_SERVER_ERROR" } },
      };
      read.reject(new Error("offline"));
      await drain();
      let html = view.html();
      expect(html).toContain('data-testid="settings-git-pat-repair-unconfirmed"');
      expect(plain(html)).toContain(
        "The removal's response was lost and the current access could not be read, so it may or may not have been saved.",
      );
      expect(html).not.toContain('data-testid="settings-git-pat-reload"');
      expect(html).not.toContain("settings-git-pat-detail");
      expect(buttonDisabled(html, "settings-git-pat-repair-check")).toBe(false);

      mocks.pat.getData.mockReturnValue(patDetail({ unavailableGrants: [] }));
      mocks.pat.confirm.mockImplementationOnce(() => {
        mocks.pat.get = { data: patDetail({ unavailableGrants: [] }), ...ok };
        return Promise.resolve();
      });
      view.root().props.onCheck?.();
      await drain();
      html = view.html();
      expect(view.root().props.repairOutcome).toBe(
        "The removal's response was lost. The current access no longer includes projects being deleted.",
      );
      expect(html).toContain('data-testid="settings-git-pat-repair-lost"');
      expect(html).toContain('data-testid="settings-git-pat-detail"');
      expect(mocks.pat.setAccess).toHaveBeenCalledOnce();

      // Deletion starts on a kept project elsewhere and a later read shows it:
      // the outcome described the earlier access, so it goes.
      mocks.pat.get = {
        data: patDetail({ unavailableGrants: [{ projectId: "p1", projectSlug: "api" }] }),
        ...ok,
      };
      expect(view.root().props.repairOutcome).toBeNull();
      expect(view.html()).not.toContain("settings-git-pat-repair-lost");
    });

    it("says a lost repair left the grants when the current read still shows them", async () => {
      const stillGranted = patDetail({
        unavailableGrants: [{ projectId: "p9", projectSlug: "old-docs" }],
      });
      mocks.pat.setAccess.mockRejectedValueOnce(transportFailure());
      mocks.pat.getData.mockReturnValue(stillGranted);
      mocks.pat.get = { data: stillGranted, ...ok };
      const view = mountDetail();
      await view.root().props.actions?.repairAccess(pair, ["p1"]);
      await drain();
      expect(view.root().props.repairOutcome).toBe(
        "The removal's response was lost. The current access still includes projects being deleted; remove them again.",
      );
      expect(view.html()).toContain('data-testid="settings-git-pat-repair-lost"');
    });

    it("hands a lost repair to the unavailable view once the token read is denied", async () => {
      mocks.pat.setAccess.mockRejectedValueOnce(transportFailure());
      mocks.pat.confirm.mockImplementationOnce(() => {
        const error = { message: "denied", data: { code: "FORBIDDEN" } };
        mocks.pat.get = { ...mocks.pat.get, isError: true, error };
        return Promise.reject(Object.assign(new Error("denied"), { data: error.data }));
      });
      const view = mountDetail();
      await view.root().props.actions?.repairAccess(pair, ["p1"]);
      await drain();
      const html = view.html();
      expect(html).not.toContain("settings-git-pat-repair-unconfirmed");
      expect(html).not.toContain("settings-git-pat-detail");
      expect(view.root().props.onReturn).toBeTypeOf("function");
      expect(view.root().props.onCheck).toBeUndefined();
    });

    describe("access precheck", () => {
      const save = (view: ReturnType<typeof mountDetail>) =>
        view.root().props.actions?.saveAccess({
          mode: "selected_projects",
          projectIds: ["p1"],
          ...pair,
        });
      /** The cache shows `before` until the precheck's confirmed read brings `fresh`. */
      function readsAfterConfirm(fresh: GitPatDetail) {
        let cached = patDetail();
        mocks.pat.getData.mockImplementation(() => cached);
        mocks.pat.confirm.mockImplementationOnce(() => {
          cached = fresh;
          return Promise.resolve();
        });
      }

      it("refuses to write while a granted project is being deleted, on an unchanged pair", async () => {
        readsAfterConfirm(
          patDetail({ unavailableGrants: [{ projectId: "p9", projectSlug: "old-docs" }] }),
        );
        const view = mountDetail();
        const outcome = save(view);
        await expect(outcome).rejects.toThrow(/being deleted/u);
        await expect(outcome).rejects.not.toBeInstanceOf(StaleIntegrationAccessError);
        expect(mocks.pat.confirm).toHaveBeenCalledOnce();
        expect(mocks.pat.setAccess).not.toHaveBeenCalled();
      });

      it.each<[string, Partial<GitPatDetail>]>([
        ["its revisions moved", { accessRevision: 6 }],
        ["its granted projects changed on the same pair", { grantedProjectIds: [] }],
      ])("turns stale without writing when %s", async (_case, change) => {
        readsAfterConfirm(patDetail(change));
        const view = mountDetail();
        await expect(save(view)).rejects.toBeInstanceOf(StaleIntegrationAccessError);
        expect(mocks.pat.setAccess).not.toHaveBeenCalled();
      });

      it.each<[string, () => void, RegExp]>([
        [
          "the project list failed",
          () => {
            mocks.pat.projects = {
              data: [{ id: "p1", slug: "api", repoUrl: null }],
              isLoading: false,
              isError: true,
              isFetching: false,
              refetch: vi.fn(),
            };
          },
          /project list could not be confirmed/u,
        ],
        [
          "a selected project started deletion",
          () => {
            mocks.pat.projects = {
              data: [{ id: "p1", slug: "api", repoUrl: null, deletion: { state: "deleting" } }],
              isLoading: false,
            };
          },
          /no longer available/u,
        ],
      ])("never writes when %s while the token was read", async (_case, during, message) => {
        let cached = patDetail();
        mocks.pat.getData.mockImplementation(() => cached);
        mocks.pat.confirm.mockImplementationOnce(() => {
          cached = patDetail();
          during();
          return Promise.resolve();
        });
        const view = mountDetail();
        const outcome = save(view);
        await expect(outcome).rejects.toThrow(message);
        await expect(outcome).rejects.not.toBeInstanceOf(StaleIntegrationAccessError);
        expect(mocks.pat.setAccess).not.toHaveBeenCalled();
      });

      it("narrows All to Selected only when it keeps every project the admin reviewed", async () => {
        const all = patDetail({ accessMode: "all_projects", grantedProjectIds: [] });
        mocks.pat.getData.mockReturnValue(all);
        mocks.pat.get = { data: all, ...ok };
        // A project became visible while the token was read: Selected would drop it unreviewed.
        mocks.pat.confirm.mockImplementationOnce(() => {
          mocks.pat.projects = {
            data: [
              { id: "p1", slug: "api", repoUrl: null },
              { id: "p2", slug: "web", repoUrl: null },
            ],
            isLoading: false,
          };
          return Promise.resolve();
        });
        const view = mountDetail();
        const outcome = save(view);
        await expect(outcome).rejects.toThrow(/project list changed while saving/u);
        await expect(outcome).rejects.not.toBeInstanceOf(StaleIntegrationAccessError);
        expect(mocks.pat.setAccess).not.toHaveBeenCalled();

        // The same reviewed set: the write goes out.
        mocks.pat.projects = { data: [{ id: "p1", slug: "api", repoUrl: null }], isLoading: false };
        mocks.pat.setAccess.mockResolvedValue({ integrationId });
        const success = vi.spyOn(toast, "success").mockImplementation(() => "");
        try {
          await save(mountDetail());
          expect(mocks.pat.setAccess).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              access: { mode: "selected_projects", projectIds: ["p1"] },
            }),
          );
        } finally {
          success.mockRestore();
        }
      });

      it("never writes once the picker the choice came from is gone", async () => {
        mocks.pat.getData.mockReturnValue(patDetail());
        const view = mountDetail();
        const outcome = view
          .root()
          .props.actions?.saveAccess(
            { mode: "selected_projects", projectIds: ["p1"], ...pair },
            () => false,
          );
        await expect(outcome).rejects.toThrow(/closed before saving/u);
        expect(mocks.pat.setAccess).not.toHaveBeenCalled();
      });

      it.each([
        [
          "reports the current access after a lost save",
          () => Promise.resolve(),
          "The save's response was lost. The access shown is the current access; check it before changing it again.",
        ],
        [
          "says the outcome is unknown when that read fails too",
          () => Promise.reject(new Error("offline")),
          "The save's response was lost and the current access could not be read, so it may or may not have been saved. Reload this token to check.",
        ],
      ] as const)("%s", async (_case, read, message) => {
        mocks.pat.getData.mockReturnValue(patDetail());
        mocks.pat.setAccess.mockRejectedValue(transportFailure());
        mocks.pat.confirm
          .mockImplementationOnce(() => Promise.resolve())
          .mockImplementationOnce(read);
        const view = mountDetail();
        const outcome = save(view);
        await expect(outcome).rejects.toBeInstanceOf(UnconfirmedIntegrationAccessError);
        await expect(outcome).rejects.toThrow(message);
        expect(mocks.pat.setAccess).toHaveBeenCalledOnce();
        expect(mocks.pat.confirm).toHaveBeenCalledTimes(2);
      });

      it("never writes when the precheck read fails", async () => {
        mocks.pat.getData.mockReturnValue(patDetail());
        mocks.pat.confirm.mockRejectedValueOnce(new Error("offline"));
        const view = mountDetail();
        await expect(save(view)).rejects.toThrow("the current access could not be checked");
        expect(mocks.pat.setAccess).not.toHaveBeenCalled();
      });
    });

    describe("lost remove", () => {
      async function loseRemove() {
        mocks.pat.remove.mockRejectedValue(transportFailure());
        const view = mountDetail();
        await view.root().props.actions?.remove(pair);
        return view;
      }
      const unconfirmed = 'data-testid="settings-git-pat-remove-unconfirmed"';

      it("shows only an unconfirmed removal, across reopening", async () => {
        const view = await loseRemove();
        for (const shown of [view, mountDetail()]) {
          const html = shown.html();
          expect(html).toContain(unconfirmed);
          expect(html).not.toContain("settings-git-pat-detail");
          expect(html).not.toContain("wxyz");
        }
        expect(mocks.pat.setListData).not.toHaveBeenCalled();
        expect(mocks.pat.subview?.close).not.toHaveBeenCalled();
      });

      it("shows the token again once a reload still reads it", async () => {
        const view = await loseRemove();
        const read = deferred<undefined>();
        mocks.pat.confirm.mockReturnValueOnce(read.promise);
        view.root().props.onReload?.();
        expect(view.root().props.checking).toBe(true);
        expect(buttonDisabled(view.html(), "settings-git-pat-remove-reload")).toBe(true);
        read.resolve(undefined);
        await drain();
        expect(view.html()).toContain('data-testid="settings-git-pat-detail"');
        expect(mountDetail().html()).toContain('data-testid="settings-git-pat-detail"');
        expect(mocks.pat.setListData).not.toHaveBeenCalled();
      });

      it("drops the list row only when the reload finds the token gone", async () => {
        const view = await loseRemove();
        mocks.pat.confirm.mockRejectedValueOnce(patRefusal("integration_not_found", "NOT_FOUND"));
        view.root().props.onReload?.();
        await drain();
        const [key, update] = mocks.pat.setListData.mock.calls[0] as [
          object,
          (rows: { id: string }[]) => { id: string }[],
        ];
        expect(key).toEqual({ accountId });
        expect(update([{ id: integrationId }, { id: "other" }])).toEqual([{ id: "other" }]);
        expect(mocks.pat.invalidateList).toHaveBeenCalledWith({ accountId });
        mocks.pat.get = {
          data: undefined,
          isError: true,
          error: { message: "integration_not_found", data: { code: "NOT_FOUND" } },
          isFetchedAfterMount: true,
        };
        const html = view.html();
        expect(html).not.toContain(unconfirmed);
        expect(html).toContain('data-testid="settings-git-pat-unavailable"');
      });

      it("lifts the fence but keeps the list row when the reload is forbidden", async () => {
        const view = await loseRemove();
        mocks.pat.confirm.mockRejectedValueOnce(patRefusal("git_pat_admin_required", "FORBIDDEN"));
        view.root().props.onReload?.();
        await drain();
        expect(mocks.pat.setListData).not.toHaveBeenCalled();
        expect(mocks.pat.invalidateList).toHaveBeenCalledWith({ accountId });
        expect(view.html()).not.toContain(unconfirmed);
      });

      it("keeps the fence and says so when the reload fails otherwise", async () => {
        const view = await loseRemove();
        mocks.pat.confirm.mockRejectedValueOnce(new Error("offline"));
        view.root().props.onReload?.();
        await drain();
        for (const shown of [view, mountDetail()]) expect(shown.html()).toContain(unconfirmed);
        expect(view.root().props).toMatchObject({
          checking: false,
          error: "The token could not be loaded. Try again.",
        });
        expect(text(view.html())).toContain("The token could not be loaded. Try again.");
        expect(mocks.pat.setListData).not.toHaveBeenCalled();
      });

      it("toasts a structured remove refusal and fences nothing", async () => {
        mocks.pat.remove.mockRejectedValue(patRefusal("git_pat_admin_required", "FORBIDDEN"));
        const error = vi.spyOn(toast, "error").mockImplementation(() => "");
        try {
          const container = mountDetail();
          const section = viewOf(container).find((props) => props.title === "Remove token");
          const control = mount(() => callChild(section.props.action as ReactElement<Props>), {});
          control.testId("settings-git-pat-remove").onClick?.();
          control.testId("settings-git-pat-remove-confirm").onClick?.({ preventDefault: vi.fn() });
          await drain();
          expect(error).toHaveBeenCalledWith(
            "The token could not be removed: Only owners and admins can manage personal access tokens. Nothing has been removed.",
          );
          expect(container.html()).toContain('data-testid="settings-git-pat-detail"');
          expect(container.html()).not.toContain(unconfirmed);
        } finally {
          error.mockRestore();
        }
      });
    });
  });

  describe("strict access review", () => {
    const projects = [
      { id: "p1", slug: "api" },
      { id: "p2", slug: "web" },
    ];
    function mountAccess(strictReview: boolean, provider: "git_pat" | "mcp" = "git_pat") {
      const refresh = vi.fn(() => Promise.resolve());
      const previewAccess = vi.fn();
      const saveAccess = vi.fn((_input: object, _stillShown?: () => boolean) => Promise.resolve());
      const props = {
        integrationName: "GitLab PAT",
        provider,
        accessMode: "selected_projects" as const,
        selectedProjectIds: ["p1"],
        accessRevision: 5,
        lifecycleRevision: 3,
        projects,
        strictReview,
        disabled: false,
        actions: {
          accessSource: {
            read: () => ({
              accessMode: "selected_projects" as const,
              grantedProjectIds: ["p1"],
              accessRevision: 5,
              lifecycleRevision: 3,
            }),
            refresh,
          },
          previewAccess,
          saveAccess,
        },
      };
      const view = mount(IntegrationProjectAccessSection, props);
      const controls = () => view.find((_, node) => node.type === ProjectAccessControls).props;
      return { ...view, props, refresh, previewAccess, saveAccess, controls };
    }

    it.each(["unmounted", "locked"] as const)(
      "never sends a held no-impact change once the section is %s",
      async (how) => {
        const access = mountAccess(true);
        const preview = deferred<{
          accessRevision: number;
          lifecycleRevision: number;
          affected: never[];
        }>();
        access.previewAccess.mockReturnValue(preview.promise);
        access.controls().onProjectChange?.("p2", true);
        await vi.waitFor(() => {
          expect(access.previewAccess).toHaveBeenCalledOnce();
        });
        if (how === "unmounted") access.unmount();
        else {
          access.props.disabled = true;
          access.effects();
        }
        // The same revisions and no impact: only the fence keeps this from saving.
        preview.resolve({ accessRevision: 5, lifecycleRevision: 3, affected: [] });
        await preview.promise;
        await drain();
        expect(access.saveAccess).not.toHaveBeenCalled();
        expect(access.refresh).not.toHaveBeenCalled();
      },
    );

    it("drops a click decided against an older lifecycle instead of replaying it", async () => {
      const error = vi.spyOn(toast, "error").mockImplementation(() => "");
      try {
        const access = mountAccess(true);
        access.previewAccess.mockResolvedValue({
          accessRevision: 5,
          lifecycleRevision: 4,
          affected: [],
        });
        access.controls().onProjectChange?.("p2", true);
        await vi.waitFor(() => {
          expect(error).toHaveBeenCalledWith(
            "Project access changed elsewhere. Review the current access and try again.",
          );
        });
        expect(access.previewAccess).toHaveBeenCalledOnce();
        expect(access.refresh).toHaveBeenCalledOnce();
        expect(access.saveAccess).not.toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
    });

    it.each(["unmounted", "locked"] as const)(
      "hands the save a guard that reads false once the section is %s",
      async (how) => {
        const access = mountAccess(true);
        const save = deferred<undefined>();
        access.previewAccess.mockResolvedValue({
          accessRevision: 5,
          lifecycleRevision: 3,
          affected: [],
        });
        access.saveAccess.mockReturnValue(save.promise);
        access.controls().onProjectChange?.("p2", true);
        await vi.waitFor(() => {
          expect(access.saveAccess).toHaveBeenCalledOnce();
        });
        const stillShown = access.saveAccess.mock.calls[0]?.[1];
        expect(stillShown?.()).toBe(true);
        if (how === "unmounted") access.unmount();
        else {
          access.props.disabled = true;
          access.effects();
        }
        expect(stillShown?.()).toBe(false);
        save.resolve(undefined);
      },
    );

    it("passes no guard outside strict review", async () => {
      const access = mountAccess(false);
      access.previewAccess.mockResolvedValue({
        accessRevision: 5,
        lifecycleRevision: 3,
        affected: [],
      });
      access.controls().onProjectChange?.("p2", true);
      await vi.waitFor(() => {
        expect(access.saveAccess).toHaveBeenCalledOnce();
      });
      expect(access.saveAccess.mock.calls[0]?.[1]).toBeUndefined();
    });

    it("reports an unconfirmed save in its own words, never as unchanged", async () => {
      const error = vi.spyOn(toast, "error").mockImplementation(() => "");
      try {
        const access = mountAccess(true);
        access.previewAccess.mockResolvedValue({
          accessRevision: 5,
          lifecycleRevision: 3,
          affected: [],
        });
        access.saveAccess.mockRejectedValue(
          new UnconfirmedIntegrationAccessError("The save's response was lost."),
        );
        access.controls().onProjectChange?.("p2", true);
        await vi.waitFor(() => {
          expect(error).toHaveBeenCalledWith("The save's response was lost.");
        });
        expect(access.refresh).not.toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
    });

    it("locks the controls until the save and its confirmation read finish", async () => {
      const access = mountAccess(true);
      const save = deferred<undefined>();
      access.previewAccess.mockResolvedValue({
        accessRevision: 5,
        lifecycleRevision: 3,
        affected: [],
      });
      access.saveAccess.mockReturnValue(save.promise);
      expect(access.controls().disabled).toBe(false);
      access.controls().onProjectChange?.("p2", true);
      expect(access.controls().disabled).toBe(true);
      await vi.waitFor(() => {
        expect(access.saveAccess).toHaveBeenCalledWith(
          {
            mode: "selected_projects",
            projectIds: ["p1", "p2"],
            accessRevision: 5,
            lifecycleRevision: 3,
          },
          expect.any(Function),
        );
      });
      expect(access.controls().disabled).toBe(true);
      save.resolve(undefined);
      await vi.waitFor(() => {
        expect(access.controls().disabled).toBe(false);
      });
    });

    it("labels a native confirmation by its access impact, not by remotes", async () => {
      const access = mountAccess(false, "mcp");
      access.previewAccess.mockResolvedValue({
        accessRevision: 5,
        lifecycleRevision: 3,
        affected: [
          {
            accountIntegrationId: "i1",
            projectId: "p1",
            projectSlug: "api",
            provider: "mcp",
            accessRevision: 5,
            openSlackConversationCount: 0,
            willDisableBinding: false,
            losesSlackTools: false,
            losesMcpTools: true,
            losesGithubAppTokens: false,
            stopsNewSlackConversations: false,
          },
        ],
      });
      access.controls().onProjectChange?.("p1", false);
      await vi.waitFor(() => {
        expect(access.find((_, node) => node.type === AlertDialog).props.open).toBe(true);
      });
      expect(access.find((_, node) => node.type === ImpactList).props.label).toBe(
        "Project access impact",
      );
    });

    it("shows the lost remotes of a narrowing before saving", async () => {
      const access = mountAccess(true);
      access.previewAccess.mockResolvedValue({
        accessRevision: 5,
        lifecycleRevision: 3,
        affected: [
          {
            kind: "git_pat",
            projectId: "p1",
            projectSlug: "api",
            remotes: [{ remoteId: "r1", remoteName: "origin", repoUrl: `${origin}/acme/api` }],
          },
        ],
      });
      access.controls().onProjectChange?.("p1", false);
      await vi.waitFor(() => {
        expect(access.find((_, node) => node.type === AlertDialog).props.open).toBe(true);
      });
      expect(
        access.find((_, node) => node.type === GitPatRemovalEffects).props.impact,
      ).toMatchObject({ projectSlug: "api" });
      expect(access.find((_, node) => node.type === ImpactList).props.label).toBe(
        "Affected remotes",
      );
      expect(access.saveAccess).not.toHaveBeenCalled();
      expect(
        text(
          renderToStaticMarkup(
            createElement(GitPatRemovalEffects, {
              impact: {
                kind: "git_pat",
                projectId: "p1",
                projectSlug: "api",
                remotes: [{ remoteId: "r1", remoteName: "origin", repoUrl: `${origin}/acme/api` }],
              },
            }),
          ),
        ),
      ).toContain("Another integration may still cover these remotes.");
    });

    it("keeps the native queue replaying once after a mismatch", async () => {
      const access = mountAccess(false);
      access.previewAccess
        .mockResolvedValueOnce({ accessRevision: 4, affected: [] })
        .mockResolvedValueOnce({ accessRevision: 5, lifecycleRevision: 3, affected: [] });
      access.controls().onProjectChange?.("p2", true);
      await vi.waitFor(() => {
        expect(access.saveAccess).toHaveBeenCalledOnce();
      });
      expect(access.previewAccess).toHaveBeenCalledTimes(2);
      expect(access.refresh).toHaveBeenCalledOnce();
    });
  });

  describe("edit repositories", () => {
    const pair = { lifecycleRevision: 3, accessRevision: 5 };
    function mountEdit(detail: GitPatDetail) {
      const onCommitted = vi.fn();
      const onStale = vi.fn();
      const view = mount(GitPatEditRepositoriesSubview, {
        accountId,
        integrationId,
        detail,
        onCommitted,
        onStale,
      });
      const editor = () => view.find((props) => props.rows !== undefined).props;
      const submit = () => {
        view
          .find((props) => props.onSubmit !== undefined)
          .props.onSubmit?.({
            preventDefault: vi.fn(),
          });
      };
      return { ...view, onCommitted, onStale, editor, submit };
    }
    const echo = (input: { repoUrls?: string[] }) =>
      Promise.resolve({
        current: [],
        proposed: [],
        lost: [],
        ...pair,
        echoed: input.repoUrls,
      });

    it("previews 50 long URLs in budgeted batches and saves with the frozen pair", async () => {
      const coverage = Array.from({ length: 50 }, (_, index) =>
        repo(`acme/group-with-a-fairly-long-name/sub-group-name/repository-${String(index)}`),
      );
      mocks.pat.previewImpact.mockImplementation(echo);
      mocks.pat.editRepositories.mockResolvedValue({ integrationId });
      const edit = mountEdit(patDetail({ coverage }));
      edit.submit();
      await vi.waitFor(() => {
        expect(edit.onCommitted).toHaveBeenCalledWith("Repositories saved");
      });
      const batches = mocks.pat.previewImpact.mock.calls.map(
        ([input]) => input as { repoUrls: string[] },
      );
      expect(batches.length).toBeGreaterThan(1);
      expect(batches.flatMap((input) => input.repoUrls)).toHaveLength(50);
      for (const input of batches)
        expect(encodedQueryInputLength(input)).toBeLessThanOrEqual(GIT_PAT_PREVIEW_INPUT_BUDGET);
      expect(mocks.pat.editRepositories).toHaveBeenCalledWith({
        accountId,
        integrationId,
        ...pair,
        repoUrls: coverage.map((entry) => entry.repoUrl),
      });
      expect(mocks.pat.subview?.pop).toHaveBeenCalledWith(7);
    });

    it("sends a near-4096-character URL as its own preview", async () => {
      const long = `acme/${Array.from({ length: 1290 }, () => "ab").join("/")}`;
      const coverage = [repo(long), repo("acme/api")];
      expect(coverage[0]?.repoUrl.length).toBeLessThanOrEqual(4096);
      expect(
        encodedQueryInputLength({ accountId, integrationId, repoUrls: [coverage[0]?.repoUrl] }),
      ).toBeGreaterThan(GIT_PAT_PREVIEW_INPUT_BUDGET);
      mocks.pat.previewImpact.mockImplementation(echo);
      mocks.pat.editRepositories.mockResolvedValue({ integrationId });
      const edit = mountEdit(patDetail({ coverage }));
      edit.submit();
      await vi.waitFor(() => {
        expect(mocks.pat.editRepositories).toHaveBeenCalledOnce();
      });
      const batches = mocks.pat.previewImpact.mock.calls.map(
        ([input]) => (input as { repoUrls: string[] }).repoUrls,
      );
      expect(batches).toContainEqual([coverage[0]?.repoUrl]);
    });

    it("refuses a URL on another origin before any preview", () => {
      const edit = mountEdit(patDetail());
      (edit.editor().onChange as (rows: { id: number; value: string }[]) => void)([
        { id: 0, value: "https://gitlab.other.test/acme/api" },
      ]);
      edit.submit();
      expect(edit.editor().errors?.[0]).toBe(
        `This token is for ${origin}. Add a separate token for another host.`,
      );
      expect(mocks.pat.previewImpact).not.toHaveBeenCalled();
    });

    it("confirms the remotes a removed repository loses", async () => {
      const coverage = [repo("acme/api"), repo("acme/web")];
      mocks.pat.previewImpact.mockResolvedValue({
        current: [
          {
            projectId: "p1",
            projectSlug: "api",
            remoteId: "r1",
            remoteName: "origin",
            repoUrl: coverage[0]?.repoUrl,
          },
          {
            projectId: "p2",
            projectSlug: "web",
            remoteId: "r2",
            remoteName: "origin",
            repoUrl: coverage[1]?.repoUrl,
          },
        ],
        proposed: [
          {
            projectId: "p2",
            projectSlug: "web",
            remoteId: "r2",
            remoteName: "origin",
            repoUrl: coverage[1]?.repoUrl,
          },
        ],
        lost: [],
        ...pair,
      });
      const edit = mountEdit(patDetail({ coverage }));
      (edit.editor().onChange as (rows: { id: number; value: string }[]) => void)([
        { id: 1, value: coverage[1]?.repoUrl ?? "" },
      ]);
      edit.submit();
      await vi.waitFor(() => {
        expect(edit.find((_, node) => node.type === AlertDialog).props.open).toBe(true);
      });
      expect(edit.find((_, node) => node.type === GitPatRemovalEffects).props.impact).toMatchObject(
        { projectSlug: "api", remotes: [{ remoteId: "r1" }] },
      );
      expect(
        jsxNodes(edit.find((_, node) => node.type === ImpactList)).some(
          (node) => node.type === GitPatRemovalEffects,
        ),
      ).toBe(true);
      expect(mocks.pat.editRepositories).not.toHaveBeenCalled();
      mocks.pat.editRepositories.mockResolvedValue({ integrationId });
      edit.testId("settings-git-pat-edit-confirm").onClick?.({ preventDefault: vi.fn() });
      await vi.waitFor(() => {
        expect(mocks.pat.editRepositories).toHaveBeenCalledWith({
          accountId,
          integrationId,
          ...pair,
          repoUrls: [coverage[1]?.repoUrl],
        });
      });
    });

    it("never saves a draft canceled while its preview was running", async () => {
      const preview = deferred<object>();
      mocks.pat.previewImpact.mockReturnValue(preview.promise);
      const edit = mountEdit(patDetail());
      (edit.editor().onChange as (rows: { id: number; value: string }[]) => void)([
        { id: 0, value: `${origin}/acme/api` },
        { id: 1, value: `${origin}/acme/new` },
      ]);
      edit.submit();
      await vi.waitFor(() => {
        expect(mocks.pat.previewImpact).toHaveBeenCalledOnce();
      });
      edit.find((_, node) => node.type === SettingsFormActions).props.onCancel?.();
      expect(mocks.pat.subview?.pop).toHaveBeenCalledWith(7);
      preview.resolve({ current: [], proposed: [], lost: [], ...pair });
      await preview.promise;
      await drain();
      expect(mocks.pat.editRepositories).not.toHaveBeenCalled();
      expect(edit.onCommitted).not.toHaveBeenCalled();
    });

    it("lets Cancel leave while the preview runs, but not once the save is sent", async () => {
      const preview = deferred<object>();
      mocks.pat.previewImpact.mockReturnValue(preview.promise);
      const saved = deferred<{ integrationId: string }>();
      mocks.pat.editRepositories.mockReturnValue(saved.promise);
      const edit = mountEdit(patDetail());
      const formActions = () => edit.find((_, node) => node.type === SettingsFormActions).props;
      expect(formActions()).toMatchObject({ pending: false, cancelDisabled: false });
      (edit.editor().onChange as (rows: { id: number; value: string }[]) => void)([
        { id: 0, value: `${origin}/acme/api` },
        { id: 1, value: `${origin}/acme/new` },
      ]);
      edit.submit();
      await vi.waitFor(() => {
        expect(mocks.pat.previewImpact).toHaveBeenCalledOnce();
      });
      expect(formActions()).toMatchObject({ pending: true, cancelDisabled: false });
      expect(edit.html()).not.toContain("settings-git-pat-dispatched");
      preview.resolve({ current: [], proposed: [], lost: [], ...pair });
      await vi.waitFor(() => {
        expect(mocks.pat.editRepositories).toHaveBeenCalledOnce();
      });
      expect(formActions()).toMatchObject({ pending: true, cancelDisabled: true });
      expect(edit.html()).toContain('data-testid="settings-git-pat-dispatched"');
      saved.resolve({ integrationId });
      await vi.waitFor(() => {
        expect(edit.onCommitted).toHaveBeenCalledWith("Repositories saved");
      });
    });

    it("goes stale on mismatched batches and only offers a review in Detail", async () => {
      const coverage = Array.from({ length: 50 }, (_, index) =>
        repo(`acme/group-with-a-fairly-long-name/sub-group-name/repository-${String(index)}`),
      );
      mocks.pat.previewImpact.mockImplementation(() =>
        Promise.resolve({
          current: [],
          proposed: [],
          lost: [],
          lifecycleRevision: mocks.pat.previewImpact.mock.calls.length === 1 ? 3 : 4,
          accessRevision: 5,
        }),
      );
      const edit = mountEdit(patDetail({ coverage }));
      edit.submit();
      await drain();
      const html = edit.html();
      expect(html).toContain('data-testid="settings-git-pat-stale"');
      expect(html).toContain('data-testid="settings-git-pat-review-changes"');
      expect(html).not.toContain("settings-git-pat-load-latest");
      expect(edit.find((_, node) => node.type === SettingsFormActions).props.disabled).toBe(true);
      const previews = mocks.pat.previewImpact.mock.calls.length;
      edit.submit();
      await drain();
      expect(mocks.pat.previewImpact).toHaveBeenCalledTimes(previews);
      expect(mocks.pat.editRepositories).not.toHaveBeenCalled();
      edit.find((props) => props.onReview !== undefined).props.onReview?.();
      expect(edit.onStale).toHaveBeenCalledOnce();
      expect(mocks.pat.subview?.pop).toHaveBeenCalledExactlyOnceWith(7);
      expect(edit.onStale.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.pat.subview?.pop.mock.invocationCallOrder[0] ?? 0,
      );
      expect(mocks.pat.confirm).not.toHaveBeenCalled();
      expect(mocks.pat.getData).not.toHaveBeenCalled();
    });
  });

  it("bounds a long impact list in a scrollable region so dialog actions stay reachable", () => {
    const html = renderToStaticMarkup(
      createElement(
        ImpactList,
        { label: "Affected remotes" },
        createElement(GitPatRemovalEffects, {
          impact: {
            kind: "git_pat",
            projectId: "p1",
            projectSlug: "api",
            remotes: [{ remoteId: "r1", remoteName: "origin", repoUrl: "https://x.test/a/b" }],
          },
        }),
      ),
    );
    expect(html).toMatch(
      /<span[^>]*role="region"[^>]*aria-label="Affected remotes"[^>]*tabindex="0"/u,
    );
    expect(html).toMatch(/class="[^"]*max-h-\[50dvh\][^"]*overflow-y-auto/u);
    // A long URL must not set the dialog's minimum width.
    expect(html).toMatch(/class="[^"]*min-w-0[^"]*wrap-anywhere/u);
  });

  describe("replace token", () => {
    function mountReplace() {
      const onCommitted = vi.fn();
      const onStale = vi.fn();
      const view = mount(GitPatReplaceSubview, {
        accountId,
        integrationId,
        detail: patDetail(),
        onCommitted,
        onStale,
      });
      const type = (value: string) => {
        (
          view.find((props) => props.id === "git-pat-replace-token").props.onChange as (
            v: string,
          ) => void
        )(value);
      };
      const submit = () => {
        view
          .find((props) => props.onSubmit !== undefined)
          .props.onSubmit?.({
            preventDefault: vi.fn(),
          });
      };
      const disabled = () =>
        view.find((_, node) => node.type === SettingsFormActions).props.disabled;
      return { ...view, onCommitted, onStale, type, submit, disabled };
    }

    it("replaces with the frozen pair and a sealed token, then pops its entry", async () => {
      mocks.pat.replace.mockResolvedValue({ integrationId });
      const replace = mountReplace();
      replace.type("glpat-secretValue9876");
      replace.submit();
      await vi.waitFor(() => {
        expect(replace.onCommitted).toHaveBeenCalledWith("Token replaced");
      });
      const sent = mocks.pat.replace.mock.calls[0]?.[0] as object;
      expect(sent).toEqual({
        accountId,
        integrationId,
        lifecycleRevision: 3,
        accessRevision: 5,
        token: { envelope: TEST_SEALED_ENVELOPE, last4: "9876" },
      });
      expect(JSON.stringify(sent)).not.toContain("glpat-secretValue9876");
      expect(mocks.pat.subview?.pop).toHaveBeenCalledWith(7);
    });

    it("never sends a replacement canceled while the token was being sealed", async () => {
      const sealing = deferred<typeof TEST_SEALED_ENVELOPE>();
      vi.mocked(sealSecret).mockReturnValueOnce(sealing.promise);
      const replace = mountReplace();
      replace.type("glpat-secretValue9876");
      replace.submit();
      replace.find((_, node) => node.type === SettingsFormActions).props.onCancel?.();
      expect(mocks.pat.subview?.pop).toHaveBeenCalledWith(7);
      sealing.resolve(TEST_SEALED_ENVELOPE);
      await sealing.promise;
      await drain();
      expect(mocks.pat.replace).not.toHaveBeenCalled();
      expect(replace.onCommitted).not.toHaveBeenCalled();
    });

    it("lets Cancel leave while the token is sealed, but not once the replacement is sent", async () => {
      const sealing = deferred<typeof TEST_SEALED_ENVELOPE>();
      vi.mocked(sealSecret).mockReturnValueOnce(sealing.promise);
      const sent = deferred<{ integrationId: string }>();
      mocks.pat.replace.mockReturnValue(sent.promise);
      const replace = mountReplace();
      const formActions = () => replace.find((_, node) => node.type === SettingsFormActions).props;
      replace.type("glpat-secretValue9876");
      replace.submit();
      expect(formActions()).toMatchObject({ pending: true, cancelDisabled: false });
      expect(replace.html()).not.toContain("settings-git-pat-dispatched");
      sealing.resolve(TEST_SEALED_ENVELOPE);
      await vi.waitFor(() => {
        expect(mocks.pat.replace).toHaveBeenCalledOnce();
      });
      expect(formActions()).toMatchObject({ pending: true, cancelDisabled: true });
      expect(replace.html()).toContain('data-testid="settings-git-pat-dispatched"');
      sent.resolve({ integrationId });
      await vi.waitFor(() => {
        expect(replace.onCommitted).toHaveBeenCalledWith("Token replaced");
      });
    });

    it.each([
      ["a changed-token refusal", true],
      ["a newer read of the token", false],
    ] as const)("stops after %s and leaves only a review in Detail", async (_cause, refused) => {
      mocks.pat.replace.mockRejectedValueOnce(patRefusal("git_pat_changed", "CONFLICT"));
      const replace = mountReplace();
      replace.type("glpat-secretValue9876");
      if (refused) {
        replace.submit();
        await drain();
        expect(mocks.pat.replace).toHaveBeenCalledOnce();
      } else {
        mocks.pat.get = { data: patDetail({ lifecycleRevision: 4 }), ...ok };
      }
      const html = replace.html();
      expect(html).toContain('data-testid="settings-git-pat-stale"');
      expect(html).toContain('data-testid="settings-git-pat-review-changes"');
      expect(html).not.toContain("settings-git-pat-load-latest");
      expect(replace.disabled()).toBe(true);
      expect(replace.find((props) => props.id === "git-pat-replace-token").props.disabled).toBe(
        true,
      );
      replace.submit();
      await drain();
      expect(mocks.pat.replace).toHaveBeenCalledTimes(refused ? 1 : 0);
      replace.find((props) => props.onReview !== undefined).props.onReview?.();
      expect(replace.onStale).toHaveBeenCalledOnce();
      expect(mocks.pat.subview?.pop).toHaveBeenCalledExactlyOnceWith(7);
      expect(replace.onStale.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.pat.subview?.pop.mock.invocationCallOrder[0] ?? 0,
      );
      // The typed token does not outlive the decision it was typed for.
      expect(replace.find((props) => props.id === "git-pat-replace-token").props.value).toBe("");
      expect(mocks.pat.confirm).not.toHaveBeenCalled();
    });

    it("drops the typed token and shows unavailable once the token cannot be read", () => {
      const replace = mountReplace();
      replace.type("glpat-secretValue9876");
      mocks.pat.get = {
        data: patDetail(),
        isError: true,
        error: { message: "integration_not_found", data: { code: "NOT_FOUND" } },
        isFetchedAfterMount: true,
      };
      expect(replace.html()).toContain("settings-git-pat-unavailable");
      mocks.pat.get = { data: patDetail(), ...ok };
      expect(replace.find((props) => props.id === "git-pat-replace-token").props.value).toBe("");
    });
  });

  describe("integration list", () => {
    const patRow = {
      id: integrationId,
      provider: "git_pat" as const,
      gitProvider: "github" as const,
      status: "membership_expired" as const,
    };

    it.each([true, false])("activates PAT rows only for admins (admin=%s)", (canManage) => {
      const html = renderToStaticMarkup(
        createElement(AccountIntegrationListView, {
          integrations: [patRow],
          isLoading: false,
          canManage,
          onConnectSlack: vi.fn(),
          onAddMcp: vi.fn(),
          onManage: vi.fn(),
        }),
      );
      expect(text(html)).toContain("GitHub PAT");
      expect(text(html)).toContain("Personal access token · ID 0a1b2c3d");
      expect(text(html)).toContain("Membership expired");
      expect(html.includes('aria-label="Manage GitHub PAT 0a1b2c3d"')).toBe(canManage);
      expect(html.includes('tabindex="0"')).toBe(canManage);
    });

    it("wraps a PAT row's name and ID, and shows its health under them on a phone", () => {
      const html = renderToStaticMarkup(
        createElement(AccountIntegrationListView, {
          integrations: [patRow],
          isLoading: false,
          canManage: true,
          onConnectSlack: vi.fn(),
          onAddMcp: vi.fn(),
          onManage: vi.fn(),
        }),
      );
      const classesOf = (pattern: RegExp) => (pattern.exec(html)?.[1] ?? "").split(" ");
      const name = classesOf(/<span class="([^"]*)">GitHub PAT<\/span>/u);
      const id = classesOf(/<span class="([^"]*)"><span class="hidden sm:inline">Personal access/u);
      for (const classes of [name, id]) {
        expect(classes).toContain("whitespace-normal");
        expect(classes).not.toContain("truncate");
      }
      const chips = [...html.matchAll(/<span class="(chip [^"]*)">Membership expired<\/span>/gu)];
      expect(chips.map((match) => match[1])).toEqual([
        "chip error mt-1 sm:hidden",
        "chip error max-sm:hidden",
      ]);
      // The phone chip sits in the identity, the wide one in the Health cell.
      const idAt = html.indexOf('<span class="mono">0a1b2c3d</span>');
      expect(chips[0]?.index).toBeGreaterThan(idAt);
      expect(html.slice(idAt, chips[1]?.index)).toContain("</td>");
    });

    function mountSettings(myRole = "member") {
      return mount(AccountIntegrationsSettings, { accountId, accountSlug: "acme", myRole });
    }

    it("keeps native rows while the PAT list loads, with no skeleton or empty state", () => {
      mocks.inventory = [
        {
          id: "app",
          provider: "github_app",
          status: "connected",
          githubApp: { targetLogin: "acme", repositorySelection: "all" },
        },
      ];
      mocks.pat.list = { data: undefined, isLoading: true, isError: false, refetch: vi.fn() };
      const view = mountSettings();
      const props = view.root().props as Props & {
        integrations: { id: string }[];
        isLoading: boolean;
        suppressEmpty: boolean;
        patListStatus: ReactNode;
      };
      expect(props.isLoading).toBe(false);
      expect(props.suppressEmpty).toBe(true);
      expect(props.integrations.map((row) => row.id)).toEqual(["app"]);
      expect(renderToStaticMarkup(props.patListStatus as ReactElement)).toContain(
        "Loading personal access tokens",
      );
      const html = view.html();
      expect(text(html)).toContain("acme");
      expect(text(html)).not.toContain("No integrations connected");
    });

    it("shows a PAT list failure with its own Retry, after a removal left the cache without the row", () => {
      mocks.pat.list = {
        data: [{ id: "other", gitProvider: "gitlab", status: "verified" }],
        isLoading: false,
        isError: true,
        refetch: vi.fn(() => Promise.resolve()),
      };
      const view = mountSettings("admin");
      const props = view.root().props as Props & {
        integrations: { id: string }[];
        patListStatus: ReactElement;
      };
      expect(props.integrations.map((row) => row.id)).toEqual(["other"]);
      expect(text(view.html())).toContain("Personal access tokens could not be loaded.");
      const retry = jsxNodes<Props>(props.patListStatus).find(
        (node) => node.props["data-testid"] === "settings-git-pat-list-retry",
      );
      retry?.props.onClick?.();
      expect(mocks.pat.list.refetch).toHaveBeenCalledOnce();
    });
  });
});
