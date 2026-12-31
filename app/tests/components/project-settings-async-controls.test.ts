import { isValidElement, type ReactElement, type ReactNode } from "react";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { TRPCClientError } from "@trpc/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectSettingsDocumentKinds } from "@/components/project-settings-document-kinds";
import { ProjectSettingsHarnesses } from "@/components/project-settings-harnesses";
import { ProjectSettingsMemories } from "@/components/project-settings-memories";
import { ProjectSettingsMemoryKinds } from "@/components/project-settings-memory-kinds";
import { ProjectSettingsModels } from "@/components/project-settings-models";
import { ProjectSettingsTaskLabels } from "@/components/project-settings-task-labels";
import type { ProjectHarnessSettings } from "@/lib/harness-settings";
import { ProjectSettingsProject } from "@/components/project-settings-project";
import { PROJECT_DESCRIPTION_MAX } from "@/lib/project-description";
import {
  TemplateFieldEditor,
  type TemplateFieldEditorProps,
} from "@/components/template-field-editor";
import { BranchNameTemplateField } from "@/components/project-settings-repository";
import { ProjectSettingsLinks } from "@/components/project-settings-links";
import { ProjectSettingsRuleSections } from "@/components/project-settings-rules";
import { GitlabInstanceSubview } from "@/components/settings/gitlab-instance-settings";
import {
  IntegrationProjectAccessSection,
  ProjectAccessControls,
  ProjectIntegrationListView,
  StaleIntegrationAccessError,
  type IntegrationAccessActions,
  type ProjectIntegrationView,
  McpConnectionDetailView,
  SlackAddProjectForm,
  SlackConnectionDetailView,
  type AccessRemovalPreview,
  type McpDetailActions,
  type SlackAccountIntegrationView,
  type SlackDetailActions,
  type SlackProjectBindingView,
} from "@/components/settings/integration-settings-views";
import { ProjectSettingsWorkflows, type RoleRow } from "@/components/project-settings-workflows";
import {
  AGENT_AUDIENCE_BITS,
  DEFAULT_POLL_GUARDRAIL_SETTINGS,
  type AgentAudience,
} from "@/lib/guardrails";
import type { AgentConfig, PollGuardrailSettings } from "@/server/db/json-types";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import { callChild, jsxNodes } from "../helpers/shallow-component";
import { deferred } from "../helpers/client-commands";
import { must } from "../helpers/assert";
import { SelectItem, SelectValue } from "@/components/ui/select";
import { InlineSaveCheck } from "@/components/ui/inline-save-check";
import type { SlackBindingPairCheck } from "@/lib/slack-binding-pair";
import { AlertDialog, AlertDialogAction } from "@/components/ui/alert-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { ToggleGroup } from "@/components/ui/toggle-group";
import { PillsInput } from "@/components/pills-input";
import { RemoteForge } from "@/components/settings/forge-automation";
import { InstancePrivateForgeHostsSettings } from "@/components/settings/instance-private-forge-hosts-settings";

type WorkflowUpdate = inferRouterInputs<AppRouter>["workflow"]["update"];
type PollUpdate = inferRouterInputs<AppRouter>["rules"]["updatePollSettings"];
interface WorkflowFixture {
  id: string;
  name: string;
  roleIds: string[];
  coordinatorRoleId: string;
  agentOverrides: Record<string, AgentConfig>;
}

interface Created {
  id: string;
  name: string;
}
interface EditorWrite {
  projectId: string;
  id?: string;
  name?: string;
  description?: string;
  content?: string;
  modelMatch?: string;
}
interface ProjectFixture {
  description: string;
  harnessSettings: ProjectHarnessSettings | null;
  accountId: string;
  repoUrl: string | null;
  branchNameTemplate: string | null;
  id: string;
  gitToken: null;
  connection: null;
  slug: string;
  validatorMaxTodos: number;
  autoResumeOnQuota: boolean;
}

