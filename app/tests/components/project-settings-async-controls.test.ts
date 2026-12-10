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
import { ProjectSettingsRepository } from "@/components/project-settings-repository";
import { ProjectSettingsLinks } from "@/components/project-settings-links";
import { ProjectSettingsRuleSections } from "@/components/project-settings-rules";
import { GitlabInstanceSubview } from "@/components/settings/gitlab-instance-settings";
import {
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
import { DEFAULT_POLL_GUARDRAIL_SETTINGS } from "@/lib/guardrails";
import type { AgentConfig, PollGuardrailSettings } from "@/server/db/json-types";
import type { inferRouterInputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import { callChild, jsxNodes } from "../helpers/shallow-component";
import { deferred } from "../helpers/client-commands";
import { must } from "../helpers/assert";
import { SelectItem, SelectValue } from "@/components/ui/select";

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

const fake = vi.hoisted(() => ({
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
  }),
}));
vi.mock("@/contexts/settings-modal", () => ({ useSettingsModalOptional: () => null }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => queryClient,
}));
vi.mock("@/hooks/use-setting-source", () => ({
  useSettingSource: <T>(_key: readonly object[], read: () => T | undefined) => ({
    confirm: fake.confirm,
    source: { read },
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
        project: {
          listLinks: query,
          get: { ...query, getData: () => queryClient.getQueryData(projectKey) },
          list: query,
          listForAccount: query,
          forgeAutomation: query,
        },
        taskLabel: { list: query },
        document: { kinds: query },
        memory: { kinds: query, list: query, graph: query, descriptionsBySeqs: query },
        rules: { listProjectModels: query, getPollSettings: query },
        loop: { list: query, get: query },
        workflow: { matrix: { ...query, getData: matrix }, list: query },
        role: { list: query },
        task: { projectSetupSlice: query },
        directory: { listAccountIntegrations: query },
      }),
      project: {
        get: {
          _def: () => ({ path: ["project", "get"] }),
          useQuery: () => ({ data: queryClient.getQueryData(projectKey) }),
        },
        refreshBranchRules: mutate,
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
        getPollSettings: { useQuery: () => ({ data: fake.pollSettings }) },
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
  onKeyDown?: (event: { key: string; preventDefault: () => void }) => void;
  onCheckedChange?: (value: boolean) => void;
  onValueChange?: (value: string) => void;
  onChangeCapture?: () => void;
  onFocusCapture?: () => void;
  composerRef?: { current: { getMarkdown(): string } | null };
  onChange?: (event: { target: { value: string } }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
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
  fake.pollSettings = { ...DEFAULT_POLL_GUARDRAIL_SETTINGS, revision: 3 };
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
      const box = must(nodes()[0], "InlineEdit box").props;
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

it("keeps the branch template draft on blur/refetch and rejection, previews live, and saves or resets explicitly", async () => {
  fake.repoUrl = "https://git.example.test/org/repo";
  queryClient.setQueryData(projectKey, serverProject());
  observeProject();
  fake.updateBranchName
    .mockRejectedValueOnce(new Error("Branch name rejected"))
    .mockImplementation((input) => {
      fake.branchNameTemplate = input.branchNameTemplate;
      return Promise.resolve();
    });
  const root = harness.mount();
  const rows = harness.mount();
  const field = harness.mount();
  function render() {
    const repository = must(
      jsxNodes<Node>(root(() => ProjectSettingsRepository({ projectId }))).find(
        ({ props }) => props.project?.id === projectId,
      ),
      "repository rows",
    );
    const branch = must(
      jsxNodes<Node>(rows(() => callChild(repository))).find(
        ({ type }) => typeof type === "function" && type.name === "BranchNameTemplateField",
      ),
      "branch template field",
    );
    return field(() => callChild(branch));
  }
  const editor = () =>
    must(
      jsxNodes<TemplateFieldEditorProps & { children?: ReactNode }>(render()).find(
        ({ type }) => type === TemplateFieldEditor,
      ),
      "template field",
    ).props;
  const save = () =>
    must(
      jsxNodes<Node>(render()).find(
        ({ props }) => props["data-testid"] === "project-branch-name-save",
      ),
      "save",
    ).props;
  const alert = () =>
    jsxNodes<Node>(render()).find(({ props }) => props.role === "alert")?.props.children;
  const preview = () =>
    jsxNodes<Node>(render()).find(({ type }) => type === "code")?.props.children;

  expect(preview()).toBe("unc/add-login-123/coordinator");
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
  save().onClick?.({ target: null });
  await tick();
  expect(editor().value).toBe(valid);
  expect(alert()).toBe("Branch name rejected");
  expect(save().disabled).toBe(false);
  expect(fake.branchNameTemplate).toBeNull();

  save().onClick?.({ target: null });
  await tick();
  expect(fake.branchNameTemplate).toBe(valid);
  expect(save().disabled).toBe(true);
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
  expect(save().disabled).toBe(true);

  // Acknowledging a save cannot replace edits made during the request, even
  // if the editor has not emitted its debounced onChange yet.
  const held = deferred<undefined>();
  fake.updateBranchName.mockReturnValueOnce(held.promise);
  composer.current = { getMarkdown: () => valid };
  editor().onSubmit?.();
  expect(save().disabled).toBe(true);
  const newer = "new/{number}-{slug}";
  composer.current = { getMarkdown: () => newer };
  fake.branchNameTemplate = valid;
  held.resolve(undefined);
  await tick();
  expect(editor().value).toBe(newer);
  expect(preview()).toBe("new/123-add-login");
  expect(save().disabled).toBe(false);
});

it("keeps a refused same-origin repository URL as a dirty draft while the baseline stays saved", async () => {
  const previous = "https://git.example.test/org/original";
  const next = "https://git.example.test/org/renamed";
  fake.repoUrl = previous;
  queryClient.setQueryData(projectKey, serverProject());
  observeProject();
  const held = deferred<undefined>();
  fake.updateRepo.mockReturnValueOnce(held.promise).mockImplementationOnce(() => {
    fake.repoUrl = next;
    return Promise.resolve();
  });
  const root = harness.mount();
  const rows = harness.mount();
  const repo = inlineView("project-repo-url", () => {
    const child = must(
      jsxNodes<Node>(root(() => ProjectSettingsRepository({ projectId }))).find(
        ({ props }) => props.project?.id === projectId,
      ),
      "repository rows",
    );
    return rows(() => callChild(child));
  });

  repo.fill(next);
  repo.submit();
  expect(fake.updateRepo).toHaveBeenCalledExactlyOnceWith({ id: projectId, repoUrl: next });
  repo.assertState(next, "saving", false);
  expect(fake.subview).toBeNull();

  held.reject(new Error("Repository URL was refused"));
  await tick();
  repo.blur();
  repo.assertState(next, "error", true);
  expect(fake.toast.error).toHaveBeenCalledExactlyOnceWith("Repository URL was refused");
  expect(queryClient.getQueryData(projectKey)).toMatchObject({ repoUrl: previous });

  repo.submit();
  await tick();
  expect(fake.updateRepo).toHaveBeenCalledTimes(2);
  repo.assertState(next, "saved", false);
  expect(queryClient.getQueryData(projectKey)).toMatchObject({ repoUrl: next });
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
    const save = must(
      nodes.find(({ props }) => props["data-testid"] === "settings-project-description-save"),
      "description save",
    );
    const form = must(
      nodes.find(({ type }) => type === "form"),
      "description form",
    );
    return {
      textarea: textarea.props,
      save: save.props,
      submit: () => {
        form.props.onSubmit?.({ preventDefault: vi.fn() });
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
  expect(view().save.disabled).toBe(true);
  view().textarea.onChange?.({ target: { value: "Submitted" } });
  view().submit();
  expect(fake.updateDescription).toHaveBeenCalledExactlyOnceWith({
    id: projectId,
    description: "Submitted",
  });
  expect(view().textarea["data-async"]).toBe("saving");
  expect(view().save.disabled).toBe(true);
  view().textarea.onChange?.({ target: { value: "Still typing" } });
  fake.description = "Submitted";
  initial.resolve(undefined);
  await tick();
  expect(view().textarea).toMatchObject({ value: "Still typing", "data-async": "saved" });
  expect(view().save.disabled).toBe(false);
  view().submit();
  expect(fake.updateDescription).toHaveBeenLastCalledWith({
    id: projectId,
    description: "Still typing",
  });
  fake.description = "Still typing";
  later.resolve(undefined);
  await tick();
  expect(view().save.disabled).toBe(true);
  expect(fake.toast.success).not.toHaveBeenCalled();
});

it("disables project description saves over the raw length limit", () => {
  observeProject();
  const view = descriptionView();
  view().textarea.onChange?.({ target: { value: "x".repeat(PROJECT_DESCRIPTION_MAX) + " " } });
  expect(view().save.disabled).toBe(true);
  view().submit();
  expect(fake.updateDescription).not.toHaveBeenCalled();
  view().textarea.onChange?.({ target: { value: "x".repeat(PROJECT_DESCRIPTION_MAX) } });
  expect(view().save.disabled).toBe(false);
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
  expect(view().save.disabled).toBe(true);

  fake.description = "Confirmed description";
  await observer.refetch();
  expect(view().textarea.value).toBe("Confirmed description");
  expect(view().save.disabled).toBe(true);
});

function pollView() {
  const root = harness.mount();
  const editor = harness.mount();
  return () => {
    const tree = root(() => ProjectSettingsRuleSections({ projectId, variant: "behavior" }));
    const section = must(
      jsxNodes<Node>(tree).find(
        ({ props }) => props["data-testid"] === "settings-poll-loop-section",
      ),
      "Polling loop section",
    );
    const child = must(jsxNodes<Node>(section.props.children)[0], "Poll settings editor");
    const form = editor(() => callChild(child));
    const nodes = jsxNodes<Omit<Node, "value"> & { value?: number }>(form);
    const field = (id: string) =>
      must(
        nodes.find(({ props }) => props.id === id),
        id,
      ).props;
    return {
      nudge: field("poll-nudge"),
      delay: field("poll-delay"),
      submit: () => {
        must(
          nodes[0]?.props.onSubmit,
          "Poll settings submission",
        )({
          preventDefault: vi.fn(),
        });
      },
    };
  };
}

it("rebases only locally edited poll settings onto the concurrent revision", async () => {
  const view = pollView();
  const write = deferred<PollGuardrailSettings>();
  fake.updatePoll.mockReturnValueOnce(write.promise);
  view().nudge.onChange?.({ target: { value: "7" } });
  fake.pollSettings = { ...DEFAULT_POLL_GUARDRAIL_SETTINGS, revision: 4, interruptDelayMs: 900 };
  expect(view().nudge.value).toBe(7);
  expect(view().delay.value).toBe(900);
  view().submit();
  await tick();
  expect(fake.updatePoll).toHaveBeenCalledExactlyOnceWith({
    projectId,
    expectedRevision: 4,
    mode: DEFAULT_POLL_GUARDRAIL_SETTINGS.mode,
    audienceMask: DEFAULT_POLL_GUARDRAIL_SETTINGS.audienceMask,
    windowMs: DEFAULT_POLL_GUARDRAIL_SETTINGS.windowMs,
    nudgeThreshold: 7,
    interruptThreshold: DEFAULT_POLL_GUARDRAIL_SETTINGS.interruptThreshold,
    interruptDelayMs: 900,
  });
  write.resolve({ ...fake.pollSettings, revision: 5, nudgeThreshold: 7 });
  await tick();
  expect(view().nudge).toMatchObject({ value: 7, "data-async": "saved" });
});

it("keeps a poll setting reverted during save dirty while it adopts later untouched values", async () => {
  const view = pollView();
  const write = deferred<PollGuardrailSettings>();
  fake.updatePoll.mockReturnValueOnce(write.promise);
  view().nudge.onChange?.({ target: { value: "7" } });
  view().submit();
  await tick();
  view().nudge.onChange?.({ target: { value: "6" } });
  write.resolve({ ...DEFAULT_POLL_GUARDRAIL_SETTINGS, revision: 4, nudgeThreshold: 7 });
  await tick();
  expect(view().nudge).toMatchObject({ value: 6, "data-async": "saved" });
  fake.pollSettings = {
    ...DEFAULT_POLL_GUARDRAIL_SETTINGS,
    revision: 5,
    nudgeThreshold: 7,
    interruptDelayMs: 900,
  };
  fake.updatePoll.mockResolvedValueOnce({ ...fake.pollSettings, revision: 6, nudgeThreshold: 6 });
  view().submit();
  await tick();
  expect(fake.updatePoll).toHaveBeenLastCalledWith(
    expect.objectContaining({ expectedRevision: 5, nudgeThreshold: 6, interruptDelayMs: 900 }),
  );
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
  const actions = {
    checkHealth: vi.fn(() => Promise.resolve()),
    updateBinding: vi.fn<SlackDetailActions["updateBinding"]>(() => Promise.resolve()),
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
  return { integration, projects, actions, render, row };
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

it("transfers newer Slack Add edits to the binding row without granting the project twice", async () => {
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

  slackAddFields(form()).workflow.onValueChange?.("workflow-2");
  slackAddFields(form()).runtime.onValueChange?.("runtime-2");
  f.integration.bindings = [slackBinding("project-a")];
  expect(slackAddFields(form()).project.value).toBeNull();
  held.resolve(undefined);
  await tick();

  const row = f.row("project-a");
  expect(
    jsxNodes<Node>(row())
      .filter(({ props }) => props.onValueChange)
      .map(({ props }) => props.value),
  ).toEqual(["runtime-2", "workflow-2"]);
  expect(f.actions.updateBinding).not.toHaveBeenCalled();
  control(row(), "Save").onClick?.({ target: null });
  await tick();
  expect(f.actions.updateBinding).toHaveBeenCalledExactlyOnceWith(
    "project-a",
    3,
    { runtimeId: "runtime-2", workflowId: "workflow-2", taskNotificationsEnabled: true },
    false,
  );
  expect(f.actions.addProject).toHaveBeenCalledOnce();
});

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

it("scopes held Slack Saves and removal feedback to the initiating project", async () => {
  const heldSave = deferred<undefined>();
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
  f.actions.updateBinding.mockReturnValueOnce(heldSave.promise);
  f.actions.previewRemoval.mockResolvedValue(preview);
  f.actions.confirmRemoval.mockReturnValue(heldRemoval.promise);
  const a = f.row("project-a");
  const b = f.row("project-b");
  for (const row of [a, b]) {
    jsxNodes<Node>(row())
      .find(({ props }) => props.onCheckedChange)
      ?.props.onCheckedChange?.(false);
  }
  control(a(), "Save").onClick?.({ target: null });
  await tick();
  expect(control(a(), "Save").disabled).toBe(true);
  expect(renderToStaticMarkup(control(a(), "Save").children)).toContain('aria-label="Loading"');
  expect(control(a(), "Remove").disabled).toBe(true);
  expect(control(b(), "Save").disabled).toBe(false);
  expect(control(b(), "Remove").disabled).toBe(false);
  control(b(), "Save").onClick?.({ target: null });
  await tick();
  expect(f.actions.updateBinding.mock.calls.map(([id]) => id)).toEqual(["project-a", "project-b"]);

  control(b(), "Remove").onClick?.({ target: null });
  await tick();
  expect(f.actions.previewRemoval).toHaveBeenCalledExactlyOnceWith("project-b");
  const confirm = () =>
    must(
      jsxNodes<Node & { onClick: (event: { preventDefault: () => void }) => void }>(
        f.render(),
      ).find(({ props }) => props["data-testid"] === "settings-integration-remove-project-confirm"),
      "confirm removal",
    ).props;
  confirm().onClick({ preventDefault: vi.fn() });
  expect(f.actions.confirmRemoval).toHaveBeenCalledExactlyOnceWith(preview);
  heldSave.resolve(undefined);
  await tick();
  expect(control(a(), "Remove").disabled).toBe(false);
  expect(control(b(), "Remove").disabled).toBe(true);
  expect(renderToStaticMarkup(control(b(), "Remove").children)).toContain('aria-label="Loading"');
  heldRemoval.resolve(undefined);
  await tick();
  expect(control(b(), "Remove").disabled).toBe(false);
});

it("does not block MCP removal while an OAuth request is held", async () => {
  const held = deferred<undefined>();
  const actions: McpDetailActions = {
    checkHealth: vi.fn(() => Promise.resolve()),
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
