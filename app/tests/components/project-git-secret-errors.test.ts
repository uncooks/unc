import { Children, isValidElement, type ReactNode, type SyntheticEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCClientError } from "@trpc/client";

type HookValue = object | string | number | boolean | null;
interface MutationOptions {
  onError?: (error: Error) => void;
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
}
const mocks = vi.hoisted(() => {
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
  useState: (initial: HookValue) =>
    mocks.statefulHooks
      ? harness.hooks.useState(initial)
      : [mocks.states[mocks.index++] ?? initial, vi.fn()],
}));
vi.mock("@/hooks/use-project-setting", () => ({
  useProjectSettingSource: () => ({
    confirm: () => Promise.resolve(),
    source: { read: () => undefined },
  }),
}));
vi.mock("sonner", () => ({ toast: { error: mocks.error, success: vi.fn() } }));
vi.mock("@/hooks/use-debounced-value", () => ({ useDebouncedValue: <T>(value: T) => value }));
vi.mock("@/contexts/settings-modal", () => ({ useSettingsModalOptional: () => null }));
// This suite exercises repository attachment and credentials, not the editor.
vi.mock("@/components/template-field-editor", () => ({ TemplateFieldEditor: () => null }));
vi.mock("@/lib/sealed-secret", async (original) => ({
  ...(await original<typeof import("@/lib/sealed-secret")>()),
  computeLast4: () => null,
  sealSecret: () =>
    Promise.resolve({ kid: "synthetic-kid", enc: "synthetic-enc", ct: "synthetic-ct" }),
}));
vi.mock("@/components/settings/settings-modal-shell", () => ({
  useSettingsSubview: () => ({
    open: ({ content }: { content: ReactNode }) => {
      mocks.content = content;
    },
    close: vi.fn(),
  }),
}));
vi.mock("@/components/providers", () => {
  const useMutation = (options?: MutationOptions) => ({
    mutate: mocks.mutate,
    isError: false,
    isPending: false,
    mutateAsync: (input: object) => {
      mocks.probe(input);
      options?.onError?.(mocks.fail);
      return Promise.reject(mocks.fail);
    },
  });
  const invalidate = { invalidate: () => Promise.resolve() };
  return {
    trpc: {
      useUtils: () => ({
        account: { publicKey: { fetch: mocks.publicKey } },
        remoteCutover: {
          surfaces: {
            fetch: () => Promise.resolve(mocks.surfaces),
            invalidate: () => Promise.resolve(),
          },
        },
        projectRemotes: { coverage: invalidate, list: invalidate },
        directory: { listAccountIntegrations: invalidate },
        client: {
          project: {
            probeRepository: { mutate: mocks.onboardingProbe },
            createForAccount: { mutate: mocks.onboardingCreate },
          },
        },
        project: {
          list: invalidate,
          listForAccount: invalidate,
          get: invalidate,
          getWebhookStatus: invalidate,
          forgeAutomation: invalidate,
        },
        loop: { list: invalidate, get: invalidate, triggerCatalog: invalidate },
      }),
      playbook: { list: { useQuery: () => ({ data: [], isLoading: false, error: null }) } },
      runtime: { repositoryStatus: { useQuery: mocks.runtimeQuery } },
      remoteCutover: {
        surfaces: {
          useQuery: () => ({
            data: mocks.surfaces,
            isPending: false,
            error: null,
            refetch: vi.fn(),
          }),
        },
      },
      projectRemotes: {
        coverage: {
          useQuery: () => ({ data: undefined, isSuccess: false, isError: false, refetch: vi.fn() }),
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
import { repositoryUrlError } from "@/components/repository-fields";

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
              onBack,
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
      expect(actions.onCancel).toBe(form.onCancel);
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
  it("toasts once on the first failed create", async () => {
    submit(create());
    await vi.waitFor(() => {
      expect(mocks.error).toHaveBeenCalledTimes(1);
    });
    expect(mocks.error).toHaveBeenCalledWith("Synthetic request failed");
  });
  it("omits hidden repository details and toasts once on a failed repo-less create", async () => {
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
        expect(field(view(), "new-project-repo").error).toContain("credential-free");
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