type PrivateHosts = inferRouterOutputs<AppRouter>["instanceAdmin"]["privateForgeHosts"]["get"];
type PrivateHostsInput = inferRouterInputs<AppRouter>["instanceAdmin"]["privateForgeHosts"]["set"];
type ForgeAutomation = inferRouterOutputs<AppRouter>["projectRemotes"]["forgeAutomation"];
const fake = vi.hoisted(() => ({
  forgeAutomation: null as ForgeAutomation | null,
  forgeAutomationError: null as Error | null,
  readForge: vi.fn<() => Promise<ForgeAutomation>>(),
  privateHosts: { rules: [], source: "default" } as PrivateHosts,
  savePrivateHosts: vi.fn<(input: PrivateHostsInput) => Promise<PrivateHosts>>(),
  description: "Initial description",
  slug: "project-1",
  repoUrl: null as string | null,
  branchNameTemplate: null as string | null,
  harnessSettings: null as ProjectHarnessSettings | null,
  getProject: vi.fn<() => Promise<ProjectFixture>>(),
  updateHarness:
    vi.fn<(input: { id: string; harnessSettings: ProjectHarnessSettings }) => Promise<void>>(),
  subview: null as ReactElement<Node> | null,
  close: vi.fn(),
  createLabel: vi.fn<(input: EditorWrite) => Promise<Created>>(),
  updateLabel: vi.fn<(input: EditorWrite) => Promise<Created>>(),
  createMemory: vi.fn<(input: EditorWrite) => Promise<Created & { kindId: string }>>(),
  updateMemory: vi.fn<(input: EditorWrite) => Promise<Created>>(),
  createMemoryKind: vi.fn<(input: EditorWrite) => Promise<Created>>(),
  updateMemoryKind: vi.fn<(input: EditorWrite) => Promise<Created>>(),
  createWorkflow: vi.fn<(input: EditorWrite) => Promise<Created>>(),
  updateWorkflowForm: vi.fn<(input: EditorWrite) => Promise<Created>>(),
  createKind: vi.fn<(input: EditorWrite) => Promise<Created>>(),
  updateKind: vi.fn<(input: EditorWrite) => Promise<Created>>(),
  createModel: vi.fn<(input: EditorWrite) => Promise<Created>>(),
  updateModel: vi.fn<(input: EditorWrite) => Promise<Created>>(),
  updateDescription: vi.fn<(input: { id: string; description: string }) => Promise<void>>(),
  updateSlug: vi.fn<(input: { id: string; slug: string }) => Promise<void>>(),
  updateBranchName:
    vi.fn<(input: { id: string; branchNameTemplate: string | null }) => Promise<void>>(),
  updateRepo: vi.fn<(input: { id: string; repoUrl: string }) => Promise<void>>(),
  pollSettings: null as PollGuardrailSettings | null,
  pollCached: undefined as PollGuardrailSettings | undefined,
  updatePoll: vi.fn<(input: PollUpdate) => Promise<PollGuardrailSettings>>(),
  reserveGitlab: vi.fn(),
  createGitlab:
    vi.fn<
      (input: {
        accountId: string;
        id: string;
        hostUrl: string;
        applicationId: string;
        clientSecret: string;
      }) => Promise<void>
    >(),
  remove: vi.fn<(input: { projectId: string; targetProjectId: string }) => Promise<void>>(),
  workflow: null as WorkflowFixture | null,
  updateWorkflow:
    vi.fn<(input: WorkflowUpdate) => Promise<{ agentOverrides: Record<string, AgentConfig> }>>(),
  confirm: vi.fn<() => Promise<void>>(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
const harness = await vi.hoisted(async () => {
  const { shallowHooks } = await import("../helpers/shallow-hooks");
  return shallowHooks();
});
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  ...harness.hooks,
  useLayoutEffect: harness.hooks.useEffect,
  useId: () => "test-inline-edit",
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/settings/settings-modal-shell", () => ({
  useSettingsSubview: () => ({
    open: ({ content }: { content: ReactElement<Node> }) => {
      fake.subview = content;
    },
    close: fake.close,
    push: ({ content }: { content: ReactElement<Node> }) => {
      fake.subview = content;
      return 1;
    },
    pop: fake.close,
  }),
  openOwnSubview: (
    subview: { open: (view: { content: ReactElement<Node> }) => number },
    view: (dismiss: () => void) => { content: ReactElement<Node> },
  ) => subview.open(view(fake.close)),
}));
vi.mock("@/contexts/settings-modal", () => ({
  useSettingsModalOptional: () => null,
  useSettingsModal: () => null,
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => queryClient,
}));
vi.mock("@/hooks/use-setting-source", () => ({
  useSettingSource: <T>(_key: readonly object[], read: () => T | undefined) => ({
    confirm: fake.confirm,
    source: { queryClient, queryKey: _key, read },
  }),
}));
vi.mock("@/hooks/use-available-adapters", () => ({
  useAvailableAdapters: () => ({ adapters: [] }),
}));
vi.mock("@/hooks/use-dnd-reorder", () => ({
  useDndReorder: ({ items }: { items: WorkflowFixture[] }) => ({
    order: items.map((item) => item.id),
    getItemProps: () => ({}),
  }),
}));
vi.mock("sonner", () => ({ toast: fake.toast }));
vi.mock("@/components/providers", () => {
  const query = { invalidate: () => Promise.resolve() };
  const mutate = { useMutation: () => ({ mutate: vi.fn() }) };
  const empty = { useQuery: () => ({ data: [] }) };
  function editorMutation<T extends Created>(write: (input: EditorWrite) => Promise<T>) {
    return {
      useMutation: (callbacks?: {
        onSuccess?: (value: T, variables: EditorWrite) => Promise<void>;
      }) => ({
        mutateAsync: async (input: EditorWrite) => {
          const result = await write(input);
          await callbacks?.onSuccess?.(result, input);
          return result;
        },
      }),
    };
  }
  const matrix = () => ({ workflows: fake.workflow ? [fake.workflow] : [] });
  return {
    trpc: {
      task: { list: { _def: () => ({ path: ["task", "list"] }) } },
      search: { everything: { _def: () => ({ path: ["search", "everything"] }) } },
      useUtils: () => ({
        instanceAdmin: {
          privateForgeHosts: {
            get: {
              setData: (_input: undefined, value: PrivateHosts) => {
                fake.privateHosts = value;
              },
            },
          },
        },
        project: {
          listLinks: query,
          get: { ...query, getData: () => queryClient.getQueryData(projectKey) },
          list: query,
          listForAccount: query,
          forgeAutomation: query,
        },
        taskLabel: { list: query },
        document: { kinds: query },
        memory: { kinds: query, list: query, graph: query },
        rules: {
          listProjectModels: query,
          getPollSettings: {
            ...query,
            getData: () => fake.pollCached,
            setData: (_input: { projectId: string }, value: PollGuardrailSettings) => {
              fake.pollCached = value;
            },
          },
        },
        loop: { list: query, get: query },
        workflow: { matrix: { ...query, getData: matrix }, list: query },
        role: { list: query },
        task: { projectSetupSlice: query },
        directory: { listAccountIntegrations: query, integrationCapabilities: query },
        projectRemotes: { forgeAutomation: { ...query, setData: vi.fn() } },
        client: { projectRemotes: { forgeAutomation: { query: fake.readForge } } },
      }),
      directory: {
        integrationCapabilities: {
          _def: () => ({ path: ["directory", "integrationCapabilities"] }),
          useQuery: () => ({ data: { canManage: true }, error: null }),
        },
      },
      project: {
        managerHome: { _def: () => ({ path: ["project", "managerHome"] }) },
        get: {
          _def: () => ({ path: ["project", "get"] }),
          useQuery: () => ({ data: queryClient.getQueryData(projectKey) }),
        },
        update: {
          useMutation: () => ({
            mutateAsync: (
              input: { id: string } & (
                | { description: string }
                | { slug: string }
                | { repoUrl: string }
                | { branchNameTemplate: string | null }
                | { harnessSettings: ProjectHarnessSettings }
              ),
            ) => {
              if ("description" in input) return fake.updateDescription(input);
              if ("slug" in input) return fake.updateSlug(input);
              if ("branchNameTemplate" in input) return fake.updateBranchName(input);
              if ("repoUrl" in input) return fake.updateRepo(input);
              return fake.updateHarness(input);
            },
          }),
        },
        listLinks: {
          useQuery: () => ({
            data: {
              source: { slug: "project-1" },
              canManage: true,
              availableTargets: [],
              links: [
                { id: "target-a", slug: "first" },
                { id: "target-b", slug: "second" },
              ],
            },
          }),
        },
        removeLink: { useMutation: () => ({ mutateAsync: fake.remove }) },
      },
      projectRemotes: {
        forgeAutomation: {
          _def: () => ({ path: ["projectRemotes", "forgeAutomation"] }),
          useQuery: () => ({ data: fake.forgeAutomation, error: fake.forgeAutomationError }),
        },
        connectForgeAutomation: {
          useMutation: () => ({ mutateAsync: vi.fn(), error: null, reset: vi.fn() }),
        },
        list: empty,
        get: {
          useQuery: () => ({
            isPending: false,
            data: {
              version: "version",
              defaultRemoteId: "remote",
              remotes: [
                {
                  id: "remote",
                  name: "origin",
                  state: "attached",
                  repoUrl: fake.repoUrl,
                  defaultBranch: "main",
                  gitProvider: "gitlab",
                  isDefault: true,
                  connection: null,
                },
              ],
            },
            refetch: vi.fn(),
          }),
        },
      },
      instanceAdmin: {
        privateForgeHosts: {
          get: { useQuery: () => ({ data: fake.privateHosts }) },
          set: { useMutation: () => ({ mutateAsync: fake.savePrivateHosts }) },
        },
      },
      accountGitlabInstance: {
        prepare: {
          useMutation: () => ({
            mutate: fake.reserveGitlab,
            data: { id: "reserved", redirectUri: "https://callback.example.test" },
            isPending: false,
          }),
        },
        create: { useMutation: () => ({ mutateAsync: fake.createGitlab }) },
      },
      memory: {
        descriptionsBySeqs: { _def: () => ({ path: ["memory", "descriptionsBySeqs"] }) },
        kinds: { useQuery: () => ({ data: [{ id: "kind-1", name: "component" }] }) },
        list: { useQuery: () => ({ data: { items: [], total: 0 } }) },
        graph: { useQuery: () => ({ data: undefined }) },
        deleteKind: mutate,
        createKind: editorMutation(fake.createMemoryKind),
        updateKind: editorMutation(fake.updateMemoryKind),
        create: editorMutation(fake.createMemory),
        update: editorMutation(fake.updateMemory),
      },
      taskLabel: {
        list: empty,
        reorder: mutate,
        delete: mutate,
        create: editorMutation(fake.createLabel),
        update: editorMutation(fake.updateLabel),
      },
      document: {
        kinds: empty,
        deleteKind: mutate,
        createKind: editorMutation(fake.createKind),
        updateKind: editorMutation(fake.updateKind),
      },
      rules: {
        listProjectModels: empty,
        deleteProjectModel: mutate,
        createProjectModel: editorMutation(fake.createModel),
        updateProjectModel: editorMutation(fake.updateModel),
        getPollSettings: {
          _def: () => ({ path: ["rules", "getPollSettings"] }),
          useQuery: () => ({ data: fake.pollSettings }),
        },
        updatePollSettings: { useMutation: () => ({ mutateAsync: fake.updatePoll }) },
        listPromptRules: empty,
        listCommandDenials: empty,
        reorderPromptRules: mutate,
        reorderCommandDenials: mutate,
        deletePromptRule: mutate,
        deleteCommandDenial: mutate,
      },
      role: {
        list: { useQuery: () => ({ data: [coordinator, member] }) },
        delete: mutate,
        restore: mutate,
      },
      workflow: {
        matrix: {
          _def: () => ({ path: ["workflow", "matrix"] }),
          useQuery: () => ({ data: matrix() }),
        },
        list: { useQuery: () => ({ data: [] }) },
        reorder: mutate,
        delete: mutate,
        restore: mutate,
        create: editorMutation(fake.createWorkflow),
        update: {
          useMutation: (callbacks?: {
            onSuccess?: (value: Created, variables: EditorWrite) => Promise<void>;
          }) =>
            callbacks?.onSuccess
              ? editorMutation(fake.updateWorkflowForm).useMutation(callbacks)
              : { mutate: vi.fn(), mutateAsync: fake.updateWorkflow },
        },
      },
    },
  };
});
const coordinator: RoleRow = {
  id: "coordinator",
  name: "Coordinator",
  description: "",
  systemPrompt: "",
  agent: { type: "claude", model: "sonnet" },
  avatarVariant: 0,
  avatarImage: null,
  deletedAt: null,
};
const member: RoleRow = { ...coordinator, id: "worker", name: "Worker" };
const projectId = "project-1";
const projectKey = [["project", "get"], { input: { id: projectId }, type: "query" }] as const;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const observers: (() => void)[] = [];
function serverProject(): ProjectFixture {
  return {
    description: fake.description,
    harnessSettings: fake.harnessSettings,
    accountId: "account-1",
    id: projectId,
    repoUrl: fake.repoUrl,
    branchNameTemplate: fake.branchNameTemplate,
    slug: fake.slug,
    gitToken: null,
    connection: null,
    validatorMaxTodos: 20,
    autoResumeOnQuota: false,
  };
}
function observeProject() {
  const observer = new QueryObserver(queryClient, {
    queryKey: projectKey,
    queryFn: fake.getProject,
    refetchOnMount: false,
  });
  observers.push(observer.subscribe(() => undefined));
  return observer;
}

interface Node {
  children?: ReactNode;
  project?: ProjectFixture;
  className?: string;
  open?: boolean;
  action?: ReactNode;
  id?: string;
  checked?: boolean;
  pending?: boolean;
  submitLabel?: string;
  confirmLabel?: string;
  "aria-label"?: string;
  projectId?: string;
  initialDescription?: string;
  targetProjectId?: string;
  "data-testid"?: string;
  "data-async"?: string;
  role?: string;
  "aria-invalid"?: boolean;
  label?: string;
  description?: string;
  value?: string;
  binding?: SlackProjectBindingView;
  disabled?: boolean;
  onClick?: (event: { target: null }) => void;
  onOpenChange?: (open: boolean) => void;
  onBlur?: (event: { relatedTarget: object }) => void;
  onKeyDown?: (event: { key: string; metaKey?: boolean; preventDefault: () => void }) => void;
  onCheckedChange?: (value: boolean) => void;
  onValueChange?: (value: string) => void;
  onChangeCapture?: () => void;
  onFocusCapture?: () => void;
  composerRef?: { current: { getMarkdown(): string } | null };
  onChange?: (event: { target: { value: string } }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
  onSave?: () => void;
  workflow?: WorkflowFixture;
  configState?: string;
  agentOverrides?: Record<string, AgentConfig>;
  onAgentConfigChange?: (role: RoleRow, config: AgentConfig) => void;
}
const tick = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  fake.description = "Initial description";
  fake.slug = "project-1";
  fake.repoUrl = null;
  fake.branchNameTemplate = null;
  fake.harnessSettings = null;
  fake.subview = null;
  fake.forgeAutomation = null;
  fake.forgeAutomationError = null;
  fake.pollSettings = { ...DEFAULT_POLL_GUARDRAIL_SETTINGS, revision: 3 };
  fake.pollCached = undefined;
  fake.updatePoll
    .mockReset()
    .mockImplementation(({ projectId: _id, expectedRevision, ...values }) =>
      Promise.resolve({ ...values, version: 1, revision: expectedRevision + 1 }),
    );
  fake.getProject.mockImplementation(() => Promise.resolve(serverProject()));
  queryClient.setQueryData(projectKey, serverProject());
  fake.confirm.mockResolvedValue(undefined);
});
afterEach(() => {
  harness.dispose();
  for (const unsubscribe of observers.splice(0)) unsubscribe();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function inlineView(id: string, settings: () => ReactNode) {
  const editor = harness.mount();
  const nodes = () => {
    const child = must(
      jsxNodes<Node>(settings()).find(({ props }) => props.id === id),
      id,
    );
    return jsxNodes<Node>(editor(() => callChild(child)));
  };
  const field = () =>
    must(
      nodes().find(({ type }) => type === "input"),
      "input",
    ).props;
  return {
    field,
    check: () => nodes().find(({ type }) => type === InlineSaveCheck)?.props,
    alert: () => nodes().find(({ props }) => props.role === "alert")?.props,
    fill: (value: string) => {
      field().onChange?.({ target: { value } });
    },
    submit: () => {
      field().onKeyDown?.({ key: "Enter", preventDefault: vi.fn() });
    },
    blur: () => {
      field().onBlur?.({ relatedTarget: {} });
    },
    assertState: (value: string, state: string, dirty: boolean) => {
      const box = must(
        nodes().find(({ props }) => props["data-async"]),
        "InlineEdit box",
      ).props;
      expect(field().value).toBe(value);
      expect(box["data-async"]).toBe(state);
      expect(box.className?.split(" ").includes("dirty")).toBe(dirty);
    },
  };
}

it("retains a refused slug as a retryable draft and discards a canceled rename", async () => {
  const held = deferred<undefined>();
  fake.updateSlug.mockReturnValueOnce(held.promise).mockImplementationOnce(() => {
    fake.slug = "new-slug";
    return Promise.resolve();
  });
  observeProject();
  const root = harness.mount();
  const settings = () => root(() => ProjectSettingsProject({ projectId }));
  const slug = inlineView("project-slug", settings);
  const dialog = () =>
    must(
      jsxNodes<Node>(settings()).find(({ props }) => props.open !== undefined),
      "rename dialog",
    ).props;
  const accept = () => {
    must(
      jsxNodes<Node>(settings()).find(
        ({ props }) => props["data-testid"] === "project-slug-rename-confirm",
      ),
      "confirm rename",
    ).props.onClick?.({ target: null });
  };

  slug.fill("canceled-slug");
  slug.submit();
  expect(dialog().open).toBe(true);
  slug.blur();
  expect(fake.updateSlug).not.toHaveBeenCalled();
  dialog().onOpenChange?.(false);
  expect(dialog().open).toBe(false);
  slug.assertState("project-1", "idle", false);

  slug.fill("new-slug");
  slug.submit();
  accept();
  expect(dialog().open).toBe(false);
  expect(fake.updateSlug).toHaveBeenCalledExactlyOnceWith({ id: projectId, slug: "new-slug" });
  slug.assertState("new-slug", "saving", false);

  held.reject(new Error("Slug is already in use"));
  await tick();
  slug.blur();
  slug.assertState("new-slug", "error", true);
  expect(fake.toast.error).toHaveBeenCalledExactlyOnceWith("Slug is already in use");
  expect(queryClient.getQueryData(projectKey)).toMatchObject({ slug: "project-1" });

  slug.submit();
  expect(dialog().open).toBe(true);
  accept();
  await tick();
  expect(fake.updateSlug.mock.calls).toEqual([
    [{ id: projectId, slug: "new-slug" }],
    [{ id: projectId, slug: "new-slug" }],
  ]);
  slug.assertState("new-slug", "saved", false);
  expect(queryClient.getQueryData(projectKey)).toMatchObject({ slug: "new-slug" });
});

it("keeps the branch template draft on blur/refetch and rejection, previews live, and saves via Enter or the inline check", async () => {
  fake.repoUrl = "https://git.example.test/org/repo";
  queryClient.setQueryData(projectKey, serverProject());
  observeProject();
  fake.updateBranchName
    .mockRejectedValueOnce(new Error("Branch name rejected"))
    .mockImplementation((input) => {
      fake.branchNameTemplate = input.branchNameTemplate;
      return Promise.resolve();
    });
  const field = harness.mount();
  const render = () => field(() => BranchNameTemplateField({ project: serverProject() }));
  const editor = () =>
    must(
      jsxNodes<TemplateFieldEditorProps & { children?: ReactNode }>(render()).find(
        ({ type }) => type === TemplateFieldEditor,
      ),
      "template field",
    ).props;
  const check = () =>
    jsxNodes<Node>(render()).find(
      ({ props }) => props["data-testid"] === "project-branch-name-save",
    )?.props;
  const save = () => must(check(), "inline save check");
  const alert = () =>
    jsxNodes<Node>(render()).find(({ props }) => props.role === "alert")?.props.children;
  const preview = () =>
    jsxNodes<Node>(render()).find(({ type }) => type === "code")?.props.children;

  expect(preview()).toBe("unc/add-login-123/coordinator");
  expect(check()).toBeUndefined();
  const box = () =>
    must(
      jsxNodes<Node>(render()).find(({ props }) => props.onFocusCapture),
      "template box",
    ).props;
  const composer = must(
    jsxNodes<Node>(render()).find(({ props }) => props.composerRef)?.props.composerRef,
    "composer",
  );
  box().onFocusCapture?.();
  editor().onChange("{label}/{");
  editor().onSuggestionsOpenChange?.(true);
  expect(alert()).toBeUndefined();
  expect(box()["aria-invalid"]).toBeUndefined();
  expect(save().disabled).toBe(true);
  composer.current = { getMarkdown: () => "{label}/{" };
  editor().onSuggestionsOpenChange?.(false);
  expect(alert()).toBe("Use only the tokens {label}, {channel}, {number} and {slug}.");
  expect(box()["aria-invalid"]).toBe(true);

  composer.current = { getMarkdown: () => "{label}/{slug}" };
  box().onBlur?.({ relatedTarget: {} });
  composer.current = null;
  // Leaving the field and receiving a query update must not replace its draft.
  queryClient.setQueryData(projectKey, serverProject());
  expect(editor().value).toBe("{label}/{slug}");
  expect(alert()).toBe("Include {number} in the branch name template.");
  expect(save().disabled).toBe(true);
  expect(fake.updateBranchName).not.toHaveBeenCalled();

  const valid = "{label}/{number}-{slug}";
  editor().onChange(valid);
  expect(preview()).toBe("feature/123-add-login");
  expect(alert()).toBeUndefined();
  save().onSave?.();
  await tick();
  expect(editor().value).toBe(valid);
  expect(alert()).toBe("Branch name rejected");
  // A refusal restores the acknowledged value, so the check is back to retry.
  expect(save().disabled).toBe(false);
  expect(fake.branchNameTemplate).toBeNull();

  save().onSave?.();
  await tick();
  expect(fake.branchNameTemplate).toBe(valid);
  expect(check()).toBeUndefined();
  expect(alert()).toBeUndefined();
  editor().onChange("");
  expect(preview()).toBe("unc/add-login-123/coordinator");
  composer.current = { getMarkdown: () => "" };
  editor().onSubmit?.();
  await tick();
  expect(fake.updateBranchName).toHaveBeenLastCalledWith({
    id: projectId,
    branchNameTemplate: null,
  });
  expect(editor().value).toBe("");
  expect(check()).toBeUndefined();

  // Acknowledging a save cannot replace edits made during the request, even
  // if the editor has not emitted its debounced onChange yet.
  const held = deferred<undefined>();
  fake.updateBranchName.mockReturnValueOnce(held.promise);
  composer.current = { getMarkdown: () => valid };
  editor().onSubmit?.();
  // The submitted draft is the displayed value while the write is held.
  expect(check()).toBeUndefined();
  editor().onChange("new/{number}");
  expect(save().disabled).toBe(true);
  // A later edit still inside the Milkdown debounce, never emitted.
  const newer = "new/{number}-{slug}";
  composer.current = { getMarkdown: () => newer };
  fake.branchNameTemplate = valid;
  held.resolve(undefined);
  await tick();
  expect(editor().value).toBe(newer);
  expect(preview()).toBe("new/123-add-login");
  expect(save().disabled).toBe(false);
});

function descriptionView() {
  const root = harness.mount();
  const editor = harness.mount();
  const before = must(
    jsxNodes<Node>(root(() => ProjectSettingsProject({ projectId }))).find(
      ({ props }) => props.initialDescription !== undefined,
    ),
    "description editor",
  );
  return () => {
    const child = must(
      jsxNodes<Node>(root(() => ProjectSettingsProject({ projectId }))).find(
        ({ props }) => props.initialDescription !== undefined,
      ),
      "description editor",
    );
    expect(child.type).toBe(before.type);
    expect(child.key).toBe(before.key);
    const nodes = jsxNodes<Node>(editor(() => callChild(child)));
    const textarea = must(
      nodes.find(({ props }) => props["data-testid"] === "settings-project-description"),
      "description input",
    );
    const check = nodes.find(
      ({ props }) => props["data-testid"] === "settings-project-description-save",
    )?.props;
    const press = (key: { metaKey?: boolean }) => {
      textarea.props.onKeyDown?.({ key: "Enter", ...key, preventDefault: vi.fn() });
    };
    return {
      textarea: textarea.props,
      check,
      save: () => must(check, "description check"),
      submit: () => {
        press({ metaKey: true });
      },
      enter: () => {
        press({});
      },
    };
  };
}

it("retains a newer project description and leaves it dirty through a held save", async () => {
  observeProject();
  const initial = deferred<undefined>();
  const later = deferred<undefined>();
  fake.updateDescription.mockReturnValueOnce(initial.promise).mockReturnValueOnce(later.promise);
  const view = descriptionView();
  expect(view().check).toBeUndefined();
  view().textarea.onChange?.({ target: { value: "Submitted" } });
  expect(view().save().disabled).toBe(false);
  // Plain Enter is a newline in the textarea, never a save.
  view().enter();
  expect(fake.updateDescription).not.toHaveBeenCalled();
  view().submit();
  expect(fake.updateDescription).toHaveBeenCalledExactlyOnceWith({
    id: projectId,
    description: "Submitted",
  });
  expect(view().textarea["data-async"]).toBe("saving");
  // The submitted draft is the displayed value while the write is held.
  expect(view().check).toBeUndefined();
  view().textarea.onChange?.({ target: { value: "Still typing" } });
  expect(view().save().disabled).toBe(true);
  fake.description = "Submitted";
  initial.resolve(undefined);
  await tick();
  expect(view().textarea).toMatchObject({ value: "Still typing", "data-async": "saved" });
  expect(view().save().disabled).toBe(false);
  view().save().onSave?.();
  expect(fake.updateDescription).toHaveBeenLastCalledWith({
    id: projectId,
    description: "Still typing",
  });
  fake.description = "Still typing";
  later.resolve(undefined);
  await tick();
  expect(view().check).toBeUndefined();
  expect(fake.toast.success).not.toHaveBeenCalled();
});

it("keeps a refused project description retryable from the check", async () => {
  observeProject();
  fake.updateDescription.mockRejectedValueOnce(new Error("Description rejected"));
  const view = descriptionView();
  view().textarea.onChange?.({ target: { value: "  Refused  " } });
  view().submit();
  await tick();
  expect(view().textarea).toMatchObject({ value: "  Refused  ", "data-async": "error" });
  expect(view().save().disabled).toBe(false);
  fake.updateDescription.mockImplementationOnce((input) => {
    fake.description = input.description;
    return Promise.resolve();
  });
  view().save().onSave?.();
  expect(fake.updateDescription.mock.calls).toEqual([
    [{ id: projectId, description: "Refused" }],
    [{ id: projectId, description: "Refused" }],
  ]);
  await tick();
  expect(view().check).toBeUndefined();
});

it("disables project description saves over the raw length limit", () => {
  observeProject();
  const view = descriptionView();
  view().textarea.onChange?.({ target: { value: "x".repeat(PROJECT_DESCRIPTION_MAX) + " " } });
  expect(view().save().disabled).toBe(true);
  view().submit();
  expect(fake.updateDescription).not.toHaveBeenCalled();
  view().textarea.onChange?.({ target: { value: "x".repeat(PROJECT_DESCRIPTION_MAX) } });
  expect(view().save().disabled).toBe(false);
});

it("keeps an acknowledged description when the project read-back fails", async () => {
  const observer = observeProject();
  const held = deferred<undefined>();
  fake.updateDescription.mockReturnValueOnce(held.promise);
  fake.getProject.mockRejectedValueOnce(new Error("Read-back unavailable"));

  const view = descriptionView();
  view().textarea.onChange?.({ target: { value: "New description" } });
  view().submit();
  held.resolve(undefined);
  await tick();

  expect(fake.getProject).toHaveBeenCalledOnce();
  expect(observer.getCurrentResult().isError).toBe(true);
  expect(queryClient.getQueryData(projectKey)).toMatchObject({
    description: "Initial description",
  });
  expect(view().textarea).toMatchObject({ value: "New description", "data-async": "saved" });
  expect(view().check).toBeUndefined();

  fake.description = "Confirmed description";
  await observer.refetch();
  expect(view().textarea.value).toBe("Confirmed description");
  expect(view().check).toBeUndefined();
});

function pollView() {
  const root = harness.mount();
  const editor = harness.mount();
  const view = () => {
    const tree = root(() => ProjectSettingsRuleSections({ projectId, variant: "behavior" }));
    const section = must(
      jsxNodes<Node>(tree).find(
        ({ props }) => props["data-testid"] === "settings-poll-loop-section",
      ),
      "Polling loop section",
    );
    const child = must(jsxNodes<Node>(section.props.children)[0], "Poll settings editor");
    return editor(() => callChild(child));
  };
  return {
    view,
    field: (id: string) => inlineView(id, view),
    mode: () =>
      must(
        jsxNodes<Node>(view()).find(({ props }) => props.onValueChange),
        "mode picker",
      ).props,
    modeTrigger: () =>
      must(
        jsxNodes<Node>(view()).find(
          ({ props }) => props["aria-label"] === "Polling protection mode",
        ),
        "mode trigger",
      ).props,
    audience: (audience: AgentAudience) => {
      const frame = harness.mount();
      return () => {
        const child = must(
          jsxNodes<Node & { audience?: AgentAudience }>(view()).find(
            ({ props }) => props.audience === audience,
          ),
          "audience checkbox",
        );
        return must(
          jsxNodes<Node>(frame(() => callChild(child))).find(
            ({ props }) => props.id === `poll-audience-${audience}`,
          ),
          audience,
        ).props;
      };
    },
    /** Why an edit was refused, on the control it was made with. */
    problem: () => {
      for (const { props } of jsxNodes<Node & { hint?: string | null; error?: string | null }>(
        view(),
      ))
        if (props.hint ?? props.error) return props.hint ?? props.error;
      return null;
    },
  };
}

function pollPayload(
  baseline: PollGuardrailSettings,
  patch: Partial<Omit<PollGuardrailSettings, "version" | "revision">>,
): PollUpdate {
  const {
    revision,
    mode,
    audienceMask,
    windowMs,
    nudgeThreshold,
    interruptThreshold,
    interruptDelayMs,
  } = baseline;
  return {
    projectId,
    expectedRevision: revision,
    mode,
    audienceMask,
    windowMs,
    nudgeThreshold,
    interruptThreshold,
    interruptDelayMs,
    ...patch,
  };
}

describe("inline poll settings", () => {
  it.each([
    ["poll-window", "15.5", { windowMs: 15_500 }],
    ["poll-nudge", "7", { nudgeThreshold: 7 }],
    ["poll-interrupt", "9", { interruptThreshold: 9 }],
    ["poll-delay", "150", { interruptDelayMs: 150 }],
  ] as const)("saves %s alone by Enter and by its inline check", async (id, value, patch) => {
    const baseline = must(fake.pollSettings, "poll baseline");
    const view = pollView();
    const field = view.field(id);
    const original = must(field.field().value, "original field value");
    expect(field.check()).toBeUndefined();
    expect(
      jsxNodes<Node>(view.view()).some(
        ({ props }) => props["data-testid"] === "poll-settings-submit",
      ),
    ).toBe(false);
    field.fill(value);
    expect(field.check()?.disabled).toBe(false);
    expect(fake.updatePoll).not.toHaveBeenCalled();
    field.submit();
    await tick();
    expect(fake.updatePoll).toHaveBeenCalledExactlyOnceWith(pollPayload(baseline, patch));
    field.assertState(value, "saved", false);
    const saved = must(fake.pollCached, "acknowledged settings");

    field.fill(original);
    must(field.check()?.onSave, "inline save check")();
    await tick();
    expect(fake.updatePoll.mock.calls).toEqual([
      [pollPayload(baseline, patch)],
      [pollPayload({ ...baseline, revision: saved.revision }, {})],
    ]);
    // Only the edited value is restored to the original, others remain untouched.
    expect(fake.pollCached).toEqual({ ...baseline, revision: baseline.revision + 2 });
    field.assertState(original, "saved", false);
  });

  it.each([
    ["poll-nudge", "8", "Nudge threshold must be less"],
    ["poll-interrupt", "6", "Interrupt threshold must be greater"],
    ["poll-window", "15.5001", "whole milliseconds"],
    ["poll-delay", "150.5", "whole number"],
    ["poll-delay", "-", "whole number"],
    ["poll-nudge", "", "whole number"],
    ["poll-window", "0x20", "whole milliseconds"],
  ] as const)("does not save invalid %s draft %j", (id, raw, message) => {
    const field = pollView().field(id);
    field.fill(raw);
    expect(field.alert()?.children).toContain(message);
    expect(field.field()["aria-invalid"]).toBe(true);
    expect(field.check()?.disabled).toBe(true);
    field.submit();
    expect(fake.updatePoll).not.toHaveBeenCalled();
    expect(field.field().value).toBe(raw);
  });

  it("refuses mode-on with no audience and unchecking the last active audience", async () => {
    const off = {
      ...must(fake.pollSettings, "poll baseline"),
      mode: "off",
      audienceMask: 0,
    } as const;
    fake.pollSettings = off;
    const view = pollView();
    const worker = view.audience("worker");
    view.mode().onValueChange?.("nudge");
    await tick();
    expect(view.mode().value).toBe("off");
    expect(view.modeTrigger()["aria-invalid"]).toBe(true);
    expect(view.problem()).toContain("Select at least one audience");
    expect(fake.updatePoll).not.toHaveBeenCalled();

    worker().onCheckedChange?.(true);
    await tick();
    expect(fake.updatePoll).toHaveBeenCalledExactlyOnceWith(
      pollPayload(off, { audienceMask: AGENT_AUDIENCE_BITS.worker }),
    );
    const withAudience = must(fake.pollCached, "acknowledged audience");
    view.mode().onValueChange?.("nudge");
    await tick();
    expect(fake.updatePoll).toHaveBeenLastCalledWith(pollPayload(withAudience, { mode: "nudge" }));
    expect(view.mode().value).toBe("nudge");
    worker().onCheckedChange?.(false);
    await tick();
    expect(worker().checked).toBe(true);
    expect(worker()["aria-invalid"]).toBe(true);
    expect(view.problem()).toContain("Select at least one audience");
    expect(fake.updatePoll).toHaveBeenCalledTimes(2);
  });

  it("queues removal of the last acknowledged audience behind a pending replacement", async () => {
    const baseline = {
      ...must(fake.pollSettings, "baseline"),
      mode: "nudge",
      audienceMask: AGENT_AUDIENCE_BITS.worker,
    } as const;
    fake.pollSettings = baseline;
    const held = deferred<PollGuardrailSettings>();
    fake.updatePoll.mockReturnValueOnce(held.promise);
    const view = pollView();
    const worker = view.audience("worker");
    const coordinator = view.audience("coordinator");
    expect(worker().checked).toBe(true);
    expect(coordinator().checked).toBe(false);
    coordinator().onCheckedChange?.(true);
    expect(worker().checked).toBe(true);
    expect(coordinator().checked).toBe(true);
    worker().onCheckedChange?.(false);
    await tick();
    expect(view.problem()).toBeNull();
    expect(worker().checked).toBe(false);
    expect(coordinator().checked).toBe(true);
    const mask = AGENT_AUDIENCE_BITS.worker | AGENT_AUDIENCE_BITS.coordinator;
    expect(fake.updatePoll).toHaveBeenCalledExactlyOnceWith(
      pollPayload(baseline, { audienceMask: mask }),
    );

    const acknowledged = { ...baseline, revision: baseline.revision + 1, audienceMask: mask };
    held.resolve(acknowledged);
    await tick();
    expect(fake.updatePoll.mock.calls).toEqual([
      [pollPayload(baseline, { audienceMask: mask })],
      [pollPayload(acknowledged, { audienceMask: AGENT_AUDIENCE_BITS.coordinator })],
    ]);
    expect(fake.pollCached?.audienceMask).toBe(AGENT_AUDIENCE_BITS.coordinator);
    expect(worker().checked).toBe(false);
    expect(coordinator().checked).toBe(true);
    expect(view.problem()).toBeNull();
  });

  it("queues removal of the last audience behind a pending mode-off selection", async () => {
    const baseline = {
      ...must(fake.pollSettings, "baseline"),
      mode: "nudge",
      audienceMask: AGENT_AUDIENCE_BITS.worker,
    } as const;
    fake.pollSettings = baseline;
    const held = deferred<PollGuardrailSettings>();
    fake.updatePoll.mockReturnValueOnce(held.promise);
    const view = pollView();
    const worker = view.audience("worker");
    view.mode().onValueChange?.("off");
    expect(view.mode().value).toBe("off");
    worker().onCheckedChange?.(false);
    await tick();
    expect(view.problem()).toBeNull();
    expect(worker().checked).toBe(false);
    expect(fake.updatePoll).toHaveBeenCalledExactlyOnceWith(pollPayload(baseline, { mode: "off" }));
    const acknowledged = { ...baseline, revision: baseline.revision + 1, mode: "off" } as const;
    held.resolve(acknowledged);
    await tick();
    expect(fake.updatePoll.mock.calls).toEqual([
      [pollPayload(baseline, { mode: "off" })],
      [pollPayload(acknowledged, { audienceMask: 0 })],
    ]);
    expect(fake.pollCached).toMatchObject({ mode: "off", audienceMask: 0 });
    expect(worker().checked).toBe(false);
    expect(view.problem()).toBeNull();
  });

  it("refuses a queued last-audience removal at dispatch when its prerequisite write fails", async () => {
    const baseline = {
      ...must(fake.pollSettings, "baseline"),
      mode: "nudge",
      audienceMask: AGENT_AUDIENCE_BITS.worker,
    } as const;
    fake.pollSettings = baseline;
    const held = deferred<PollGuardrailSettings>();
    fake.updatePoll.mockReturnValueOnce(held.promise);
    const view = pollView();
    const worker = view.audience("worker");
    const coordinator = view.audience("coordinator");
    coordinator().onCheckedChange?.(true);
    worker().onCheckedChange?.(false);
    await tick();
    expect(view.problem()).toBeNull();
    expect(worker().checked).toBe(false);
    held.reject(new Error("Could not add the audience"));
    await tick();
    expect(fake.updatePoll).toHaveBeenCalledExactlyOnceWith(
      pollPayload(baseline, {
        audienceMask: AGENT_AUDIENCE_BITS.worker | AGENT_AUDIENCE_BITS.coordinator,
      }),
    );
    expect(fake.pollCached).toBeUndefined();
    expect(worker().checked).toBe(true);
    expect(coordinator().checked).toBe(false);
    expect(worker()["aria-invalid"]).toBe(true);
    expect(view.problem()).toContain("Select at least one audience");
  });

  it.each([false, true])(
    "rebases only the intended field on CONFLICT, at most once (second conflict=%s)",
    async (again) => {
      const baseline = must(fake.pollSettings, "poll baseline");
      const conflict = Object.assign(new TRPCClientError("Poll settings changed elsewhere"), {
        data: { code: "CONFLICT" },
      });
      const first = deferred<PollGuardrailSettings>();
      const retry = deferred<PollGuardrailSettings>();
      const refresh = deferred<undefined>();
      fake.updatePoll.mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
      fake.confirm.mockReturnValueOnce(refresh.promise);
      const view = pollView();
      const nudge = view.field("poll-nudge");
      const delay = view.field("poll-delay");
      nudge.fill("7");
      nudge.submit();
      expect(fake.updatePoll).toHaveBeenCalledExactlyOnceWith(
        pollPayload(baseline, { nudgeThreshold: 7 }),
      );
      first.reject(conflict);
      await tick();
      expect(fake.confirm).toHaveBeenCalledOnce();
      expect(fake.updatePoll).toHaveBeenCalledOnce();
      const fresh = { ...baseline, revision: 4, interruptDelayMs: 900 };
      fake.pollSettings = fresh;
      fake.pollCached = fresh;
      refresh.resolve(undefined);
      await tick();
      expect(fake.updatePoll).toHaveBeenCalledTimes(2);
      expect(fake.updatePoll).toHaveBeenLastCalledWith(pollPayload(fresh, { nudgeThreshold: 7 }));
      if (again) retry.reject(conflict);
      else retry.resolve({ ...fresh, revision: 5, nudgeThreshold: 7 });
      await tick();
      expect(fake.updatePoll).toHaveBeenCalledTimes(2);
      expect(delay.field().value).toBe("900");
      nudge.assertState("7", again ? "error" : "saved", again);
    },
  );

  it("rebases a dirty field over a newer source and preserves a revert entered during a held save", async () => {
    const view = pollView();
    const nudge = view.field("poll-nudge");
    const delay = view.field("poll-delay");
    const held = deferred<PollGuardrailSettings>();
    fake.updatePoll.mockReturnValueOnce(held.promise);
    nudge.fill("7");
    const fresh = { ...must(fake.pollSettings, "baseline"), revision: 4, interruptDelayMs: 900 };
    fake.pollSettings = fresh;
    expect(nudge.field().value).toBe("7");
    expect(delay.field().value).toBe("900");
    nudge.submit();
    expect(fake.updatePoll).toHaveBeenCalledExactlyOnceWith(
      pollPayload(fresh, { nudgeThreshold: 7 }),
    );
    nudge.fill("6");
    held.resolve({ ...fresh, revision: 5, nudgeThreshold: 7 });
    await tick();
    nudge.assertState("6", "saved", true);
    const newer = { ...fresh, revision: 6, nudgeThreshold: 7, interruptDelayMs: 1000 };
    fake.pollSettings = newer;
    nudge.submit();
    await tick();
    expect(fake.updatePoll).toHaveBeenLastCalledWith(pollPayload(newer, { nudgeThreshold: 6 }));
    expect(delay.field().value).toBe("1000");
    nudge.assertState("6", "saved", false);
  });

  it("retains stored subsecond and fractional-second siblings on mode and nudge changes", async () => {
    const baseline = {
      ...must(fake.pollSettings, "baseline"),
      windowMs: 15_500,
      interruptDelayMs: 150,
    };
    fake.pollSettings = baseline;
    const view = pollView();
    view.mode().onValueChange?.("nudge");
    await tick();
    expect(fake.updatePoll).toHaveBeenCalledExactlyOnceWith(
      pollPayload(baseline, { mode: "nudge" }),
    );
    const nudge = view.field("poll-nudge");
    nudge.fill("7");
    nudge.submit();
    await tick();
    expect(fake.updatePoll).toHaveBeenLastCalledWith(
      pollPayload({ ...baseline, revision: 4, mode: "nudge" }, { nudgeThreshold: 7 }),
    );
    expect(fake.pollCached).toMatchObject({ windowMs: 15_500, interruptDelayMs: 150 });
  });

  it("serializes rapid changes to separate audience bits without dropping either", async () => {
    const baseline = must(fake.pollSettings, "baseline");
    const first = deferred<PollGuardrailSettings>();
    fake.updatePoll.mockReturnValueOnce(first.promise);
    const view = pollView();
    const worker = view.audience("worker");
    const validator = view.audience("validator");
    worker().onCheckedChange?.(false);
    validator().onCheckedChange?.(false);
    expect(worker().checked).toBe(false);
    expect(validator().checked).toBe(false);
    const mask = baseline.audienceMask & ~AGENT_AUDIENCE_BITS.worker;
    expect(fake.updatePoll).toHaveBeenCalledExactlyOnceWith(
      pollPayload(baseline, { audienceMask: mask }),
    );
    const saved = { ...baseline, revision: baseline.revision + 1, audienceMask: mask };
    first.resolve(saved);
    await tick();
    expect(fake.updatePoll).toHaveBeenCalledTimes(2);
    expect(fake.updatePoll).toHaveBeenLastCalledWith(
      pollPayload(saved, { audienceMask: mask & ~AGENT_AUDIENCE_BITS.validator }),
    );
    expect(fake.pollCached?.audienceMask).toBe(mask & ~AGENT_AUDIENCE_BITS.validator);
  });
});

it("keeps the GitLab instance fields editable during creation and preserves a newer draft", async () => {
  const create = deferred<undefined>();
  fake.createGitlab.mockReturnValueOnce(create.promise);
  const onDone = vi.fn();
  const render = harness.mount();
  function view() {
    const tree = render(() => GitlabInstanceSubview({ accountId: "org", onDone }));
    const nodes = jsxNodes<
      Omit<Node, "onChange"> & {
        submitTestId?: string;
        onChange?: (value: string) => void;
      }
    >(tree);
    const field = (id: string) =>
      must(
        nodes.find(({ props }) => props.id === id),
        id,
      ).props;
    return {
      url: field("gitlab-instance-url"),
      appId: field("gitlab-instance-application-id"),
      secret: field("gitlab-instance-secret"),
      pending: nodes.find(({ props }) => props.submitTestId === "settings-gitlab-instance-submit")
        ?.props.pending,
      submit: () => {
        must(nodes[0]?.props.onSubmit, "GitLab instance submit")({ preventDefault: vi.fn() });
      },
    };
  }
  view().url.onChange?.("https://git.example.test");
  view().appId.onChange?.("application");
  view().secret.onChange?.("submitted-secret");
  view().submit();
  await tick();
  expect(view().pending).toBe(true);
  for (const field of [view().url, view().appId, view().secret]) {
    expect(field.disabled).toBeFalsy();
    expect(field["data-async"]).toBe("saving");
  }
  view().secret.onChange?.("newer-secret");
  view().submit();
  expect(fake.createGitlab).toHaveBeenCalledExactlyOnceWith({
    accountId: "org",
    id: "reserved",
    hostUrl: "https://git.example.test",
    applicationId: "application",
    clientSecret: "submitted-secret",
  });
  create.resolve(undefined);
  await tick();
  expect(view().secret).toMatchObject({ value: "newer-secret", "data-async": "saved" });
  expect(onDone).not.toHaveBeenCalled();
  expect(fake.reserveGitlab).toHaveBeenCalledTimes(2);
});

it.each([false, true])(
  "serializes a held harness toggle and an Advanced patch (reopen=%s)",
  async (reopen) => {
    const toggleWrite = deferred<undefined>();
    const advancedWrite = deferred<undefined>();
    fake.updateHarness
      .mockReturnValueOnce(toggleWrite.promise)
      .mockReturnValueOnce(advancedWrite.promise);
    fake.harnessSettings = {
      version: 1,
      claude: { args: ["--verbose"] },
      codex: { startupUpdateCheck: true },
    };
    queryClient.setQueryData(projectKey, serverProject());

    let root = harness.mount();
    const advanced = harness.mount();
    const settings = () => jsxNodes<Node>(root(() => ProjectSettingsHarnesses({ projectId })));
    function toggle() {
      return must(
        settings().find(({ props }) => props["aria-label"] === "claude workflows"),
        "workflows switch",
      ).props;
    }
    toggle().onCheckedChange?.(true);
    expect(toggle()).toMatchObject({ checked: true, "data-async": "saving" });
    expect(fake.updateHarness).toHaveBeenCalledExactlyOnceWith({
      id: projectId,
      harnessSettings: {
        ...fake.harnessSettings,
        claude: { args: ["--verbose"], workflows: true },
      },
    });
    if (reopen) root = harness.mount();

    const open = must(
      settings().find(({ props }) => props.children === "Edit configuration"),
      "Advanced button",
    );
    expect(open.props.disabled).not.toBe(true);
    open.props.onClick?.({ target: null });
    const child = must(fake.subview, "Advanced subview");
    const form = () => jsxNodes<Node>(advanced(() => callChild(child)));
    must(
      form().find(({ props }) => props.id === "harness-env"),
      "environment field",
    ).props.onChange?.({
      target: { value: '{"EXAMPLE":"one"}' },
    });
    must(
      form().find(({ type }) => type === "form"),
      "Advanced form",
    ).props.onSubmit?.({ preventDefault: vi.fn() });
    await tick();
    expect(fake.updateHarness).toHaveBeenCalledOnce();
    expect(form().find(({ props }) => props.submitLabel === "Save")?.props.pending).toBe(true);

    toggleWrite.resolve(undefined);
    await tick();
    expect(fake.updateHarness).toHaveBeenCalledTimes(2);
    expect(fake.updateHarness).toHaveBeenLastCalledWith({
      id: projectId,
      harnessSettings: {
        ...fake.harnessSettings,
        claude: { args: ["--verbose"], workflows: true, env: { EXAMPLE: "one" } },
      },
    });
    advancedWrite.resolve(undefined);
    await tick();
    expect(fake.close).toHaveBeenCalledOnce();
    expect(toggle().checked).toBe(true);
  },
);

it("writes the Claude output style and Codex verbosity through the harness queue", async () => {
  fake.updateHarness.mockResolvedValue(undefined);
  fake.harnessSettings = { version: 1, claude: { workflows: true } };
  queryClient.setQueryData(projectKey, serverProject());
  const root = harness.mount();
  const settings = () => jsxNodes<Node>(root(() => ProjectSettingsHarnesses({ projectId })));
  const choice = (label: string) =>
    must(
      settings().find(({ props }) => props.onValueChange && props.value !== undefined),
      label,
    ).props;

  expect(choice("claude output style").value).toBe("default");
  choice("claude output style").onValueChange?.("concise");
  expect(fake.updateHarness).toHaveBeenCalledExactlyOnceWith({
    id: projectId,
    harnessSettings: { version: 1, claude: { workflows: true, outputStyle: "concise" } },
  });
  await tick();
  expect(choice("claude output style").value).toBe("concise");

  const adapters = must(
    settings()
      .flatMap(({ props }) => jsxNodes<Node>(props.action))
      .find(({ props }) => props["data-testid"] === "settings-harnesses-adapter"),
    "adapter switcher",
  ).props as { onValueChange?: (value: string[]) => void };
  adapters.onValueChange?.(["claude", "codex"]);
  expect(choice("codex verbosity").value).toBe("default");
  choice("codex verbosity").onValueChange?.("high");
  await tick();
  expect(fake.updateHarness).toHaveBeenLastCalledWith({
    id: projectId,
    harnessSettings: {
      version: 1,
      claude: { workflows: true, outputStyle: "concise" },
      codex: { verbosity: "high" },
    },
  });

  adapters.onValueChange?.(["codex", "opencode"]);
  expect(choice("opencode output style").value).toBe("default");
  choice("opencode output style").onValueChange?.("explanatory");
  await tick();
  expect(fake.updateHarness).toHaveBeenLastCalledWith({
    id: projectId,
    harnessSettings: {
      version: 1,
      claude: { workflows: true, outputStyle: "concise" },
      codex: { verbosity: "high" },
      opencode: { outputStyle: "explanatory" },
    },
  });
});

it("shows the built-in surface toggles off and writes each one through the harness queue", async () => {
  fake.updateHarness.mockResolvedValue(undefined);
  fake.harnessSettings = { version: 1 };
  queryClient.setQueryData(projectKey, serverProject());
  const root = harness.mount();
  const settings = () => jsxNodes<Node>(root(() => ProjectSettingsHarnesses({ projectId })));
  const adapters = () =>
    must(
      settings()
        .flatMap(({ props }) => jsxNodes<Node>(props.action))
        .find(({ props }) => props["data-testid"] === "settings-harnesses-adapter"),
      "adapter switcher",
    ).props as { onValueChange?: (value: string[]) => void };
  const expected: Record<string, Record<string, true>> = {};
  let current = "claude";
  for (const [adapter, keys] of [
    ["claude", ["bundledSkills", "claudeAiSync", "sessionTools"]],
    ["codex", ["multiAgent", "apps", "bundledSkills"]],
    ["opencode", ["externalSkills"]],
  ] as const) {
    if (adapter !== current) {
      adapters().onValueChange?.([current, adapter]);
      current = adapter;
    }
    for (const key of keys) {
      const label = `${adapter} ${key}`;
      const control = () =>
        must(
          settings().find(({ props }) => props["aria-label"] === label),
          label,
        ).props;
      expect(control().checked).toBe(false);
      control().onCheckedChange?.(true);
      await tick();
      expected[adapter] = { ...expected[adapter], [key]: true };
      expect(fake.updateHarness).toHaveBeenLastCalledWith({
        id: projectId,
        harnessSettings: { version: 1, ...expected },
      });
    }
  }
});

function openEditor(pane: (input: { projectId: string }) => ReactNode, add: string) {
  const root = harness.mount();
  const editor = harness.mount();
  const actions = jsxNodes<Node>(root(() => pane({ projectId }))).flatMap(({ props }) =>
    jsxNodes<Node>(props.action),
  );
  must(
    actions.find(({ props }) => props["data-testid"] === add),
    add,
  ).props.onClick?.({ target: null });
  const child = must(fake.subview, "create subview");
  const view = () => jsxNodes<Node>(editor(() => callChild(child)));
  const form = () =>
    must(
      view().find(({ type }) => type === "form"),
      "create/edit form",
    ).props;
  const field = (id: string) =>
    must(
      view().find(({ props }) => props.id === id),
      id,
    ).props;
  return {
    view,
    field,
    actions: () =>
      must(
        view().find(({ props }) => props.submitLabel),
        "form actions",
      ).props,
    submit: () => {
      form().onSubmit?.({ preventDefault: vi.fn() });
    },
    edit(id: string, value: string, inline = false) {
      const input = field(id);
      form().onChangeCapture?.();
      if (inline) (input.onChange as ((value: string) => void) | undefined)?.(value);
      else input.onChange?.({ target: { value } });
    },
  };
}

it.each([
  {
    pane: ProjectSettingsTaskLabels,
    add: "settings-add-task-label",
    name: "task-label-name",
    draft: "task-label-description",
    field: "description",
    create: fake.createLabel,
    update: fake.updateLabel,
  },
  {
    pane: ProjectSettingsDocumentKinds,
    add: "settings-add-document-kind",
    name: "document-kind-name",
    draft: "document-kind-description",
    field: "description",
    create: fake.createKind,
    update: fake.updateKind,
  },
  {
    pane: ProjectSettingsMemoryKinds,
    add: "settings-add-kind",
    name: "kind-name",
    draft: "kind-description",
    field: "description",
    create: fake.createMemoryKind,
    update: fake.updateMemoryKind,
  },
  {
    pane: ProjectSettingsWorkflows,
    add: "settings-add-workflow",
    name: "wf-name",
    draft: "wf-name",
    field: "name",
    create: fake.createWorkflow,
    update: fake.updateWorkflowForm,
  },
  {
    pane: ProjectSettingsModels,
    add: "settings-add-project-model",
    name: "project-model-match",
    draft: "project-model-match",
    field: "modelMatch",
    create: fake.createModel,
    update: fake.updateModel,
  },
])(
  "updates the newly created record from a retained draft ($add)",
  async ({ pane, add, name, draft, field, create, update }) => {
    const held = deferred<Created>();
    const created = {
      id: "new-record",
      name: "example",
      description: "Submitted draft",
      coordinatorRoleId: coordinator.id,
      defaultValidatorRoleId: null,
      isGoalWorkflow: false,
      isCollabWorkflow: false,
    };
    create.mockReturnValueOnce(held.promise);
    update.mockResolvedValueOnce(created);
    const editor = openEditor(pane, add);
    editor.edit(name, "example", true);
    if (draft !== name) editor.edit(draft, "Submitted draft");
    editor.submit();
    await tick();
    expect(create).toHaveBeenCalledOnce();
    expect(editor.actions()).toMatchObject({ submitLabel: "Create", pending: true });

    editor.edit(draft, "Retained draft", draft === name);
    held.resolve(created);
    await tick();
    expect(fake.close).not.toHaveBeenCalled();
    expect(editor.field(draft).value).toBe("Retained draft");
    expect(editor.actions()).toMatchObject({ submitLabel: "Save", pending: false });

    editor.submit();
    await tick();
    expect(create).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ projectId, id: "new-record", [field]: "Retained draft" }),
    );
    expect(fake.close).toHaveBeenCalledOnce();
  },
);

it("updates a created memory when the live Markdown changes during Create", async () => {
  const created = { id: "new-memory", name: "example", kindId: "kind-1" };
  const held = deferred<typeof created>();
  fake.createMemory.mockReturnValueOnce(held.promise);
  fake.updateMemory.mockResolvedValueOnce(created);
  const editor = openEditor(ProjectSettingsMemories, "settings-add-memory");
  editor.edit("mem-create-description", "Example", true);
  editor.edit("mem-create-kind", "kind-1");
  const composer = must(
    editor.view().find(({ props }) => props.composerRef)?.props.composerRef,
    "live memory editor",
  );
  let markdown = "Submitted content";
  composer.current = { getMarkdown: () => markdown };

  editor.submit();
  await tick();
  expect(fake.createMemory).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      projectId,
      kindId: "kind-1",
      content: "Submitted content",
    }),
  );
  expect(editor.actions()).toMatchObject({ submitLabel: "Create", pending: true });

  markdown = "Newer unflushed content";
  held.resolve(created);
  await tick();
  expect(fake.close).not.toHaveBeenCalled();
  expect(editor.field("mem-create-kind")).toMatchObject({ value: "kind-1", disabled: true });
  expect(editor.actions()).toMatchObject({ submitLabel: "Save", pending: false });

  editor.submit();
  await tick();
  expect(fake.createMemory).toHaveBeenCalledOnce();
  expect(fake.updateMemory).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      projectId,
      id: "new-memory",
      content: "Newer unflushed content",
    }),
  );
  expect(fake.close).toHaveBeenCalledOnce();
});

it("shares the guarded Links Remove state across layouts without blocking other links", async () => {
  const held = deferred<undefined>();
  fake.remove.mockReturnValueOnce(held.promise);
  const root = harness.mount();
  function button(targetProjectId: string, layout: "table" | "mobile") {
    const tree = root(() => ProjectSettingsLinks({ projectId }));
    const container = must(
      jsxNodes<Node>(tree).find(
        ({ props }) => props["data-testid"] === `settings-project-links-${layout}`,
      ),
      layout,
    );
    const child = must(
      jsxNodes<Node>(container).find(({ props }) => props.targetProjectId === targetProjectId),
      targetProjectId,
    );
    const remove = must(
      jsxNodes<Node>(callChild(child)).find(
        ({ props }) => props["data-testid"] === "settings-project-link-remove",
      ),
      "remove button",
    );
    return {
      ...remove.props,
      spinning: renderToStaticMarkup(remove.props.children).includes('aria-label="Loading"'),
    };
  }
  const desktopBeforeClick = button("target-a", "table");
  expect(desktopBeforeClick).toMatchObject({ disabled: false, spinning: false });
  button("target-a", "mobile").onClick?.({ target: null });
  desktopBeforeClick.onClick?.({ target: null });
  expect(fake.remove).toHaveBeenCalledExactlyOnceWith({ projectId, targetProjectId: "target-a" });
  for (const layout of ["mobile", "table"] as const) {
    expect(button("target-a", layout)).toMatchObject({ disabled: true, spinning: true });
    expect(button("target-b", layout)).toMatchObject({ disabled: false, spinning: false });
  }
  held.resolve(undefined);
  await tick();
  expect(button("target-a", "mobile")).toMatchObject({ disabled: false, spinning: false });
  expect(button("target-a", "table")).toMatchObject({ disabled: false, spinning: false });
});

const bindingOptions = {
  runtimes: [
    { id: "runtime-1", name: "Build", kind: "shared", assignee: null },
    { id: "runtime-2", name: "Alternate", kind: "shared", assignee: null },
  ],
  workflows: [
    { id: "workflow-1", name: "First workflow" },
    { id: "workflow-2", name: "Second workflow" },
  ],
} satisfies Awaited<ReturnType<SlackDetailActions["loadProjectOptions"]>>;

/** The same options after the alternative runtime was renamed. */
const renamedAlternate = {
  ...bindingOptions,
  runtimes: bindingOptions.runtimes.map((row) =>
    row.id === "runtime-2" ? { ...row, name: "Spare" } : row,
  ),
};

function slackBinding(projectId: string): SlackProjectBindingView {
  return {
    projectId,
    projectSlug: projectId,
    runtimeId: "runtime-1",
    runtimeName: "Build",
    workflowId: "workflow-1",
    workflowName: "First workflow",
    taskNotificationsEnabled: true,
    bindingRevision: 3,
    disabled: false,
    rosterScanState: "pending",
    rosterScanCompletedAt: null,
    rosterScanError: null,
    rosterScanTruncated: false,
    rosterWarnings: [],
    rosterWarningsOverflow: 0,
  };
}

function control(tree: ReactNode, label: string) {
  return must(
    jsxNodes<Node>(tree).find(
      ({ type, props }) => type === "button" && [props.children].flat().includes(label),
    ),
    label,
  ).props;
}

function slackDetailFixture(bindings: SlackProjectBindingView[] = []) {
  const integration: SlackAccountIntegrationView = {
    id: "slack-1",
    provider: "slack",
    status: "connected",
    selectedProjectCount: bindings.length,
    totalProjectCount: 2,
    accessRevision: 1,
    workspaceId: "T123",
    workspaceName: "Acme",
    externalPublicOrigin: null,
    events: { status: "never_received" },
    resultCards: null,
    healthCheckedAt: null,
    healthError: null,
    rateLimit: { label: "", description: "" },
    selfServeClaimEnabled: false,
    defaultProjectId: null,
    defaultProjectSlug: null,
    bindings,
  };
  const projects = [
    { id: "project-a", slug: "alpha" },
    { id: "project-b", slug: "beta" },
  ];
  const acknowledge = (
    projectId: string,
    _revision: number,
    patch: Parameters<SlackDetailActions["updateBinding"]>[2],
    reenable: Parameters<SlackDetailActions["updateBinding"]>[3],
  ) => {
    integration.bindings = integration.bindings.map((row) => {
      if (row.projectId !== projectId) return row;
      return {
        ...row,
        ...patch,
        runtimeName:
          patch.runtimeId === undefined
            ? row.runtimeName
            : (bindingOptions.runtimes.find(({ id }) => id === patch.runtimeId)?.name ??
              patch.runtimeId),
        workflowName:
          patch.workflowId === undefined
            ? row.workflowName
            : (bindingOptions.workflows.find(({ id }) => id === patch.workflowId)?.name ??
              patch.workflowId),
        ...(reenable
          ? { disabled: false, bindingRevision: row.bindingRevision + Number(row.disabled) }
          : {}),
      };
    });
  };
  const confirm = vi.fn(() => Promise.resolve());
  const actions = {
    checkHealth: vi.fn(() => Promise.resolve()),
    updateBinding: vi.fn<SlackDetailActions["updateBinding"]>((...args) => {
      acknowledge(...args);
      return Promise.resolve();
    }),
    checkPair: vi.fn<SlackDetailActions["checkPair"]>(() => Promise.resolve({ ok: true })),
    bindingSource: (projectId: string) => ({
      source: {
        queryClient,
        queryKey: ["slack-binding", projectId],
        read: () => integration.bindings.find((binding) => binding.projectId === projectId),
      },
      confirm,
    }),
    rotateCredentials: vi.fn(() => Promise.resolve()),
    disconnect: vi.fn(() => Promise.resolve()),
    loadProjectOptions: vi.fn(() => Promise.resolve(bindingOptions)),
    addProject: vi.fn<SlackDetailActions["addProject"]>(() => Promise.resolve()),
    previewRemoval: vi.fn<SlackDetailActions["previewRemoval"]>(),
    confirmRemoval: vi.fn<SlackDetailActions["confirmRemoval"]>(),
  } satisfies SlackDetailActions;
  const root = harness.mount();
  const render = () =>
    root(() =>
      SlackConnectionDetailView({
        integration,
        projects,
        actions,
        selfServeClaim: {
          value: false,
          asyncProps: { "data-async": "idle" },
          set: vi.fn(() => Promise.resolve({ ok: true as const })),
        },
        defaultProject: {
          value: "none",
          asyncProps: { "data-async": "idle" },
          set: vi.fn(() => Promise.resolve({ ok: true as const })),
        },
      }),
    );
  const row = (id: string) => {
    const frame = harness.mount();
    return () => {
      const child = must(
        jsxNodes<Node>(render()).find(({ props }) => props.binding?.projectId === id),
        id,
      );
      return frame(() => callChild(child));
    };
  };
  return { integration, projects, actions, render, row, acknowledge, confirm };
}

function slackAddFields(form: ReactNode) {
  const fields = jsxNodes<Node>(form)
    .filter(({ props }) => props.onValueChange)
    .map(({ props }) => props);
  const [project, runtime, workflow] = fields;
  return {
    project: must(project, "project picker"),
    runtime: must(runtime, "runtime picker"),
    workflow: must(workflow, "workflow picker"),
  };
}

function slackRowControls(view: () => ReactNode) {
  const pickers = () => jsxNodes<Node>(view()).filter(({ props }) => props.onValueChange);
  return {
    view,
    runtime: () => must(pickers()[0], "runtime picker").props,
    workflow: () => must(pickers()[1], "workflow picker").props,
    notifications: () =>
      must(
        jsxNodes<Node>(view()).find(({ props }) => props.onCheckedChange),
        "notification switch",
      ).props,
    trigger: (field: "runtime" | "workflow") =>
      must(
        jsxNodes<Node>(view()).find(
          ({ props }) => props["data-testid"] === `settings-slack-binding-${field}`,
        ),
        field,
      ).props,
    /** Why a routing choice was refused, on its picker. */
    alert: () =>
      jsxNodes<Node & { hint?: string | null }>(view()).find(({ props }) => props.hint)?.props.hint,
    reenable: () =>
      jsxNodes<Node>(view()).find(
        ({ props }) => props["data-testid"] === "settings-slack-binding-reenable",
      )?.props,
    remove: () => control(view(), "Remove"),
  };
}

const incompatiblePair = {
  ok: false,
  field: "pair",
  reason: "models_unavailable",
  message: "This runtime lacks models the workflow's roles need.",
} as const satisfies SlackBindingPairCheck;
const bindingConflict = () =>
  Object.assign(new TRPCClientError("The displayed binding changed"), {
    data: { code: "CONFLICT" },
  });

it.each(["routing", "notifications"] as const)(
  "carries only newer Slack Add %s edits into the row, once",
  async (kind) => {
    const held = deferred<undefined>();
    const f = slackDetailFixture();
    f.actions.addProject.mockReturnValueOnce(held.promise);
    const projects = jsxNodes<Node>(f.render()).find(({ props }) =>
      jsxNodes<Node>(props.action).some(({ props }) => props.children === "Add project"),
    );
    control(must(projects, "Projects section").props.action, "Add project").onClick?.({
      target: null,
    });

    const frame = harness.mount();
    const form = () => {
      const node = f.render();
      if (node.type !== SlackAddProjectForm) throw new Error("Expected Add project form");
      return frame(() => callChild(node));
    };
    slackAddFields(form()).project.onValueChange?.("project-a");
    await tick();
    slackAddFields(form()).runtime.onValueChange?.("runtime-1");
    slackAddFields(form()).workflow.onValueChange?.("workflow-1");
    jsxNodes<Node>(form())[0]?.props.onSubmit?.({ preventDefault: vi.fn() });
    await tick();
    expect(f.actions.addProject).toHaveBeenCalledExactlyOnceWith({
      projectId: "project-a",
      runtimeId: "runtime-1",
      workflowId: "workflow-1",
      taskNotificationsEnabled: true,
    });

    if (kind === "routing") {
      slackAddFields(form()).workflow.onValueChange?.("workflow-2");
      slackAddFields(form()).runtime.onValueChange?.("runtime-2");
    } else {
      must(
        jsxNodes<Node>(form()).find(({ props }) => props.onCheckedChange),
        "notification switch",
      ).props.onCheckedChange?.(false);
    }
    // A source update to a field the user did not edit must not be undone.
    f.integration.bindings = [
      kind === "notifications"
        ? { ...slackBinding("project-a"), runtimeId: "runtime-2", runtimeName: "Alternate" }
        : slackBinding("project-a"),
    ];
    expect(slackAddFields(form()).project.value).toBeNull();
    held.resolve(undefined);
    await tick();

    const row = slackRowControls(f.row("project-a"));
    void row.view(); // Consume the carryover in the mounted row's effect.
    await tick();
    expect(row.runtime().value).toBe("runtime-2");
    expect(row.workflow().value).toBe(kind === "routing" ? "workflow-2" : "workflow-1");
    expect(row.notifications().checked).toBe(kind === "routing");
    expect(f.actions.updateBinding).toHaveBeenCalledExactlyOnceWith(
      "project-a",
      3,
      kind === "routing"
        ? { runtimeId: "runtime-2", workflowId: "workflow-2" }
        : { taskNotificationsEnabled: false },
      false,
    );
    expect(f.actions.addProject).toHaveBeenCalledOnce();
    const remounted = slackRowControls(f.row("project-a"));
    expect(remounted.runtime().value).toBe("runtime-2");
    await tick();
    expect(f.actions.updateBinding).toHaveBeenCalledOnce();
    expect(f.actions.addProject).toHaveBeenCalledOnce();
  },
);

it("labels the bound Slack runtime from the live binding after a rename", async () => {
  const f = slackDetailFixture([slackBinding("project-a")]);
  const row = f.row("project-a");
  const runtimePicker = () =>
    must(
      jsxNodes<Node>(row()).find(({ props }) => props.onOpenChange && props.value === "runtime-1"),
      "runtime picker",
    );
  runtimePicker().props.onOpenChange?.(true);
  await tick();
  expect(f.actions.loadProjectOptions).toHaveBeenCalledOnce();
  const labels = () => {
    const nodes = jsxNodes<Node>(runtimePicker());
    const label: ReactNode = nodes.find(({ type }) => type === SelectValue);
    if (!isValidElement<{ children: (id: string) => string }>(label))
      throw new Error("Expected a runtime label renderer");
    return {
      selected: label.props.children("runtime-1"),
      options: nodes.filter(({ type }) => type === SelectItem).map(({ props }) => props.children),
    };
  };
  expect(labels()).toEqual({
    selected: "Build (Shared)",
    options: ["Build (Shared)", "Alternate (Shared)"],
  });

  f.integration.bindings = [{ ...slackBinding("project-a"), runtimeName: "Renamed" }];
  expect(labels()).toEqual({
    selected: "Renamed (Shared)",
    options: ["Renamed (Shared)", "Alternate (Shared)"],
  });
  expect(f.actions.loadProjectOptions).toHaveBeenCalledOnce();

  // Reopening refreshes the alternatives in the background without disabling the picker.
  const refreshed = deferred<typeof bindingOptions>();
  f.actions.loadProjectOptions.mockReturnValueOnce(refreshed.promise);
  runtimePicker().props.onOpenChange?.(true);
  expect(runtimePicker().props.disabled).toBe(false);
  refreshed.resolve(renamedAlternate);
  await tick();
  expect(f.actions.loadProjectOptions).toHaveBeenCalledTimes(2);
  expect(labels()).toEqual({
    selected: "Renamed (Shared)",
    options: ["Renamed (Shared)", "Spare (Shared)"],
  });
});

it("refreshes Slack Add runtime and workflow options when a picker reopens", async () => {
  const f = slackDetailFixture();
  const frame = harness.mount();
  const form = () =>
    frame(() =>
      SlackAddProjectForm({
        projects: f.projects,
        loadProjectOptions: f.actions.loadProjectOptions,
        onCancel: vi.fn(),
        onSubmit: f.actions.addProject,
      }),
    );
  const runtimeNames = () =>
    jsxNodes<Node>(form())
      .filter(({ type, props }) => type === SelectItem && props.value?.startsWith("runtime-"))
      .map(({ props }) => props.children);
  slackAddFields(form()).project.onValueChange?.("project-a");
  await tick();
  slackAddFields(form()).runtime.onValueChange?.("runtime-2");
  expect(runtimeNames()).toEqual(["Build (Shared)", "Alternate (Shared)"]);

  f.actions.loadProjectOptions.mockResolvedValueOnce(renamedAlternate);
  slackAddFields(form()).runtime.onOpenChange?.(true);
  expect(slackAddFields(form()).runtime.disabled).toBe(false);
  await tick();
  expect(f.actions.loadProjectOptions).toHaveBeenLastCalledWith("project-a");
  expect(runtimeNames()).toEqual(["Build (Shared)", "Spare (Shared)"]);
  expect(slackAddFields(form()).runtime.value).toBe("runtime-2");

  slackAddFields(form()).workflow.onOpenChange?.(true);
  await tick();
  expect(f.actions.loadProjectOptions).toHaveBeenCalledTimes(3);
});

it("refuses to submit a Slack project that no longer appears in the picker", async () => {
  const f = slackDetailFixture();
  let projects = f.projects;
  const frame = harness.mount();
  const form = () =>
    frame(() =>
      SlackAddProjectForm({
        projects,
        loadProjectOptions: f.actions.loadProjectOptions,
        onCancel: vi.fn(),
        onSubmit: f.actions.addProject,
      }),
    );
  slackAddFields(form()).project.onValueChange?.("project-a");
  await tick();
  slackAddFields(form()).runtime.onValueChange?.("runtime-1");
  slackAddFields(form()).workflow.onValueChange?.("workflow-1");
  projects = projects.filter(({ id }) => id !== "project-a");
  expect(slackAddFields(form()).project.value).toBeNull();
  expect(
    jsxNodes<Node>(form()).find(({ props }) => props.submitLabel === "Add project")?.props,
  ).toMatchObject({ disabled: true, pending: false });
  jsxNodes<Node>(form())[0]?.props.onSubmit?.({ preventDefault: vi.fn() });
  await tick();
  expect(f.actions.addProject).not.toHaveBeenCalled();
});

describe("inline Slack binding rows", () => {
  it.each([false, true])(
    "saves each field sparsely without activating a disabled row (disabled=%s)",
    async (disabled) => {
      const f = slackDetailFixture([{ ...slackBinding("project-a"), disabled }]);
      const row = slackRowControls(f.row("project-a"));
      expect(!!row.reenable()).toBe(disabled);
      expect(
        jsxNodes<Node>(row.view()).some(
          ({ type, props }) => type === "button" && [props.children].flat().includes("Save"),
        ),
      ).toBe(false);
      row.runtime().onValueChange?.("runtime-2");
      await tick();
      expect(f.actions.updateBinding).toHaveBeenCalledExactlyOnceWith(
        "project-a",
        3,
        { runtimeId: "runtime-2" },
        false,
      );
      row.workflow().onValueChange?.("workflow-2");
      await tick();
      row.notifications().onCheckedChange?.(false);
      await tick();
      expect(f.actions.updateBinding.mock.calls).toEqual([
        ["project-a", 3, { runtimeId: "runtime-2" }, false],
        ["project-a", 3, { workflowId: "workflow-2" }, false],
        ["project-a", 3, { taskNotificationsEnabled: false }, false],
      ]);
      expect(f.integration.bindings[0]).toMatchObject({
        disabled,
        runtimeId: "runtime-2",
        workflowId: "workflow-2",
        taskNotificationsEnabled: false,
      });
      if (disabled) {
        expect(row.reenable()?.disabled).toBe(false);
        row.reenable()?.onClick?.({ target: null });
        await tick();
        expect(f.actions.updateBinding).toHaveBeenLastCalledWith(
          "project-a",
          3,
          {},
          { expectedRuntimeId: "runtime-2", expectedWorkflowId: "workflow-2" },
        );
        expect(row.reenable()).toBeUndefined();
        expect(f.integration.bindings[0]).toMatchObject({ disabled: false, bindingRevision: 4 });
      }
    },
  );

  it("saves notifications and workflow on a row that has no runtime", async () => {
    const f = slackDetailFixture([
      { ...slackBinding("project-a"), runtimeId: null, runtimeName: null },
    ]);
    const row = slackRowControls(f.row("project-a"));
    expect(row.runtime().value).toBe("");
    row.notifications().onCheckedChange?.(false);
    await tick();
    row.workflow().onValueChange?.("workflow-2");
    await tick();
    expect(f.actions.updateBinding.mock.calls).toEqual([
      ["project-a", 3, { taskNotificationsEnabled: false }, false],
      ["project-a", 3, { workflowId: "workflow-2" }, false],
    ]);
    expect(f.actions.checkPair).not.toHaveBeenCalled();
    expect(f.integration.bindings[0]).toMatchObject({
      runtimeId: null,
      workflowId: "workflow-2",
      taskNotificationsEnabled: false,
    });
  });

  it.each(["runtime", "workflow"] as const)(
    "holds the incompatible %s then commits the compatible pair together",
    async (first) => {
      const f = slackDetailFixture([slackBinding("project-a")]);
      f.actions.checkPair.mockImplementation((_project, runtime, workflow) =>
        Promise.resolve(runtime.at(-1) === workflow.at(-1) ? { ok: true } : incompatiblePair),
      );
      const row = slackRowControls(f.row("project-a"));
      const second = first === "runtime" ? "workflow" : "runtime";
      row[first]().onValueChange?.(`${first}-2`);
      await tick();
      expect(row[first]().value).toBe(`${first}-2`);
      expect(row[second]().value).toBe(`${second}-1`);
      expect(row.alert()).toBe(incompatiblePair.message);
      expect(row.trigger(first)["aria-invalid"]).toBe(true);
      expect(f.actions.updateBinding).not.toHaveBeenCalled();

      row[second]().onValueChange?.(`${second}-2`);
      await tick();
      expect(f.actions.updateBinding).toHaveBeenCalledExactlyOnceWith(
        "project-a",
        3,
        { runtimeId: "runtime-2", workflowId: "workflow-2" },
        false,
      );
      expect(row.runtime().value).toBe("runtime-2");
      expect(row.workflow().value).toBe("workflow-2");
      expect(row.alert()).toBeUndefined();
      expect(row.trigger(first)["aria-invalid"]).toBeUndefined();
    },
  );

  it("clears a reverted held routing choice without writing", async () => {
    const f = slackDetailFixture([slackBinding("project-a")]);
    f.actions.checkPair.mockResolvedValueOnce(incompatiblePair);
    const row = slackRowControls(f.row("project-a"));
    row.runtime().onValueChange?.("runtime-2");
    await tick();
    expect(row.alert()).toBe(incompatiblePair.message);
    row.runtime().onValueChange?.("runtime-1");
    await tick();
    expect(row.runtime().value).toBe("runtime-1");
    expect(row.alert()).toBeUndefined();
    expect(f.actions.checkPair).toHaveBeenCalledOnce();
    expect(f.actions.updateBinding).not.toHaveBeenCalled();
  });

  it.each([{ ok: true } as const, incompatiblePair])(
    "ignores stale advisory reply %# for an older routing choice",
    async (stale) => {
      const f = slackDetailFixture([slackBinding("project-a")]);
      const old = deferred<SlackBindingPairCheck>();
      f.actions.checkPair.mockReturnValueOnce(old.promise);
      const row = slackRowControls(f.row("project-a"));
      row.runtime().onValueChange?.("runtime-2");
      row.runtime().onValueChange?.("runtime-3");
      expect(row.runtime().value).toBe("runtime-3");
      expect(f.actions.checkPair).toHaveBeenCalledExactlyOnceWith(
        "project-a",
        "runtime-2",
        "workflow-1",
      );
      old.resolve(stale);
      await tick();
      expect(f.actions.checkPair.mock.calls).toEqual([
        ["project-a", "runtime-2", "workflow-1"],
        ["project-a", "runtime-3", "workflow-1"],
      ]);
      expect(f.actions.updateBinding).toHaveBeenCalledExactlyOnceWith(
        "project-a",
        3,
        { runtimeId: "runtime-3" },
        false,
      );
      expect(row.runtime().value).toBe("runtime-3");
      expect(row.alert()).toBeUndefined();
    },
  );

  it("retains a rejected runtime choice with an inline error after a successful advisory check", async () => {
    const f = slackDetailFixture([slackBinding("project-a")]);
    f.actions.updateBinding.mockRejectedValueOnce(new Error("models_unavailable"));
    const row = slackRowControls(f.row("project-a"));
    row.runtime().onValueChange?.("runtime-2");
    await tick();
    expect(f.actions.checkPair).toHaveBeenCalledExactlyOnceWith(
      "project-a",
      "runtime-2",
      "workflow-1",
    );
    expect(f.actions.updateBinding).toHaveBeenCalledExactlyOnceWith(
      "project-a",
      3,
      { runtimeId: "runtime-2" },
      false,
    );
    expect(row.runtime().value).toBe("runtime-2");
    expect(row.alert()).toContain("This runtime lacks models");
    expect(row.trigger("runtime")["aria-invalid"]).toBe(true);
    expect(f.integration.bindings[0]?.runtimeId).toBe("runtime-1");
    expect(fake.toast.error).not.toHaveBeenCalled();
  });

  it.each(["runtime-1", "runtime-3"])(
    "preserves newer choice %s while a compatible runtime write settles",
    async (next) => {
      const f = slackDetailFixture([slackBinding("project-a")]);
      const held = deferred<undefined>();
      f.actions.updateBinding.mockImplementationOnce(async (...args) => {
        await held.promise;
        f.acknowledge(...args);
      });
      f.actions.checkPair.mockImplementation((_project, runtime) =>
        Promise.resolve(runtime === "runtime-3" ? incompatiblePair : { ok: true }),
      );
      const row = slackRowControls(f.row("project-a"));
      row.runtime().onValueChange?.("runtime-2");
      await tick();
      expect(f.actions.updateBinding).toHaveBeenCalledExactlyOnceWith(
        "project-a",
        3,
        { runtimeId: "runtime-2" },
        false,
      );
      row.runtime().onValueChange?.(next);
      expect(row.runtime().value).toBe(next);
      expect(f.actions.updateBinding).toHaveBeenCalledOnce();
      held.resolve(undefined);
      await tick();
      expect(row.runtime().value).toBe(next);
      if (next === "runtime-1") {
        expect(f.actions.updateBinding.mock.calls).toEqual([
          ["project-a", 3, { runtimeId: "runtime-2" }, false],
          ["project-a", 3, { runtimeId: "runtime-1" }, false],
        ]);
        expect(row.alert()).toBeUndefined();
        expect(f.integration.bindings[0]?.runtimeId).toBe("runtime-1");
      } else {
        expect(f.actions.updateBinding).toHaveBeenCalledOnce();
        expect(row.alert()).toBe(incompatiblePair.message);
        expect(f.integration.bindings[0]?.runtimeId).toBe("runtime-2");
      }
    },
  );

  it.each(["revert", "compatible"] as const)(
    "guards Re-enable against a held incompatible choice until %s",
    async (fix) => {
      const f = slackDetailFixture([{ ...slackBinding("project-a"), disabled: true }]);
      f.actions.checkPair.mockImplementation((_project, runtime, workflow) =>
        Promise.resolve(runtime.at(-1) === workflow.at(-1) ? { ok: true } : incompatiblePair),
      );
      const row = slackRowControls(f.row("project-a"));
      row.runtime().onValueChange?.("runtime-2");
      await tick();
      expect(row.alert()).toBe(incompatiblePair.message);
      expect(row.reenable()?.disabled).toBe(true);
      row.reenable()?.onClick?.({ target: null });
      expect(f.actions.updateBinding).not.toHaveBeenCalled();
      if (fix === "revert") row.runtime().onValueChange?.("runtime-1");
      else row.workflow().onValueChange?.("workflow-2");
      await tick();
      expect(row.alert()).toBeUndefined();
      expect(row.reenable()?.disabled).toBe(false);
      expect(f.integration.bindings[0]?.disabled).toBe(true);
      const pair =
        fix === "revert"
          ? { expectedRuntimeId: "runtime-1", expectedWorkflowId: "workflow-1" }
          : { expectedRuntimeId: "runtime-2", expectedWorkflowId: "workflow-2" };
      row.reenable()?.onClick?.({ target: null });
      await tick();
      expect(f.actions.updateBinding).toHaveBeenLastCalledWith("project-a", 3, {}, pair);
      expect(row.reenable()).toBeUndefined();
    },
  );

  it("refreshes but does not automatically retry a refused Re-enable approval", async () => {
    const f = slackDetailFixture([{ ...slackBinding("project-a"), disabled: true }]);
    f.actions.updateBinding.mockRejectedValueOnce(bindingConflict());
    f.confirm.mockImplementationOnce(() => {
      f.integration.bindings = [
        { ...slackBinding("project-a"), disabled: true, runtimeId: "runtime-2" },
      ];
      return Promise.resolve();
    });
    const row = slackRowControls(f.row("project-a"));
    row.reenable()?.onClick?.({ target: null });
    await tick();
    expect(f.actions.updateBinding).toHaveBeenCalledExactlyOnceWith(
      "project-a",
      3,
      {},
      { expectedRuntimeId: "runtime-1", expectedWorkflowId: "workflow-1" },
    );
    expect(f.confirm).toHaveBeenCalledOnce();
    expect(fake.toast.error).toHaveBeenCalledExactlyOnceWith("The displayed binding changed");
    expect(row.runtime().value).toBe("runtime-2");
    expect(row.reenable()?.disabled).toBe(false);
    expect(f.integration.bindings[0]?.disabled).toBe(true);
  });

  it("guards removal while row writes are in flight or queued without blocking another project", async () => {
    const heldSave = deferred<undefined>();
    const heldQueued = deferred<undefined>();
    const heldRemoval = deferred<undefined>();
    const preview: AccessRemovalPreview = {
      accountIntegrationId: "slack-1",
      projectId: "project-b",
      projectSlug: "beta",
      provider: "slack",
      accessRevision: 1,
      openSlackConversationCount: 0,
      willDisableBinding: true,
      losesSlackTools: true,
      losesMcpTools: false,
      losesGithubAppTokens: false,
      stopsNewSlackConversations: false,
    };
    const f = slackDetailFixture([slackBinding("project-a"), slackBinding("project-b")]);
    f.actions.updateBinding.mockImplementationOnce(async (...args) => {
      await heldSave.promise;
      f.acknowledge(...args);
    });
    f.actions.previewRemoval.mockResolvedValue(preview);
    f.actions.confirmRemoval.mockReturnValue(heldRemoval.promise);
    const a = slackRowControls(f.row("project-a"));
    const b = slackRowControls(f.row("project-b"));
    const staleRemove = a.remove();
    a.notifications().onCheckedChange?.(false);
    a.runtime().onValueChange?.("runtime-2");
    await tick();
    expect(a.remove().disabled).toBe(true);
    expect(a.notifications()["data-async"]).toBe("saving");
    staleRemove.onClick?.({ target: null });
    expect(f.actions.previewRemoval).not.toHaveBeenCalled();

    expect(b.remove().disabled).toBe(false);
    b.notifications().onCheckedChange?.(false);
    await tick();
    expect(f.actions.updateBinding.mock.calls.map(([id]) => id)).toEqual([
      "project-a",
      "project-b",
    ]);
    const staleNotification = b.notifications();
    b.remove().onClick?.({ target: null });
    await tick();
    expect(f.actions.previewRemoval).toHaveBeenCalledExactlyOnceWith("project-b");
    expect(b.notifications().disabled).toBe(true);
    staleNotification.onCheckedChange?.(true);
    expect(f.actions.updateBinding).toHaveBeenCalledTimes(2);

    const confirm = () =>
      must(
        jsxNodes<Node & { onClick: (event: { preventDefault: () => void }) => void }>(
          f.render(),
        ).find(
          ({ props }) => props["data-testid"] === "settings-integration-remove-project-confirm",
        ),
        "confirm removal",
      ).props;
    confirm().onClick({ preventDefault: vi.fn() });
    expect(f.actions.confirmRemoval).toHaveBeenCalledExactlyOnceWith(preview);
    f.actions.updateBinding.mockImplementationOnce(async (...args) => {
      await heldQueued.promise;
      f.acknowledge(...args);
    });
    heldSave.resolve(undefined);
    await tick();
    expect(f.actions.updateBinding).toHaveBeenLastCalledWith(
      "project-a",
      3,
      { runtimeId: "runtime-2" },
      false,
    );
    expect(a.remove().disabled).toBe(true);
    expect(b.remove().disabled).toBe(true);
    expect(renderToStaticMarkup(b.remove().children)).toContain('aria-label="Loading"');
    heldQueued.resolve(undefined);
    await tick();
    expect(a.remove().disabled).toBe(false);
    expect(b.remove().disabled).toBe(true);
    heldRemoval.resolve(undefined);
    await tick();
    expect(b.remove().disabled).toBe(false);
  });
});

it("does not block MCP removal while an OAuth request is held", async () => {
  const held = deferred<undefined>();
  const actions: McpDetailActions = {
    accessSource: {
      read: () => ({
        accessMode: "all_projects",
        grantedProjectIds: [],
        accessRevision: 1,
      }),
      refresh: vi.fn(() => Promise.resolve()),
    },
    previewAccess: vi.fn(),
    saveAccess: vi.fn(),
    connectOAuth: vi.fn(() => held.promise),
    revokeOAuth: vi.fn(),
    reconnectIntegration: vi.fn(),
    editServer: vi.fn(),
    disconnect: vi.fn(),
    removeServer: vi.fn(),
  };
  const root = harness.mount();
  const view = () =>
    root(() =>
      McpConnectionDetailView({
        integration: {
          id: "mcp-1",
          provider: "mcp",
          accountId: "account-1",
          alias: "example",
          status: "connected",
          accessRevision: 1,
          selectedProjectCount: 0,
          totalProjectCount: 0,
          bearerToken: null,
          staticHeaders: [],
          url: "https://example.test",
          authType: "oauth",
          oauthClientId: null,
          oauthScopes: null,
          accessMode: "all_projects",
          selectedProjectIds: [],
        },
        projects: [],
        actions,
      }),
    );
  const removeFrame = harness.mount();
  const remove = () => {
    const actions = jsxNodes<Node>(view()).flatMap(({ props }) => jsxNodes<Node>(props.action));
    const trigger = must(
      actions.find(({ props }) => props.confirmLabel === "Remove server"),
      "Remove server confirmation",
    );
    return control(
      removeFrame(() => callChild(trigger)),
      "Remove server",
    );
  };
  control(view(), "Reconnect OAuth").onClick?.({ target: null });
  await tick();
  expect(actions.connectOAuth).toHaveBeenCalledOnce();
  expect(control(view(), "Reconnect OAuth").disabled).toBe(true);
  expect(remove().disabled).toBe(false);
  held.resolve(undefined);
  await tick();
});

describe("workflow role override conflict recovery", () => {
  it.each([false, true])(
    "uses the refreshed CAS map and retries the field intent only once (second conflict=%s)",
    async (again) => {
      vi.stubGlobal("Element", EventTarget);
      const original = { type: "claude", model: "sonnet" } as const;
      const newModel = { type: "claude", model: "opus", effort: "low" } as const;
      fake.workflow = {
        id: "workflow-1",
        name: "Workflow",
        roleIds: [member.id],
        coordinatorRoleId: coordinator.id,
        agentOverrides: { worker: original },
      };
      const root = harness.mount();
      const membership = harness.mount();
      const settings = () => root(() => ProjectSettingsWorkflows({ projectId }));
      must(
        jsxNodes<Node>(settings()).find(
          ({ props }) => props["data-testid"] === "settings-workflow-group",
        ),
        "workflow row",
      ).props.onClick?.({ target: null });
      function view() {
        const child = must(
          jsxNodes<Node>(settings()).find(({ props }) => props.workflow?.id === "workflow-1"),
          "editable workflow membership",
        );
        return must(
          jsxNodes<Node>(membership(() => callChild(child))).find(
            ({ props }) => !!props.onAgentConfigChange,
          ),
          "workflow controls",
        ).props;
      }

      const conflict = Object.assign(new TRPCClientError("Overrides changed elsewhere"), {
        data: { code: "CONFLICT" },
      });
      const first = deferred<{ agentOverrides: Record<string, AgentConfig> }>();
      const retry = deferred<{ agentOverrides: Record<string, AgentConfig> }>();
      const refresh = deferred<undefined>();
      fake.confirm.mockReturnValueOnce(refresh.promise);
      fake.updateWorkflow.mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
      view().onAgentConfigChange?.(member, { ...original, effort: "high" });
      expect(view().configState).toBe("saving");
      expect(fake.updateWorkflow).toHaveBeenCalledExactlyOnceWith({
        projectId,
        id: "workflow-1",
        expectedAgentOverrides: { worker: original },
        agentOverrides: { worker: { ...original, effort: "high" } },
      });

      const fresh = { worker: newModel, coordinator: original };
      fake.workflow = { ...fake.workflow, agentOverrides: fresh };
      first.reject(conflict);
      await tick();
      expect(fake.confirm).toHaveBeenCalledOnce();
      expect(fake.updateWorkflow).toHaveBeenCalledOnce();
      expect(fake.toast.error).not.toHaveBeenCalled();
      refresh.resolve(undefined);
      await tick();
      const rebased = { ...fresh, worker: { ...newModel, effort: "high" } };
      expect(fake.updateWorkflow).toHaveBeenCalledTimes(2);
      expect(fake.updateWorkflow).toHaveBeenLastCalledWith({
        projectId,
        id: "workflow-1",
        expectedAgentOverrides: fresh,
        agentOverrides: rebased,
      });

      if (again) retry.reject(conflict);
      else {
        fake.workflow = { ...fake.workflow, agentOverrides: rebased };
        retry.resolve({ agentOverrides: rebased });
      }
      await tick();
      expect(fake.updateWorkflow).toHaveBeenCalledTimes(2);
      expect(view().configState).toBe(again ? "error" : "saved");
      expect(view().agentOverrides).toEqual(again ? fresh : rebased);
      expect(fake.toast.error.mock.calls).toEqual(again ? [["Overrides changed elsewhere"]] : []);
      expect(fake.toast.success).not.toHaveBeenCalled();
    },
  );
});

it("shows the Slack Result card row only on the detail, with last-observation wording", () => {
  const f = slackDetailFixture();
  const row = () =>
    jsxNodes<Node>(f.render()).find(
      ({ props }) => props["data-testid"] === "settings-slack-result-cards-row",
    )?.props;
  expect(row()).toBeUndefined();
  f.integration.resultCards = { status: "none_observed" };
  expect(row()).toMatchObject({
    label: "No Result card write observed yet",
    description: undefined,
  });
  const at = new Date("2026-12-02T07:23:18.000Z");
  f.integration.resultCards = { status: "clean", at };
  expect(row()?.label).toBe("Last Result card write: no Slack warnings");
  expect(row()?.description).toMatch(/^Observed /);
  f.integration.resultCards = { status: "warned", at, warnings: ["rich_preview_type_unsupported"] };
  expect(row()?.label).toBe("Last Result card write: Slack warned");
  expect(row()?.description).toContain("does not declare the Task Work Object type");
});

type AccessSnapshot = NonNullable<
  ReturnType<NonNullable<IntegrationAccessActions["accessSource"]>["read"]>
>;
type AccessPreview = Awaited<ReturnType<IntegrationAccessActions["previewAccess"]>>;

function accessFixture(
  provider: "mcp" | "github_app" | "gitlab_bot" = "mcp",
  initial: AccessSnapshot = {
    accessMode: "selected_projects",
    grantedProjectIds: ["a", "b"],
    accessRevision: 7,
  },
) {
  let baseline = initial;
  const projects = [
    { id: "a", slug: "alpha" },
    { id: "b", slug: "beta" },
    { id: "c", slug: "gamma" },
  ];
  const removal = (id: string): AccessRemovalPreview => ({
    accountIntegrationId: "integration",
    projectId: id,
    projectSlug: must(
      projects.find((project) => project.id === id),
      id,
    ).slug,
    provider,
    accessRevision: baseline.accessRevision,
    openSlackConversationCount: 0,
    willDisableBinding: false,
    losesSlackTools: false,
    losesMcpTools: provider === "mcp",
    losesGithubAppTokens: provider === "github_app",
    stopsNewSlackConversations: false,
  });
  const accessSource = { read: () => baseline, refresh: vi.fn(() => Promise.resolve()) };
  const previewAccess = vi.fn<IntegrationAccessActions["previewAccess"]>(({ mode, projectIds }) =>
    Promise.resolve({
      accessRevision: baseline.accessRevision,
      affected:
        mode === "all_projects"
          ? []
          : (baseline.accessMode === "all_projects"
              ? projects.map(({ id }) => id)
              : baseline.grantedProjectIds
            )
              .filter((id) => !projectIds.includes(id))
              .map(removal),
    }),
  );
  const saveAccess = vi.fn<IntegrationAccessActions["saveAccess"]>((input) => {
    if (input.accessRevision !== baseline.accessRevision)
      return Promise.reject(new StaleIntegrationAccessError());
    baseline = {
      accessMode: input.mode,
      grantedProjectIds: input.projectIds,
      accessRevision: input.accessRevision + 1,
    };
    return Promise.resolve();
  });
  const root = harness.mount();
  const frame = harness.mount();
  const tree = () =>
    root(() =>
      IntegrationProjectAccessSection({
        integrationName: "Test integration",
        provider,
        accessMode: baseline.accessMode,
        selectedProjectIds: baseline.grantedProjectIds,
        accessRevision: baseline.accessRevision,
        projects,
        actions: { accessSource, previewAccess, saveAccess },
      }),
    );
  const controls = () => {
    const child = must(
      jsxNodes<Node>(tree()).find(({ type }) => type === ProjectAccessControls),
      "access controls",
    );
    return jsxNodes<Node & { onValueChange?: (values: string[]) => void }>(
      frame(() => callChild(child)),
    );
  };
  const dialog = () =>
    must(
      jsxNodes<Node>(tree()).find(({ type }) => type === AlertDialog),
      "confirmation dialog",
    ).props;
  const confirm = () =>
    must(
      jsxNodes<Node & { onClick?: (event: { preventDefault: () => void }) => void }>(tree()).find(
        ({ type }) => type === AlertDialogAction,
      ),
      "confirm removal",
    ).props;
  return {
    tree,
    previewAccess,
    saveAccess,
    removal,
    accessSource,
    setBaseline: (next: AccessSnapshot) => {
      baseline = next;
    },
    checkbox: (id: string) =>
      must(
        controls().filter(({ type }) => type === Checkbox)[
          projects.findIndex((project) => project.id === id)
        ],
        id,
      ).props,
    mode: (mode: "selected_projects" | "all_projects") => {
      const toggle = must(
        controls().find(({ type }) => type === ToggleGroup),
        "mode toggle",
      );
      must(toggle.props.onValueChange, "mode change")([mode]);
    },
    dialog,
    confirm,
    cancel: () => dialog().onOpenChange?.(false),
    confirmRemoval: () => confirm().onClick?.({ preventDefault: vi.fn() }),
  };
}

describe("inline integration project access", () => {
  it.each(["mcp", "github_app", "gitlab_bot"] as const)(
    "grants a project without a removal confirmation for %s",
    async (provider) => {
      const f = accessFixture(provider);
      expect(f.checkbox("c").checked).toBe(false);
      f.checkbox("c").onCheckedChange?.(true);
      expect(f.checkbox("c").checked).toBe(true);
      await tick();
      expect(f.previewAccess).toHaveBeenCalledExactlyOnceWith({
        mode: "selected_projects",
        projectIds: ["a", "b", "c"],
      });
      expect(f.saveAccess).toHaveBeenCalledExactlyOnceWith({
        mode: "selected_projects",
        projectIds: ["a", "b", "c"],
        accessRevision: 7,
      });
      expect(f.dialog().open).toBe(false);
      expect(f.checkbox("c").checked).toBe(true);
    },
  );

  it("opens a removal preview, cancels without saving, then confirms a fresh click", async () => {
    const f = accessFixture();
    f.checkbox("b").onCheckedChange?.(false);
    await tick();
    expect(f.dialog().open).toBe(true);
    expect(f.confirm().disabled).toBe(false);
    expect(f.saveAccess).not.toHaveBeenCalled();
    f.cancel();
    await tick();
    expect(f.dialog().open).toBe(false);
    expect(f.checkbox("b").checked).toBe(true);
    expect(f.saveAccess).not.toHaveBeenCalled();

    f.checkbox("b").onCheckedChange?.(false);
    await tick();
    f.confirmRemoval();
    await tick();
    expect(f.saveAccess).toHaveBeenCalledExactlyOnceWith({
      mode: "selected_projects",
      projectIds: ["a"],
      accessRevision: 7,
    });
    expect(f.dialog().open).toBe(false);
    expect(f.checkbox("b").checked).toBe(false);
  });

  it("re-derives a proposal once when the preview revision differs", async () => {
    const f = accessFixture("mcp", {
      accessMode: "selected_projects",
      grantedProjectIds: ["a"],
      accessRevision: 7,
    });
    f.previewAccess.mockResolvedValueOnce({ accessRevision: 8, affected: [] });
    f.accessSource.refresh.mockImplementationOnce(() => {
      f.setBaseline({
        accessMode: "selected_projects",
        grantedProjectIds: ["a", "c"],
        accessRevision: 8,
      });
      return Promise.resolve();
    });
    f.checkbox("b").onCheckedChange?.(true);
    await tick();
    expect(f.accessSource.refresh).toHaveBeenCalledOnce();
    expect(f.previewAccess.mock.calls).toEqual([
      [{ mode: "selected_projects", projectIds: ["a", "b"] }],
      [{ mode: "selected_projects", projectIds: ["a", "c", "b"] }],
    ]);
    expect(f.saveAccess).toHaveBeenCalledExactlyOnceWith({
      mode: "selected_projects",
      projectIds: ["a", "c", "b"],
      accessRevision: 8,
    });
    expect(f.checkbox("c").checked).toBe(true);
  });

  it.each([false, true])(
    "re-previews non-destructive CAS conflict at most once (second conflict=%s)",
    async (again) => {
      const f = accessFixture("github_app", {
        accessMode: "selected_projects",
        grantedProjectIds: ["a"],
        accessRevision: 7,
      });
      f.saveAccess.mockRejectedValueOnce(new StaleIntegrationAccessError());
      if (again) f.saveAccess.mockRejectedValueOnce(new StaleIntegrationAccessError());
      f.accessSource.refresh.mockImplementationOnce(() => {
        f.setBaseline({
          accessMode: "selected_projects",
          grantedProjectIds: ["a", "c"],
          accessRevision: 8,
        });
        return Promise.resolve();
      });
      f.checkbox("b").onCheckedChange?.(true);
      await tick();
      expect(f.accessSource.refresh).toHaveBeenCalledOnce();
      expect(f.previewAccess.mock.calls).toEqual([
        [{ mode: "selected_projects", projectIds: ["a", "b"] }],
        [{ mode: "selected_projects", projectIds: ["a", "c", "b"] }],
      ]);
      expect(f.saveAccess.mock.calls).toEqual([
        [{ mode: "selected_projects", projectIds: ["a", "b"], accessRevision: 7 }],
        [{ mode: "selected_projects", projectIds: ["a", "c", "b"], accessRevision: 8 }],
      ]);
      expect(f.dialog().open).toBe(false);
      expect(f.checkbox("b").checked).toBe(!again);
      expect(f.checkbox("c").checked).toBe(true);
    },
  );

  it("does not retry a stale confirmed removal without a new approval", async () => {
    const f = accessFixture("gitlab_bot");
    f.saveAccess.mockRejectedValueOnce(new StaleIntegrationAccessError());
    f.accessSource.refresh.mockImplementationOnce(() => {
      f.setBaseline({
        accessMode: "selected_projects",
        grantedProjectIds: ["a", "b", "c"],
        accessRevision: 8,
      });
      return Promise.resolve();
    });
    f.checkbox("b").onCheckedChange?.(false);
    await tick();
    f.confirmRemoval();
    await tick();
    expect(f.previewAccess).toHaveBeenCalledOnce();
    expect(f.saveAccess).toHaveBeenCalledExactlyOnceWith({
      mode: "selected_projects",
      projectIds: ["a"],
      accessRevision: 7,
    });
    expect(f.accessSource.refresh).toHaveBeenCalledOnce();
    expect(f.dialog().open).toBe(true);
    expect(f.confirm().disabled).toBe(true);
    f.confirmRemoval();
    await tick();
    expect(f.saveAccess).toHaveBeenCalledOnce();
    f.cancel();
    await tick();
    expect(f.checkbox("b").checked).toBe(true);
    f.checkbox("b").onCheckedChange?.(false);
    await tick();
    expect(f.dialog().open).toBe(true);
    expect(f.saveAccess).toHaveBeenCalledOnce();
    f.confirmRemoval();
    await tick();
    expect(f.saveAccess).toHaveBeenLastCalledWith({
      mode: "selected_projects",
      projectIds: ["a", "c"],
      accessRevision: 8,
    });
  });

  it("does not carry a canceled removal into a later queued checkbox grant", async () => {
    const f = accessFixture();
    const held = deferred<AccessPreview>();
    f.previewAccess.mockReturnValueOnce(held.promise);
    f.checkbox("b").onCheckedChange?.(false);
    f.checkbox("c").onCheckedChange?.(true);
    expect(f.checkbox("b").checked).toBe(false);
    expect(f.checkbox("c").checked).toBe(true);
    expect(f.previewAccess).toHaveBeenCalledExactlyOnceWith({
      mode: "selected_projects",
      projectIds: ["a"],
    });
    held.resolve({ accessRevision: 7, affected: [f.removal("b")] });
    await tick();
    expect(f.dialog().open).toBe(true);
    expect(f.previewAccess).toHaveBeenCalledOnce();
    expect(f.saveAccess).not.toHaveBeenCalled();
    f.cancel();
    await tick();
    expect(f.previewAccess).toHaveBeenLastCalledWith({
      mode: "selected_projects",
      projectIds: ["a", "b", "c"],
    });
    expect(f.saveAccess).toHaveBeenCalledExactlyOnceWith({
      mode: "selected_projects",
      projectIds: ["a", "b", "c"],
      accessRevision: 7,
    });
    expect(f.checkbox("b").checked).toBe(true);
    expect(f.checkbox("c").checked).toBe(true);
  });

  it("keeps all currently listed projects when switching to Selected, and clears explicit grants when switching to All", async () => {
    const f = accessFixture("github_app", {
      accessMode: "all_projects",
      grantedProjectIds: [],
      accessRevision: 7,
    });
    f.mode("selected_projects");
    await tick();
    expect(f.previewAccess).toHaveBeenCalledExactlyOnceWith({
      mode: "selected_projects",
      projectIds: ["a", "b", "c"],
    });
    expect(f.saveAccess).toHaveBeenCalledExactlyOnceWith({
      mode: "selected_projects",
      projectIds: ["a", "b", "c"],
      accessRevision: 7,
    });
    for (const id of ["a", "b", "c"]) expect(f.checkbox(id).checked).toBe(true);
    expect(f.dialog().open).toBe(false);
    f.mode("all_projects");
    await tick();
    expect(f.saveAccess).toHaveBeenLastCalledWith({
      mode: "all_projects",
      projectIds: [],
      accessRevision: 8,
    });
    expect(f.dialog().open).toBe(false);
  });

  it("keeps the creation form's selection draft separate from mode changes", () => {
    const onModeChange = vi.fn();
    const onSelectedChange = vi.fn();
    const frame = harness.mount();
    const nodes = jsxNodes<Node & { onValueChange?: (values: string[]) => void }>(
      frame(() =>
        ProjectAccessControls({
          mode: "selected_projects",
          selected: new Set(["a"]),
          onModeChange,
          onSelectedChange,
          projects: [
            { id: "a", slug: "alpha" },
            { id: "b", slug: "beta" },
          ],
        }),
      ),
    );
    const [a, b] = nodes.filter(({ type }) => type === Checkbox);
    must(b, "beta checkbox").props.onCheckedChange?.(true);
    expect(onSelectedChange).toHaveBeenCalledExactlyOnceWith(new Set(["a", "b"]));
    must(a, "alpha checkbox").props.onCheckedChange?.(false);
    expect(onSelectedChange).toHaveBeenLastCalledWith(new Set());
    must(
      nodes.find(({ type }) => type === ToggleGroup)?.props.onValueChange,
      "mode change",
    )(["all_projects"]);
    expect(onModeChange).toHaveBeenCalledExactlyOnceWith("all_projects");
    expect(onSelectedChange).toHaveBeenCalledTimes(2);
  });
});

function wakeBotsView() {
  const integration: ProjectIntegrationView = {
    id: "slack-binding",
    provider: "slack",
    status: "connected",
    wakeBots: [{ entityId: "bot-old", name: "existing" }],
  };
  const onSave = vi.fn<
    NonNullable<Parameters<typeof ProjectIntegrationListView>[0]["onSaveWakeBots"]>
  >((_id, keep, add) => {
    const saved = [
      ...must(integration.wakeBots, "wake bots").filter(({ entityId }) => keep.includes(entityId)),
      ...add.map((name) => ({ entityId: `resolved:${name}`, name: name.replace(/^@/, "") })),
    ];
    integration.wakeBots = saved;
    return Promise.resolve(saved);
  });
  const root = harness.mount();
  const row = harness.mount();
  const editor = harness.mount();
  const pills = harness.mount();
  const render = () =>
    root(() =>
      ProjectIntegrationListView({
        projectSlug: "alpha",
        accountSlug: "acme",
        canManage: true,
        onSaveWakeBots: onSave,
        integrations: [integration],
        totalAccountIntegrations: 1,
        isLoading: false,
        onOpenOrganizationSettings: vi.fn(),
      }),
    );
  const rowTree = () => {
    const child = must(
      jsxNodes<Node & { integration?: ProjectIntegrationView }>(render()).find(
        ({ props }) => props.integration?.id === integration.id,
      ),
      "integration row",
    );
    return row(() => callChild(child));
  };
  vi.stubGlobal("Element", EventTarget);
  must(
    jsxNodes<Node>(rowTree()).find(
      ({ props }) => props["data-testid"] === `settings-project-integration-row-${integration.id}`,
    ),
    "expand row",
  ).props.onClick?.({ target: null });
  const editorTree = () => {
    const child = must(
      jsxNodes<Node>(rowTree()).find(
        ({ type }) => typeof type === "function" && type.name === "WakeBotsEditor",
      ),
      "wake bots editor",
    );
    return editor(() => callChild(child));
  };
  const pillProps = () =>
    must(
      jsxNodes<Parameters<typeof PillsInput>[0] & { children?: ReactNode }>(editorTree()).find(
        ({ type }) => type === PillsInput,
      ),
      "pills",
    );
  const pillNodes = () =>
    jsxNodes<
      Node & {
        "aria-describedby"?: string;
        title?: string;
        onKeyDown?: (event: {
          key: string;
          nativeEvent: { isComposing: boolean };
          preventDefault: () => void;
        }) => void;
      }
    >(pills(() => callChild(pillProps())));
  const input = () =>
    must(
      pillNodes().find(({ type }) => type === "input"),
      "bot input",
    ).props;
  return {
    onSave,
    items: () => pillProps().props.items,
    fill: (name: string) => input().onChange?.({ target: { value: name } }),
    enter: () =>
      input().onKeyDown?.({
        key: "Enter",
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
      }),
    check: () =>
      jsxNodes<Node>(pillProps().props.trailing).find(({ type }) => type === InlineSaveCheck)
        ?.props,
    input,
    pillNodes,
    alert: () => jsxNodes<Node>(editorTree()).find(({ props }) => props.role === "alert")?.props,
  };
}

describe("inline wake bots", () => {
  it("commits and resolves a typed name in one Enter, and does nothing on a subsequent clean Enter", async () => {
    const f = wakeBotsView();
    f.enter();
    await tick();
    expect(f.onSave).not.toHaveBeenCalled();
    f.fill("  worker-bot ");
    f.enter();
    await tick();
    expect(f.onSave).toHaveBeenCalledExactlyOnceWith("slack-binding", ["bot-old"], ["@worker-bot"]);
    expect(f.items()).toEqual([
      { id: "bot-old", label: "@existing" },
      { id: "resolved:@worker-bot", label: "@worker-bot" },
    ]);
    expect(f.input().value).toBe("");
    expect(f.check()).toBeUndefined();
    f.enter();
    await tick();
    expect(f.onSave).toHaveBeenCalledOnce();
  });

  it("retains a rejected name and displays the error on its pill when Enter submits it", async () => {
    const f = wakeBotsView();
    f.onSave.mockRejectedValueOnce(new Error("Bot unknown-bot could not be resolved"));
    f.fill("unknown-bot");
    f.enter();
    await tick();
    expect(f.onSave).toHaveBeenCalledExactlyOnceWith(
      "slack-binding",
      ["bot-old"],
      ["@unknown-bot"],
    );
    expect(f.items()).toEqual([
      { id: "bot-old", label: "@existing" },
      {
        id: "new:@unknown-bot",
        label: "@unknown-bot",
        error: "Bot unknown-bot could not be resolved",
      },
    ]);
    expect(f.check()?.disabled).toBe(false);
  });

  it("maps a held lookup refusal onto its submitted pill even after an empty input blur", async () => {
    const f = wakeBotsView();
    const held = deferred<Awaited<ReturnType<typeof f.onSave>>>();
    f.onSave.mockReturnValueOnce(held.promise);
    const message = "Bot unknown-bot could not be resolved";
    f.fill("unknown-bot");
    f.enter();
    await tick();
    expect(f.onSave).toHaveBeenCalledExactlyOnceWith(
      "slack-binding",
      ["bot-old"],
      ["@unknown-bot"],
    );
    expect(f.input().value).toBe("");
    f.input().onBlur?.({ relatedTarget: {} });
    expect(f.input().value).toBe("");
    held.reject(new Error(message));
    await tick();
    expect(f.items()).toContainEqual({
      id: "new:@unknown-bot",
      label: "@unknown-bot",
      error: message,
    });
    expect(f.alert()?.children).toBe(message);
    expect(f.input()["aria-invalid"]).toBe(true);
    const descriptionId = must(f.input()["aria-describedby"], "error description id");
    expect(f.pillNodes().find(({ props }) => props.id === descriptionId)?.props.children).toBe(
      message,
    );
    expect(f.pillNodes().some(({ props }) => props.title === message)).toBe(true);
    expect(f.check()?.disabled).toBe(false);
  });

  it("preserves a genuine newer wake-bot draft without mapping a held lookup refusal", async () => {
    const f = wakeBotsView();
    const held = deferred<Awaited<ReturnType<typeof f.onSave>>>();
    f.onSave.mockReturnValueOnce(held.promise);
    const message = "Bot unknown-bot could not be resolved";
    f.fill("unknown-bot");
    f.enter();
    await tick();
    expect(f.onSave).toHaveBeenCalledExactlyOnceWith(
      "slack-binding",
      ["bot-old"],
      ["@unknown-bot"],
    );
    f.fill("newer-bot");
    held.reject(new Error(message));
    await tick();
    expect(f.input().value).toBe("newer-bot");
    expect(f.items()).toEqual([
      { id: "bot-old", label: "@existing" },
      { id: "new:@unknown-bot", label: "@unknown-bot" },
    ]);
    expect(f.alert()?.children).toBe(message);
    expect(f.check()?.disabled).toBe(false);
    expect(f.onSave).toHaveBeenCalledOnce();
  });

  it("includes unfinished typing when the in-field check is activated", async () => {
    const f = wakeBotsView();
    f.fill("late-bot");
    expect(f.items()).toEqual([{ id: "bot-old", label: "@existing" }]);
    expect(f.check()?.disabled).toBe(false);
    must(f.check()?.onSave, "wake bots save check")();
    await tick();
    expect(f.onSave).toHaveBeenCalledExactlyOnceWith("slack-binding", ["bot-old"], ["@late-bot"]);
    expect(f.check()).toBeUndefined();
    expect(f.items()).toContainEqual({ id: "resolved:@late-bot", label: "@late-bot" });
  });
});

function privateHostsView() {
  fake.privateHosts = { rules: [{ hostname: "gitlab.example.test", cidrs: [] }], source: "stored" };
  fake.savePrivateHosts
    .mockReset()
    .mockImplementation((input) => Promise.resolve({ ...input, source: "stored" }));
  const frame = harness.mount();
  const nodes = () =>
    jsxNodes<
      Omit<Node, "onKeyDown"> & {
        onKeyDown?: (event: {
          key: string;
          metaKey: boolean;
          ctrlKey: boolean;
          preventDefault: () => void;
          stopPropagation: () => void;
        }) => void;
        "aria-describedby"?: string;
        placement?: string;
      }
    >(frame(() => InstancePrivateForgeHostsSettings()));
  const field = () =>
    must(
      nodes().find(({ type }) => type === "textarea"),
      "hosts textarea",
    ).props;
  return {
    field,
    fill: (value: string) => field().onChange?.({ target: { value } }),
    press: (key: string, modifier?: "ctrl" | "meta") => {
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      field().onKeyDown?.({
        key,
        metaKey: modifier === "meta",
        ctrlKey: modifier === "ctrl",
        preventDefault,
        stopPropagation,
      });
      return { preventDefault, stopPropagation };
    },
    check: () => nodes().find(({ type }) => type === InlineSaveCheck)?.props,
    alert: () => nodes().find(({ props }) => props.role === "alert")?.props,
  };
}

describe("inline private forge hosts", () => {
  it.each(["ctrl", "meta", "check"] as const)(
    "saves the parsed multiline rules via %s",
    async (activation) => {
      const view = privateHostsView();
      expect(view.check()).toBeUndefined();
      const draft = "gitlab.example.test\nforge.example.test";
      view.fill(draft);
      expect(view.check()).toMatchObject({ placement: "end", disabled: false });
      if (activation === "check") must(view.check()?.onSave, "hosts save check")();
      else expect(view.press("Enter", activation).preventDefault).toHaveBeenCalledOnce();
      await tick();
      expect(fake.savePrivateHosts).toHaveBeenCalledExactlyOnceWith({
        rules: [
          { hostname: "gitlab.example.test", cidrs: [] },
          { hostname: "forge.example.test", cidrs: [] },
        ],
      });
      expect(view.field().value).toBe(draft);
      expect(view.check()).toBeUndefined();
    },
  );

  it("leaves plain Enter to the textarea and restores the baseline on dirty Escape", async () => {
    const view = privateHostsView();
    view.fill("gitlab.example.test\nother.example.test");
    expect(view.press("Enter").preventDefault).not.toHaveBeenCalled();
    expect(fake.savePrivateHosts).not.toHaveBeenCalled();
    // Native textarea input supplies the resulting newline.
    view.fill("gitlab.example.test\nother.example.test\n");
    expect(view.field().value).toBe("gitlab.example.test\nother.example.test\n");
    expect(view.check()).toBeDefined();
    const escaped = view.press("Escape");
    expect(escaped.preventDefault).toHaveBeenCalledOnce();
    expect(escaped.stopPropagation).toHaveBeenCalledOnce();
    expect(view.field().value).toBe("gitlab.example.test");
    expect(view.check()).toBeUndefined();
    expect(view.press("Escape").stopPropagation).not.toHaveBeenCalled();
    await tick();
    expect(fake.savePrivateHosts).not.toHaveBeenCalled();
  });

  it("keeps text typed during an in-flight save and allows submitting the newer draft", async () => {
    const view = privateHostsView();
    const held = deferred<PrivateHosts>();
    fake.savePrivateHosts.mockReturnValueOnce(held.promise);
    view.fill("first.example.test");
    view.press("Enter", "ctrl");
    await tick();
    expect(view.check()?.disabled).toBe(true);
    expect(view.field().disabled).not.toBe(true);
    view.fill("second.example.test");
    held.resolve({ rules: [{ hostname: "first.example.test", cidrs: [] }], source: "stored" });
    await tick();
    expect(view.field().value).toBe("second.example.test");
    expect(view.check()?.disabled).toBe(false);
    must(view.check()?.onSave, "save newer hosts")();
    await tick();
    expect(fake.savePrivateHosts.mock.calls).toEqual([
      [{ rules: [{ hostname: "first.example.test", cidrs: [] }] }],
      [{ rules: [{ hostname: "second.example.test", cidrs: [] }] }],
    ]);
    expect(view.check()).toBeUndefined();
  });

  it("shows a BAD_REQUEST inline on the rejected draft and clears it when edited", async () => {
    const view = privateHostsView();
    fake.savePrivateHosts.mockRejectedValueOnce(
      Object.assign(new TRPCClientError("Invalid hosts"), { data: { code: "BAD_REQUEST" } }),
    );
    view.fill("INVALID");
    view.press("Enter", "meta");
    await tick();
    expect(view.field().value).toBe("INVALID");
    expect(view.field()["aria-invalid"]).toBe(true);
    expect(view.alert()?.children).toBe("Use unique, exact lowercase hostnames and valid CIDRs.");
    expect(view.field()["aria-describedby"]).toContain(view.alert()?.id);
    expect(view.check()?.disabled).toBe(false);
    view.fill("fixed.example.test");
    expect(view.alert()).toBeUndefined();
    expect(view.field()["aria-invalid"]).toBeUndefined();
    view.press("Enter", "ctrl");
    await tick();
    expect(view.check()).toBeUndefined();
  });
});

describe("Forge automation form", () => {
  const read = (workflows: string[], epoch = "epoch-1"): ForgeAutomation => ({
    status: {
      epoch,
      routingDefault: null,
      authorityVersion: "authority",
      ready: true,
      state: "configured",
      connectionKey: "pat",
      host: "gitlab.com",
      repositoryId: "101",
      repositoryPath: "group/project",
      connectionLabel: "Team connection",
      invalidFields: {},
      choices: {
        provider: "gitlab",
        host: "gitlab.com",
        connectionKey: "pat",
        repositoryId: "101",
        runtimeId: "machine",
        implementWorkflowId: "saved",
        converseWorkflowId: "chat",
        runAsUserId: "owner",
      },
    },
    options: {
      runtimes: [{ id: "machine", name: "Runner", kind: "shared", assignee: null }],
      workflows: [
        ...workflows.map((id) => ({ id, name: id, isCollabWorkflow: false })),
        { id: "chat", name: "Conversation", isCollabWorkflow: true },
      ],
      members: [{ id: "owner", name: "Owner", email: "owner@example.test" }],
    },
  });

  function openForm() {
    const row = harness.mount();
    const target = { accountId: "account-1", projectId, remoteId: "remote" };
    must(
      jsxNodes<Node>(row(() => RemoteForge({ target }))).find(
        ({ props }) => props["data-testid"] === "forge-automation-change",
      ),
      "Change",
    ).props.onClick?.({ target: null });
    const content = must(fake.subview, "form");
    const remote = harness.mount();
    const editor = harness.mount();
    const view = () => jsxNodes<Node>(remote(() => callChild(content)));
    const form = () => view().find(({ props }) => "editorKey" in props);
    const picker = () => {
      const child = must(form(), "choice editor");
      const select = must(
        jsxNodes<Node>(editor(() => callChild(child))).find(
          (node) =>
            node.props.onValueChange &&
            jsxNodes<Node>(node).some(({ props }) => props.id === "forge-implementWorkflow"),
        ),
        "code workflow picker",
      );
      const label = must(
        jsxNodes<Node>(select).find(({ type }) => type === SelectValue),
        "picker label",
      ).props.children as ReactNode | ((value: string) => ReactNode);
      if (typeof label !== "function") throw new Error("Expected a label function");
      return {
        value: select.props.value,
        label: label(select.props.value ?? ""),
        items: jsxNodes<Node>(select)
          .filter(({ type }) => type === SelectItem)
          .map(({ props }) => [props.value, props.disabled === true]),
        pick: (value: string) => select.props.onValueChange?.(value),
      };
    };
    const connect = () => {
      const child = must(form(), "choice editor");
      return must(
        jsxNodes<Node>(editor(() => callChild(child))).find(
          ({ props }) => props.submitLabel === "Connect",
        ),
        "Connect",
      ).props;
    };
    return { view, form, picker, connect };
  }

  it("offers a workflow created while it is open and keeps the unsaved choice", () => {
    fake.forgeAutomation = read(["saved", "draft"]);
    const { picker } = openForm();
    picker().pick("draft");
    fake.forgeAutomation = read(["saved", "draft", "created"]);
    expect(picker()).toMatchObject({
      value: "draft",
      label: "draft",
      items: [
        ["saved", false],
        ["draft", false],
        ["created", false],
      ],
    });
  });

  it("keeps an unsaved choice registered after it leaves the list", () => {
    fake.forgeAutomation = read(["saved", "draft"]);
    const { picker } = openForm();
    picker().pick("draft");
    fake.forgeAutomation = read(["saved"]);
    expect(picker()).toMatchObject({
      value: "draft",
      label: "Unavailable choice",
      items: [
        ["draft", true],
        ["saved", false],
      ],
    });
    picker().pick("saved");
    expect(picker()).toMatchObject({
      value: "saved",
      items: [
        ["draft", true],
        ["saved", false],
      ],
    });
  });

  it("keeps the unsaved choice and holds Connect while the settings cannot be read", () => {
    fake.forgeAutomation = read(["saved", "draft"]);
    const { view, picker, connect } = openForm();
    picker().pick("draft");
    expect(connect().disabled).toBe(false);
    fake.forgeAutomationError = new Error("offline");
    expect(view().some(({ props }) => props.role === "alert")).toBe(true);
    expect(picker()).toMatchObject({ value: "draft", label: "draft" });
    expect(connect().disabled).toBe(true);
    fake.forgeAutomationError = null;
    expect(view().some(({ props }) => props.role === "alert")).toBe(false);
    expect(picker().value).toBe("draft");
    expect(connect().disabled).toBe(false);
  });

  it("holds Connect until Check again finishes, even after the read error clears", async () => {
    const settings = read(["saved"]);
    fake.forgeAutomation = settings;
    const { view, connect } = openForm();
    const held = deferred<ForgeAutomation>();
    fake.readForge.mockReturnValueOnce(held.promise);
    fake.forgeAutomationError = new Error("offline");
    const alert = must(
      view().find(({ props }) => props.role === "alert"),
      "read error",
    );
    must(
      jsxNodes<Node>(alert).find(({ type }) => type === "button"),
      "Check again",
    ).props.onClick?.({ target: null });
    await tick();
    expect(fake.readForge).toHaveBeenCalledOnce();
    fake.forgeAutomationError = null;
    expect(connect().disabled).toBe(true);
    held.resolve(settings);
    await tick();
    expect(connect().disabled).toBe(false);
  });

  it("asks to reopen when the saved settings change", () => {
    fake.forgeAutomation = read(["saved"]);
    const { view, form } = openForm();
    expect(form()).toBeDefined();
    fake.forgeAutomation = read(["saved"], "epoch-2");
    expect(form()).toBeUndefined();
    expect(view().map(({ props }) => props.children)).toContain(
      "Forge settings changed. Reopen this form to continue.",
    );
  });
});
