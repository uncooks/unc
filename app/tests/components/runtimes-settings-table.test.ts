import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Input } from "@/components/ui/input";
import {
  RuntimeSettingsForm,
  RuntimesSettingsTable,
  type RuntimeSettingsRow,
} from "@/components/runtimes-settings-table";
import {
  RuntimeEnvironmentSection,
  RuntimeToolchainsSection,
} from "@/components/runtime-detail-row";
import { RuntimeOpencodeAuthSection } from "@/components/opencode-auth-view";
import { AlertDialog, AlertDialogAction, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Combobox } from "@/components/ui/combobox";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { RuntimeCapacityCell } from "@/components/runtime-capacity-cell";
import { RuntimeCreatedConnectPanel } from "@/components/runtime-created-connect-panel";
import { ToggleGroup } from "@/components/ui/toggle-group";
import { RuntimeCreateForm } from "@/components/runtime-create-form";
import { SettingsFormActions } from "@/components/ui/settings";
import {
  SettingsModalShell,
  type useSettingsSubview,
} from "@/components/settings/settings-modal-shell";
import { InlineSaveCheck } from "@/components/ui/inline-save-check";
import { InlineEdit } from "@/components/ui/inline-edit";
import { QueryClient } from "@tanstack/react-query";
import type { inferRouterInputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import { callChild, jsxNodes } from "../helpers/shallow-component";
import { must } from "../helpers/assert";
import type { RuntimeToolchain } from "@/lib/runtime-toolchains";

type UpdateSettings = inferRouterInputs<AppRouter>["runtime"]["updateSettings"];
const settingsHarness = await vi.hoisted(async () => {
  const { shallowHooks } = await import("../helpers/shallow-hooks");
  return shallowHooks();
});
type HookValue = string | boolean | number | object | null | undefined;
type SubviewApi = NonNullable<ReturnType<typeof useSettingsSubview>>;
type Subview = Parameters<SubviewApi["open"]>[0];
const mocks = vi.hoisted(() => ({
  values: [] as HookValue[],
  cursor: 0,
  mutate: vi.fn<(input: UpdateSettings) => Promise<void>>(),
  settingsRendering: false,
  nextFieldId: 0,
  addToolchain: vi.fn<(row: RuntimeToolchain & { runtimeId: string }) => Promise<void>>(),
  updateToolchain:
    vi.fn<(row: RuntimeToolchain & { runtimeId: string; fromVersion: string }) => Promise<void>>(),
  removeToolchain: vi.fn<(row: RuntimeToolchain & { runtimeId: string }) => Promise<void>>(),
  open: vi.fn<SubviewApi["open"]>(),
  push: vi.fn<SubviewApi["push"]>(),
  pop: vi.fn<SubviewApi["pop"]>(),
  updateHeader: vi.fn<SubviewApi["updateHeader"]>(),
  stack: [] as (Subview & { id: number })[],
  nextEntryId: 0,
  subview: null as SubviewApi | null,
  setEnvVar: vi.fn<() => Promise<{ env: RuntimeSettingsRow["env"] }>>(),
  deleteEnvVar: vi.fn<(input: { runtimeId: string; key: string }) => Promise<void>>(),
  invalidateOpencodeProviders: vi.fn<(input: { runtimeId: string }) => Promise<void>>(),
  opencodeAuthContent: null as { providers: string[]; parseError: null } | null,
  onSubscribe: undefined as ((subscribe: (notify: () => void) => () => void) => void) | undefined,
  liveRows: undefined as RuntimeSettingsRow[] | undefined,
  submission: undefined as Promise<void> | undefined,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: HookValue | (() => HookValue)) => {
    if (mocks.settingsRendering) return settingsHarness.hooks.useState(initial);
    const index = mocks.cursor++;
    const values = mocks.values;
    if (!(index in values))
      values[index] = typeof initial === "function" ? (initial as () => HookValue)() : initial;
    return [
      values[index],
      (next: HookValue | ((current: HookValue) => HookValue)) => {
        values[index] =
          typeof next === "function"
            ? (next as (current: HookValue) => HookValue)(values[index])
            : next;
      },
    ];
  },
  useRef: <T>(current: T): { current: T } => {
    if (mocks.settingsRendering) return settingsHarness.hooks.useRef(current);
    const index = mocks.cursor++;
    if (!(index in mocks.values)) mocks.values[index] = { current };
    return mocks.values[index] as { current: T };
  },
  useCallback: <T>(fn: T) => fn,
  useSyncExternalStore: <T>(
    subscribe: (notify: () => void) => () => void,
    getSnapshot: () => T,
  ) => {
    if (mocks.settingsRendering) return getSnapshot();
    mocks.onSubscribe?.(subscribe);
    return getSnapshot();
  },
  useContext: () =>
    mocks.subview ?? {
      entryId: mocks.stack.at(-1)?.id,
      open: mocks.open,
      push: mocks.push,
      pop: mocks.pop,
      close: vi.fn(),
      updateHeader: mocks.updateHeader,
    },
  useMemo: <T>(build: () => T, deps: readonly HookValue[]) =>
    mocks.settingsRendering ? settingsHarness.hooks.useMemo(build, deps) : build(),
  useEffect: (effect: () => void, deps?: readonly HookValue[]) => {
    if (mocks.settingsRendering) settingsHarness.hooks.useEffect(effect, deps);
    else effect();
  },
  useId: () =>
    mocks.settingsRendering
      ? settingsHarness.hooks.useMemo(() => `runtime-field-${mocks.nextFieldId++}`, [])
      : "runtime-field",
}));
const settingsQueryClient = new QueryClient();
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => settingsQueryClient,
}));
vi.mock("@/hooks/use-debounced-value", () => ({
  useDebouncedValue: (value: string) => value,
}));
vi.mock("@/hooks/use-editor-submission", () => ({
  useEditorSubmission: () => ({
    changed: () => undefined,
    submit: <T>(write: () => Promise<T>) => {
      mocks.submission = Promise.resolve(write()).then(() => undefined);
    },
    matches: () => true,
    asyncProps: { "data-async": "idle" },
  }),
}));
vi.mock("@/lib/sealed-secret", async (original) => {
  const actual = await original<typeof import("@/lib/sealed-secret")>();
  const { TEST_SEALED_ENVELOPE } = await import("../fixtures/sealed-envelope");
  return {
    ...actual,
    sealSecret: vi.fn(actual.sealSecret).mockResolvedValue(TEST_SEALED_ENVELOPE),
  };
});
vi.mock("@/components/providers", () => ({
  usePublicOrigin: () => "https://unc.example.test",
  trpc: {
    useUtils: () => ({
      runtime: {
        invalidate: () => Promise.resolve(),
        listDedicatedToMe: { getData: () => mocks.liveRows },
        listForAccount: { getData: () => mocks.liveRows },
        opencodeProviders: { invalidate: mocks.invalidateOpencodeProviders },
        envSealingKey: {
          fetch: () =>
            Promise.resolve({
              accountId: "account",
              kid: "11111111-1111-4111-8111-111111111111",
              publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            }),
        },
      },
    }),
    account: { kbsStatus: { useQuery: () => ({ data: { pending: false } }) } },
    member: { list: { useQuery: () => ({ data: [], isLoading: false }) } },
    runtime: {
      create: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      updateSettings: { useMutation: () => ({ mutateAsync: mocks.mutate, isPending: false }) },
      delete: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      setEnvVar: { useMutation: () => ({ mutateAsync: mocks.setEnvVar }) },
      deleteEnvVar: { useMutation: () => ({ mutateAsync: mocks.deleteEnvVar }) },
      opencodeProviders: {
        useQuery: () => ({
          data: { providers: [], authContent: mocks.opencodeAuthContent, login: null },
          isPending: false,
        }),
      },
      opencodeLogout: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      listDedicatedToMe: {
        _def: () => ({ path: ["runtime", "listDedicatedToMe"] }),
        useQuery: () => ({ data: mocks.liveRows }),
      },
      listForAccount: {
        _def: () => ({ path: ["runtime", "listForAccount"] }),
        useQuery: () => ({ data: mocks.liveRows }),
      },
      addToolchain: { useMutation: () => ({ mutateAsync: mocks.addToolchain }) },
      updateToolchain: { useMutation: () => ({ mutateAsync: mocks.updateToolchain }) },
      removeToolchain: { useMutation: () => ({ mutateAsync: mocks.removeToolchain }) },
      searchToolchainRegistry: {
        useQuery: () => ({
          data: [{ name: "jq", backend: "aqua:jqlang/jq", description: "JSON processor" }],
        }),
      },
    },
  },
}));

interface ControlProps {
  children?: ReactNode;
  id?: string;
  readOnly?: boolean;
  value?: string | SubviewApi;
  entry?: Subview & { id: number };
  active?: boolean;
  hidden?: boolean;
  action?: ReactNode;
  description?: ReactNode;
  "data-testid"?: string;
  submitTestId?: string;
  onCancel?: () => void;
  open?: boolean;
  title?: string;
  href?: string;
  onValueChange?: (value: string) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
  onChange?: (event: { target: { value: string } }) => void;
  "aria-label"?: string;
  disabled?: boolean;
  role?: string;
  "aria-invalid"?: boolean;
  onSave?: () => void;
  onKeyDown?: (event: {
    key: string;
    preventDefault: () => void;
    stopPropagation: () => void;
  }) => void;
  onInput?: (event: { currentTarget: { value: string; validity: { badInput: boolean } } }) => void;
  onClick?: (event?: { target?: EventTarget | null; preventDefault?: () => void }) => void;
  ref?: { current: object | null };
  className?: string;
  inert?: boolean;
}
function elements(node: ReactNode): ReactElement<ControlProps>[] {
  if (!isValidElement<ControlProps>(node)) return [];
  const { children, action, description } = node.props;
  return [node, ...Children.toArray([children, action, description]).flatMap(elements)];
}
interface NameFieldProps {
  value: string;
  disabled?: boolean;
  onChange?: (value: string) => void;
}
function nameField(nodes: readonly ReactElement<ControlProps>[]): ReactElement<NameFieldProps> {
  const node: ReactNode = nodes.find((n) => n.props["data-testid"] === "runtime-settings-name");
  if (!isValidElement<NameFieldProps>(node)) throw new Error("Runtime name field missing");
  return node;
}
function runtimeSettingsView(accountId?: string) {
  mocks.settingsRendering = true;
  vi.useFakeTimers();
  const row = {
    id: "runtime",
    name: "Build runner",
    kind: "shared",
    assignee: null,
    permissions: { manage: true, admin: true },
    maxAgents: 1,
    agentIdleTimeoutSeconds: 120,
  } as const;
  const parent = settingsHarness.mount();
  const onSaved = vi.fn(() => Promise.resolve());
  const view = () =>
    parent(() => RuntimeSettingsForm({ row, showAssignee: true, accountId, onSaved }));
  return {
    onSaved,
    view,
    field: (id: string) => {
      const frame = settingsHarness.mount();
      const nodes = () => {
        const child = must(
          jsxNodes<ControlProps>(view()).find(
            ({ type, props }) => type === InlineEdit && props["data-testid"] === id,
          ),
          id,
        );
        return jsxNodes<ControlProps>(frame(() => callChild(child)));
      };
      const field = () =>
        must(
          nodes().find(({ type }) => type === "input"),
          id,
        ).props;
      return {
        field,
        check: () => nodes().find(({ type }) => type === InlineSaveCheck)?.props,
        alert: () => nodes().find(({ props }) => props.role === "alert")?.props.children,
        fill: (value: string) => field().onChange?.({ target: { value } }),
        press: (key: string) =>
          field().onKeyDown?.({ key, preventDefault: vi.fn(), stopPropagation: vi.fn() }),
      };
    },
  };
}

beforeEach(() => {
  mocks.values = [];
  mocks.cursor = 0;
  mocks.mutate.mockReset().mockResolvedValue(undefined);
  mocks.addToolchain.mockReset();
  mocks.updateToolchain.mockReset();
  mocks.removeToolchain.mockReset();
  mocks.stack = [];
  mocks.nextEntryId = 0;
  mocks.subview = null;
  mocks.setEnvVar.mockReset();
  mocks.deleteEnvVar.mockReset().mockResolvedValue(undefined);
  mocks.invalidateOpencodeProviders.mockReset().mockResolvedValue(undefined);
  mocks.opencodeAuthContent = null;
  mocks.open.mockReset().mockImplementation((view) => {
    const id = ++mocks.nextEntryId;
    mocks.stack = [{ ...view, id }];
    return id;
  });
  mocks.push.mockReset().mockImplementation((view) => {
    const id = ++mocks.nextEntryId;
    mocks.stack.push({ ...view, id });
    return id;
  });
  mocks.pop.mockReset().mockImplementation((id) => {
    if (id === undefined || mocks.stack.at(-1)?.id === id) mocks.stack.pop();
  });
  mocks.updateHeader.mockReset().mockImplementation((header) => {
    const view = mocks.stack.at(-1);
    if (view) Object.assign(view, header);
  });
  mocks.onSubscribe = undefined;
  mocks.liveRows = undefined;
  mocks.submission = undefined;
});

afterEach(() => {
  settingsHarness.dispose();
  mocks.settingsRendering = false;
  settingsQueryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows toolchain and assignee controls only for settings creation", () => {
  const onboarding = elements(
    RuntimeCreateForm({
      accountId: "account",
      onboarding: () => ({ revision: 1 }),
      cancelLabel: "Skip",
    }),
  );
  expect(
    onboarding.some((element) => element.props["data-testid"] === "settings-runtime-name"),
  ).toBe(true);
  expect(
    onboarding.some((element) => element.props["data-testid"] === "settings-runtime-dedicated-to"),
  ).toBe(false);
  expect(onboarding.some((element) => element.type === RuntimeToolchainsSection)).toBe(false);

  mocks.cursor = 0;
  const settings = elements(RuntimeCreateForm({ accountId: "account" }));
  expect(
    settings.some((element) => element.props["data-testid"] === "settings-runtime-dedicated-to"),
  ).toBe(true);
  expect(settings.some((element) => element.type === RuntimeToolchainsSection)).toBe(true);
});

describe("runtime settings", () => {
  it.each([
    ["runtime-settings-name", "  Mac mini  ", { name: "Mac mini" }],
    ["runtime-settings-max-agents", "5", { maxAgents: 5 }],
    ["runtime-settings-max-agents", "", { maxAgents: null }],
    ["runtime-settings-idle-timeout", "3.5", { agentIdleTimeoutSeconds: 210 }],
  ] as const)("saves %s %j as a sparse patch", async (id, raw, patch) => {
    const view = runtimeSettingsView("account");
    const field = view.field(id);
    expect(field.check()).toBeUndefined();
    expect(
      elements(view.view()).some(({ props }) => props.submitTestId === "runtime-settings-save"),
    ).toBe(false);
    field.fill(raw);
    expect(field.check()?.disabled).toBe(false);
    expect(mocks.mutate).not.toHaveBeenCalled();
    if (id === "runtime-settings-idle-timeout") {
      must(field.check()?.onSave, "inline check")();
    } else field.press("Enter");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith({ runtimeId: "runtime", ...patch });
    expect(view.onSaved).toHaveBeenCalledOnce();
    expect(field.check()).toBeUndefined();
  });

  it.each([
    ["runtime-settings-name", "", "Enter a name"],
    ["runtime-settings-name", "   ", "Enter a name"],
    ["runtime-settings-name", "x".repeat(65), "Enter a name"],
    ["runtime-settings-max-agents", "e", "Enter a whole number"],
    ["runtime-settings-max-agents", "-", "Enter a whole number"],
    ["runtime-settings-max-agents", "1.5", "Enter a whole number"],
    ["runtime-settings-max-agents", "129", "Enter a whole number"],
    ["runtime-settings-idle-timeout", "", "Enter 0.5–1440 minutes"],
    ["runtime-settings-idle-timeout", "0.49", "Enter 0.5–1440 minutes"],
    ["runtime-settings-idle-timeout", "2.001", "Enter 0.5–1440 minutes"],
    ["runtime-settings-idle-timeout", "1441", "Enter 0.5–1440 minutes"],
  ] as const)("refuses invalid %s draft %j", (id, raw, error) => {
    const view = runtimeSettingsView();
    const field = view.field(id);
    field.fill(raw);
    expect(field.alert()).toContain(error);
    expect(field.field()["aria-invalid"]).toBe(true);
    expect(field.check()?.disabled).toBe(true);
    field.press("Enter");
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(view.onSaved).not.toHaveBeenCalled();
    expect(field.field().value).toBe(raw);
  });

  it("restores the persisted name on Escape", () => {
    const field = runtimeSettingsView().field("runtime-settings-name");
    field.fill("Draft");
    expect(field.field().value).toBe("Draft");
    field.press("Escape");
    expect(field.field().value).toBe("Build runner");
    expect(field.check()).toBeUndefined();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });
});
describe("runtime Toolchains settings", () => {
  const selected = { tool: "jq", version: "1.7.1" };
  const row: RuntimeSettingsRow = {
    id: "runtime",
    name: "Build runner",
    kind: "shared",
    assignee: null,
    accountId: "account",
    accountSlug: "acme",
    permissions: { manage: true, admin: true },
    agentIdleTimeoutSeconds: 120,
    opencodeAuthAdvertised: false,
    status: "connected",
    socketConnected: true,
    availableAdapters: [],
    runningAgentCount: 0,
    maxAgents: null,
    cpuCores: null,
    totalRamBytes: null,
    connectedAt: null,
    supportsOpencodeAuth: false,
    toolchains: [selected],
    supportsToolchains: true,
    toolchainsCapabilityKnown: true,
    confidential: false,
    env: [],
  };
  function mount(render: () => ReactNode) {
    const values: HookValue[] = [];
    return () => {
      mocks.values = values;
      mocks.cursor = 0;
      return elements(render());
    };
  }
  function subtree(node: ReactNode) {
    if (!isValidElement<ControlProps>(node) || typeof node.type !== "function")
      throw new Error("Expected a settings component");
    const component = node.type as (props: ControlProps) => ReactNode;
    return mount(() => component(node.props));
  }
  function control(nodes: ReturnType<typeof elements>, id: string) {
    return nodes.find(({ props }) => props["data-testid"] === id || props.submitTestId === id);
  }
  function text(node: ReactNode): string {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return Children.toArray(node).map(text).join("");
    return isValidElement<ControlProps>(node) ? text(node.props.children) : "";
  }
  function opened() {
    const view = mocks.stack.at(-1);
    if (!view) throw new Error("Expected an open settings subview");
    return view;
  }
  function activateDetail(input: RuntimeSettingsRow, onInvalidate = () => Promise.resolve()) {
    const main = mount(() =>
      RuntimesSettingsTable({
        description: "Runtimes",
        rows: [input],
        isLoading: false,
        canCreate: true,
        accountId: "account",
        createDialogTitle: "Add runtime",
        onInvalidate,
        testIds: {
          addButton: "add-runtime",
          row: (id) => id,
          dialog: "runtime-dialog",
          deleteButton: (id) => `delete-${id}`,
        },
      }),
    )();
    expect(control(main, input.id)).toBeDefined();
    vi.stubGlobal("Element", EventTarget);
    try {
      control(main, input.id)?.props.onClick?.({ target: null });
    } finally {
      vi.unstubAllGlobals();
    }
    return main;
  }
  function openDetail(input: RuntimeSettingsRow, onInvalidate?: () => Promise<void>) {
    const main = activateDetail(input, onInvalidate);
    return { main, detail: subtree(opened().content) };
  }
  function sectionOf(detail: ReturnType<typeof elements>) {
    const component = detail.find(({ type }) => type === RuntimeToolchainsSection);
    if (!component) throw new Error("Toolchains section missing");
    return subtree(component);
  }
  it("opens Add, saves an exact row, invalidates, and returns to the current table", async () => {
    const input = { ...row, toolchains: [] };
    mocks.liveRows = [input];
    mocks.addToolchain.mockImplementation((next) => {
      mocks.liveRows = [{ ...input, toolchains: [{ tool: next.tool, version: next.version }] }];
      return Promise.resolve();
    });
    const invalidate = vi.fn(() => Promise.resolve());
    const { detail } = openDetail(input, invalidate);
    const section = sectionOf(detail())();
    expect(text(section[0]?.props.description)).toContain(
      "Tools installed with mise for every agent on this runtime.",
    );
    expect(text(section[0]?.props.description)).toContain("Applied on next restart.");
    expect(text(section[0]?.props.description)).toContain(
      "precedence; commands the image provides outside mise, such as agent CLIs, keep their version.",
    );
    expect(elements(section[0]?.props.description).find(({ type }) => type === "br")).toBeDefined();
    expect(text(section[0]?.props.children)).toContain("No toolchains.");

    const add = control(section, "runtime-toolchain-add");
    expect(add?.props.disabled).toBe(false);
    add?.props.onClick?.();
    expect(opened()).toMatchObject({ title: "Add toolchain", subtitle: input.name });
    const form = subtree(opened().content);
    let controls = form();
    expect(control(controls, "runtime-toolchain-form")).toBeDefined();
    expect(control(controls, "runtime-toolchain-tool")).toBeDefined();
    expect(control(controls, "runtime-toolchain-save")?.props.disabled).toBe(true);
    expect(
      controls.find(({ type, props }) => type === "a" && text(props.children) === "Find versions")
        ?.props.href,
    ).toBe("https://mise.jdx.dev/registry.html#tools");
    expect(controls.some(({ props }) => props.role === "alert")).toBe(false);
    controls.find(({ type }) => type === Combobox)?.props.onValueChange?.("jq");
    controls = form();
    expect(
      controls.find(({ type, props }) => type === "a" && text(props.children) === "Find versions")
        ?.props.href,
    ).toBe("https://github.com/jqlang/jq/releases");
    control(controls, "runtime-toolchain-version")?.props.onChange?.({
      target: { value: "latest" },
    });
    controls = form();
    expect(text(controls.find(({ props }) => props.role === "alert")?.props.children)).toBe(
      "Use an exact version like 22.11.0",
    );
    expect(control(controls, "runtime-toolchain-save")?.props.disabled).toBe(true);
    control(controls, "runtime-toolchain-form")?.props.onSubmit?.({ preventDefault: vi.fn() });
    expect(mocks.addToolchain).not.toHaveBeenCalled();

    control(controls, "runtime-toolchain-version")?.props.onChange?.({
      target: { value: selected.version },
    });
    controls = form();
    expect(control(controls, "runtime-toolchain-save")?.props.disabled).toBe(false);
    control(controls, "runtime-toolchain-form")?.props.onSubmit?.({ preventDefault: vi.fn() });
    await mocks.submission;
    expect(mocks.addToolchain).toHaveBeenCalledExactlyOnceWith({ runtimeId: row.id, ...selected });
    expect(invalidate).toHaveBeenCalledOnce();
    expect(opened().title).toBe(row.name);
    expect(
      control(sectionOf(subtree(opened().content)())(), "runtime-toolchain-row-jq@1.7.1"),
    ).toBeDefined();
  });

  it("offers Edit with an immutable tool and Delete behind an exact confirmation", async () => {
    const { detail } = openDetail(row);
    const section = sectionOf(detail());
    let view = section();
    expect(view.find(({ props }) => props["aria-label"] === "Actions for jq@1.7.1")).toBeDefined();
    function menu(label: string) {
      return view.find(
        ({ type, props }) => type === DropdownMenuItem && text(props.children) === label,
      );
    }
    expect(menu("Edit")).toBeDefined();
    expect(menu("Delete")).toBeDefined();
    menu("Edit")?.props.onClick?.();
    expect(opened()).toMatchObject({ title: "Edit toolchain", subtitle: row.name });
    const form = subtree(opened().content);
    let edit = form();
    const tool = control(edit, "runtime-toolchain-tool");
    expect(tool?.type).toBe("span");
    expect(text(tool?.props.children)).toBe("jq");
    expect(edit.find(({ type }) => type === Combobox)).toBeUndefined();
    expect(control(edit, "runtime-toolchain-version")?.type).toBe(Input);
    expect(edit.find(({ type }) => type === SettingsFormActions)?.props.disabled).toBe(true);
    control(edit, "runtime-toolchain-version")?.props.onChange?.({ target: { value: "1.8.0" } });
    edit = form();
    expect(control(edit, "runtime-toolchain-save")?.props.disabled).toBe(false);
    control(edit, "runtime-toolchain-form")?.props.onSubmit?.({ preventDefault: vi.fn() });
    await mocks.submission;
    expect(mocks.updateToolchain).toHaveBeenCalledExactlyOnceWith({
      runtimeId: row.id,
      tool: selected.tool,
      version: "1.8.0",
      fromVersion: selected.version,
    });

    expect(view.find(({ type }) => type === AlertDialog)?.props.open).toBe(false);
    menu("Delete")?.props.onClick?.();
    view = section();
    expect(view.find(({ type }) => type === AlertDialog)?.props.open).toBe(true);
    expect(text(view.find(({ type }) => type === AlertDialogTitle)?.props.children)).toBe(
      "Delete toolchain jq@1.7.1?",
    );
    expect(mocks.removeToolchain).not.toHaveBeenCalled();
    view
      .find(({ type }) => type === AlertDialogAction)
      ?.props.onClick?.({ preventDefault: vi.fn() });
    expect(mocks.removeToolchain).toHaveBeenCalledExactlyOnceWith({
      runtimeId: row.id,
      ...selected,
    });
  });

  it("renders read-only and capped selections without exposing unusable controls", () => {
    const renderSection = (toolchains: RuntimeToolchain[], canManage: boolean) =>
      mount(() =>
        RuntimeToolchainsSection({ toolchains, canManage, onEdit: vi.fn(), onRemove: vi.fn() }),
      )();
    const readonlyView = renderSection([selected], false);
    expect(control(readonlyView, "runtime-toolchain-row-jq@1.7.1")).toBeDefined();
    expect(control(readonlyView, "runtime-toolchain-add")).toBeUndefined();
    expect(readonlyView.some(({ props }) => props["aria-label"] === "Actions for jq@1.7.1")).toBe(
      false,
    );
    const capped = renderSection(
      Array.from({ length: 50 }, (_, index) => ({
        tool: "jq",
        version: `1.0.${String(index)}`,
      })),
      true,
    );
    expect(control(capped, "runtime-toolchain-add")?.props.disabled).toBe(true);
    expect(capped.some(({ props }) => props.title?.includes("at most 50"))).toBe(true);
  });

  it.each([
    { known: false, supported: false, notice: false },
    { known: true, supported: false, notice: true },
    { known: true, supported: true, notice: false },
  ])(
    "shows an update notice only after an unsupported handshake ($known/$supported)",
    ({ known, supported, notice }) => {
      const { detail } = openDetail({
        ...row,
        toolchainsCapabilityKnown: known,
        supportsToolchains: supported,
      });
      expect(Boolean(control(sectionOf(detail())(), "runtime-toolchains-update-notice"))).toBe(
        notice,
      );
    },
  );

  it("drops the table and detail Preparing indicators at the deadline without new data", () => {
    vi.useFakeTimers();
    try {
      const until = Date.now() + 60_000;
      const preparing = openDetail({
        ...row,
        toolchainsStatus: "preparing",
        toolchainsPreparingUntil: new Date(until).toISOString(),
      });
      const clock = vi.fn();
      // Walk only the status component. The other table cells are unrelated controls.
      const chipNode = preparing.main.find(
        ({ type }) => typeof type === "function" && type.name === "RuntimeStatusChip",
      );
      const renderChip = subtree(chipNode);
      mocks.onSubscribe = (subscribe) => {
        subscribe(clock);
      };
      expect(text(renderChip()[0])).toBe("Preparing toolchains");
      mocks.onSubscribe = undefined;
      preparing.detail();
      expect(text(opened().subtitle)).toBe("Preparing toolchains");
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(60_000);
      expect(clock).toHaveBeenCalledOnce();
      expect(text(renderChip()[0])).toBe("Live");
      preparing.detail();
      expect(text(opened().subtitle)).toBe("Live");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["connected", "disconnected"])(
    "shows disconnected with no socket even if the row says %s",
    (status) => {
      const disconnected = openDetail({
        ...row,
        socketConnected: false,
        status,
        toolchainsStatus: "preparing",
        toolchainsPreparingUntil: new Date(Date.now() + 60_000).toISOString(),
      });
      const chip = disconnected.main.find(
        ({ type }) => typeof type === "function" && type.name === "RuntimeStatusChip",
      );
      expect(text(subtree(chip)()[0])).toBe("disconnected");
      disconnected.detail();
      expect(text(opened().subtitle)).toBe("disconnected");
    },
  );

  function mountShell() {
    return mount(() =>
      SettingsModalShell({
        open: true,
        onOpenChange: vi.fn(),
        title: "Account",
        tabs: [],
        tab: "runtimes",
        onTabChange: vi.fn(),
        children: null,
      }),
    );
  }
  function readApi(nodes: ReturnType<typeof elements>): SubviewApi {
    const api = nodes.find(({ props }) => typeof props.value === "object" && "push" in props.value)
      ?.props.value;
    if (typeof api !== "object") throw new Error("Settings stack API missing");
    return api;
  }
  function activeEntry(nodes: ReturnType<typeof elements>) {
    return nodes.find(({ props }) => props.active === true && props.entry);
  }

  it("keeps lower settings entries mounted and hidden until popped", () => {
    const renderShell = mountShell();
    const detail = createElement("input", { defaultValue: "retained draft" });
    readApi(renderShell()).open({ title: "Runtime", content: detail });
    const root = renderShell();
    const lower = root.find(({ props }) => props.entry?.content === detail);
    const onBack = vi.fn(() => {
      readApi(renderShell()).pop();
    });
    readApi(root).push({ title: "Add toolchain", content: createElement("input"), onBack });
    const nested = renderShell();
    const hidden = nested.find(({ props }) => props.entry?.content === detail);
    expect(hidden?.key).toBe(lower?.key);
    expect(hidden?.props.active).toBe(false);
    expect(subtree(hidden)()[0]?.props.hidden).toBe(true);
    expect(nested.find(({ props }) => props.entry?.title === "Add toolchain")?.props.active).toBe(
      true,
    );
    control(nested, "settings-modal-back")?.props.onClick?.();
    expect(onBack).toHaveBeenCalledOnce();
    const resumed = renderShell().find(({ props }) => props.entry?.content === detail);
    expect(resumed?.key).toBe(lower?.key);
    expect(resumed?.props.active).toBe(true);
  });

  it("ignores close and pop from a hidden or replaced entry", () => {
    const shell = mountShell();
    const api = readApi(shell());
    const content = createElement("input");
    const detail = api.open({ title: "Runtime", content });
    const toolchain = api.push({ title: "Toolchain", content });

    api.close(detail);
    api.pop(detail);
    expect(activeEntry(shell())?.props.entry?.id).toBe(toolchain);

    api.pop(toolchain);
    expect(activeEntry(shell())?.props.entry?.id).toBe(detail);
    const next = api.open({ title: "Another runtime", content });
    api.close(detail);
    api.pop(detail);
    expect(activeEntry(shell())?.props.entry?.id).toBe(next);

    api.close(next);
    expect(activeEntry(shell())).toBeUndefined();
  });

  /** Just enough of an element for the shell's focus return (`focusedOpener`, `canTakeFocus`). */
  class FakeElement {
    readonly focus = vi.fn<(options?: FocusOptions) => void>();
    readonly querySelector = vi.fn<(selector: string) => FakeElement | null>(() => null);
    isConnected = true;
    disabled = false;
    /** The nearest `[inert], [hidden]` ancestor. */
    coveredBy: FakeElement | null = null;
    constructor(
      readonly id = "",
      private readonly attributes: Readonly<Record<string, string>> = {},
      private readonly menu: FakeElement | null = null,
    ) {}
    closest(selector: string) {
      if (selector === '[role="menu"]') return this.menu;
      return selector === "[inert], [hidden]" ? this.coveredBy : null;
    }
    matches(selector: string) {
      return selector === ":disabled" && this.disabled;
    }
    getAttribute(name: string) {
      return this.attributes[name] ?? null;
    }
  }
  function stubDocument(triggers: readonly FakeElement[] = []) {
    const body = new FakeElement();
    const dom = {
      body,
      activeElement: body,
      querySelectorAll: vi.fn((selector: string) =>
        selector === "[aria-controls]" ? [...triggers] : [],
      ),
    };
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("document", dom);
    return dom;
  }
  /** The shell on `shallowHooks`, whose effects commit after each frame and re-run only when
   *  their deps change. A shallow frame attaches no refs, so each frame hands the rendered
   *  Back and content pane their fakes, read by the next frame's effect as a committed ref
   *  would be. The frame that first shows Back therefore has no Back to focus yet. */
  function focusShell() {
    mocks.settingsRendering = true;
    const frame = settingsHarness.mount();
    const panels = createElement("section", { "data-testid": "settings-panels" });
    const back = new FakeElement();
    const panel = new FakeElement();
    const pane = new FakeElement();
    pane.querySelector.mockImplementation((selector) =>
      selector === '[role="tabpanel"]:not([hidden])' ? panel : null,
    );
    function attach(node: ReactElement<ControlProps> | undefined, element: FakeElement) {
      if (node?.props.ref) node.props.ref.current = element;
    }
    function render() {
      const nodes = elements(
        frame(() =>
          SettingsModalShell({
            open: true,
            onOpenChange: vi.fn(),
            title: "Account",
            tabs: [],
            tab: "runtimes",
            onTabChange: vi.fn(),
            children: panels,
          }),
        ),
      );
      attach(control(nodes, "settings-modal-back"), back);
      attach(
        nodes.find(({ props }) => props.className?.includes("@container/settings")),
        pane,
      );
      return nodes;
    }
    /** The tab panels' wrapper as markup, where an unset `inert` is no attribute at all. */
    function covered() {
      const wrapper = render().find(({ props }) => props.children === panels);
      return renderToStaticMarkup(must(wrapper, "Tab panels wrapper"));
    }
    return { api: readApi(render()), render, covered, back, panel, pane };
  }

  it("makes the covered tab panels inert only while an isolating stack is open", () => {
    const shell = focusShell();
    const content = createElement("input");
    expect(shell.covered()).toContain('<section data-testid="settings-panels"></section>');
    expect(shell.covered()).not.toContain("inert");
    shell.api.open({ title: "Runtime", content, isolateCovered: true });
    expect(shell.covered()).toContain(' inert=""');
    shell.api.close();
    expect(shell.covered()).not.toContain("inert");

    shell.api.open({ title: "Runtime", content });
    expect(shell.covered()).not.toContain("inert");
    shell.api.close();
    expect(shell.covered()).not.toContain("inert");
  });

  it("carries isolation from the bottom entry into a pushed entry", () => {
    const shell = focusShell();
    const content = createElement("input");
    shell.api.open({ title: "Runtime", content, isolateCovered: true });
    const toolchain = shell.api.push({ title: "Toolchain", content });
    expect(activeEntry(shell.render())?.props.entry).toMatchObject({
      id: toolchain,
      isolateCovered: true,
    });
    expect(shell.covered()).toContain(' inert=""');

    shell.api.close();
    shell.api.open({ title: "Runtime", content });
    const plain = shell.api.push({ title: "Toolchain", content });
    const entry = activeEntry(shell.render())?.props.entry;
    expect(entry?.id).toBe(plain);
    expect(entry?.isolateCovered).toBeUndefined();
    expect(shell.covered()).not.toContain("inert");
  });

  it("returns focus to each isolating entry's opener as it leaves", () => {
    const dom = stubDocument();
    const shell = focusShell();
    const content = createElement("input");
    const list = new FakeElement();
    const detail = new FakeElement();
    dom.activeElement = list;
    shell.api.open({ title: "Runtime", content, isolateCovered: true });
    shell.render();
    dom.activeElement = detail;
    shell.api.push({ title: "Toolchain", content });
    shell.render();
    // Entering an entry still focuses Back.
    expect(shell.back.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });

    shell.api.pop();
    shell.render();
    expect(detail.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(list.focus).not.toHaveBeenCalled();
    expect(shell.back.focus).toHaveBeenCalledOnce();

    shell.api.close();
    shell.render();
    expect(list.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(detail.focus).toHaveBeenCalledOnce();
    expect(shell.back.focus).toHaveBeenCalledOnce();
    expect(shell.panel.focus).not.toHaveBeenCalled();
  });

  it("returns focus from a menu item to the trigger that controls its menu", () => {
    const menu = new FakeElement("m1");
    const other = new FakeElement("", { "aria-controls": "m0" });
    const trigger = new FakeElement("", { "aria-controls": "m1" });
    const item = new FakeElement("", {}, menu);
    const dom = stubDocument([other, trigger]);
    const shell = focusShell();
    dom.activeElement = item;
    shell.api.open({ title: "Runtime", content: createElement("input"), isolateCovered: true });
    shell.render();
    shell.api.close();
    shell.render();
    expect(dom.querySelectorAll).toHaveBeenCalledWith("[aria-controls]");
    expect(trigger.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(item.focus).not.toHaveBeenCalled();
    expect(other.focus).not.toHaveBeenCalled();
  });

  it.each([
    [
      "disconnected",
      (element: FakeElement) => {
        element.isConnected = false;
      },
    ],
    [
      "disabled",
      (element: FakeElement) => {
        element.disabled = true;
      },
    ],
    [
      "inside an inert or hidden subtree",
      (element: FakeElement) => {
        element.coveredBy = new FakeElement();
      },
    ],
  ] as const)(
    "falls back to Back, then the visible tab panel, when the opener is %s",
    (_, spoil) => {
      const dom = stubDocument();
      const shell = focusShell();
      const content = createElement("input");
      const list = new FakeElement();
      const detail = new FakeElement();
      dom.activeElement = list;
      shell.api.open({ title: "Runtime", content, isolateCovered: true });
      shell.render();
      dom.activeElement = detail;
      shell.api.push({ title: "Toolchain", content });
      shell.render();
      expect(shell.back.focus).toHaveBeenCalledOnce();
      spoil(list);
      spoil(detail);

      shell.api.pop();
      shell.render();
      expect(detail.focus).not.toHaveBeenCalled();
      expect(shell.back.focus).toHaveBeenCalledTimes(2);
      expect(shell.back.focus).toHaveBeenLastCalledWith({ preventScroll: true });

      shell.api.close();
      shell.render();
      expect(list.focus).not.toHaveBeenCalled();
      expect(shell.back.focus).toHaveBeenCalledTimes(2);
      expect(shell.pane.querySelector).toHaveBeenCalledExactlyOnceWith(
        '[role="tabpanel"]:not([hidden])',
      );
      expect(shell.panel.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    },
  );

  it("never returns focus to an opener when the stack does not isolate", () => {
    const dom = stubDocument();
    const shell = focusShell();
    const content = createElement("input");
    const list = new FakeElement();
    const detail = new FakeElement();
    dom.activeElement = list;
    shell.api.open({ title: "Runtime", content });
    shell.render();
    dom.activeElement = detail;
    shell.api.push({ title: "Toolchain", content });
    shell.render();
    shell.api.pop();
    shell.render();
    // Back on every change of the active entry, as before isolation existed.
    expect(shell.back.focus).toHaveBeenCalledTimes(2);
    shell.api.close();
    shell.render();
    expect(shell.back.focus).toHaveBeenCalledTimes(2);
    expect(detail.focus).not.toHaveBeenCalled();
    expect(list.focus).not.toHaveBeenCalled();
    expect(shell.pane.querySelector).not.toHaveBeenCalled();
    expect(shell.panel.focus).not.toHaveBeenCalled();
  });

  it("moves no focus for a pop or close fenced to a covered entry", () => {
    const dom = stubDocument();
    const shell = focusShell();
    const content = createElement("input");
    const list = new FakeElement();
    const detail = new FakeElement();
    dom.activeElement = list;
    const runtime = shell.api.open({ title: "Runtime", content, isolateCovered: true });
    shell.render();
    dom.activeElement = detail;
    const toolchain = shell.api.push({ title: "Toolchain", content });
    shell.render();

    shell.api.pop(runtime);
    shell.api.close(runtime);
    expect(activeEntry(shell.render())?.props.entry?.id).toBe(toolchain);
    expect(shell.covered()).toContain(' inert=""');
    expect(shell.back.focus).toHaveBeenCalledOnce();
    // A refused dismissal leaves no return target behind for the next change to use.
    const next = shell.api.open({ title: "Other runtime", content, isolateCovered: true });
    expect(activeEntry(shell.render())?.props.entry?.id).toBe(next);
    expect(shell.back.focus).toHaveBeenCalledTimes(2);
    expect(detail.focus).not.toHaveBeenCalled();
    expect(list.focus).not.toHaveBeenCalled();
    expect(shell.panel.focus).not.toHaveBeenCalled();
  });

  it("opens a write-only environment subview and keeps the detail mounted", async () => {
    mocks.setEnvVar.mockResolvedValue({ env: [] });
    const invalidate = vi.fn(() => Promise.resolve());
    const input = { ...row, env: [{ name: "TOKEN", last4: "old1" }] };
    const { detail } = openDetail(input, invalidate);
    const section = subtree(detail().find(({ type }) => type === RuntimeEnvironmentSection));
    expect(text(control(section(), "runtime-env-row-TOKEN"))).toContain("••••old1");
    const edit = section().find(
      ({ type, props }) => type === DropdownMenuItem && text(props.children) === "Edit",
    );
    edit?.props.onClick?.();
    expect(opened().title).toBe("Edit environment variable");
    const form = subtree(opened().content);
    form()
      .find(({ props }) => props.id === "runtime-env-value")
      ?.props.onChange?.({ target: { value: "next-value" } });
    control(form(), "runtime-env-form")?.props.onSubmit?.({ preventDefault: vi.fn() });
    await mocks.submission;
    expect(mocks.setEnvVar).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledOnce();
    expect(mocks.invalidateOpencodeProviders).toHaveBeenCalledExactlyOnceWith({
      runtimeId: input.id,
    });
    expect(opened().title).toBe(row.name);
  });

  it("unlocks the mounted OpenCode section after deleting OPENCODE_AUTH_CONTENT", async () => {
    const key = "OPENCODE_AUTH_CONTENT";
    const input = {
      ...row,
      opencodeAuthAdvertised: true,
      supportsOpencodeAuth: true,
      env: [{ name: key, last4: null }],
    };
    mocks.opencodeAuthContent = { providers: ["anthropic"], parseError: null };
    mocks.invalidateOpencodeProviders.mockImplementation(({ runtimeId }) => {
      if (runtimeId === input.id) mocks.opencodeAuthContent = null;
      return Promise.resolve();
    });
    const invalidate = vi.fn(() => Promise.resolve());
    const { detail } = openDetail(input, invalidate);
    const view = detail();
    const env = subtree(view.find(({ type }) => type === RuntimeEnvironmentSection));
    const opencode = subtree(view.find(({ type }) => type === RuntimeOpencodeAuthSection));
    expect(control(opencode(), "opencode-auth-content-notice")).toBeDefined();
    expect(control(opencode(), "runtime-opencode-add")?.props.disabled).toBe(true);

    env()
      .find(({ type, props }) => type === DropdownMenuItem && text(props.children) === "Delete")
      ?.props.onClick?.();
    env()
      .find(({ type }) => type === AlertDialogAction)
      ?.props.onClick?.({ preventDefault: vi.fn() });

    await vi.waitFor(() => {
      expect(mocks.deleteEnvVar).toHaveBeenCalledExactlyOnceWith({ runtimeId: input.id, key });
      expect(invalidate).toHaveBeenCalledOnce();
      expect(mocks.invalidateOpencodeProviders).toHaveBeenCalledExactlyOnceWith({
        runtimeId: input.id,
      });
      expect(control(opencode(), "opencode-auth-content-notice")).toBeUndefined();
      expect(control(opencode(), "runtime-opencode-add")?.props.disabled).toBe(false);
    });
  });

  it("shows Dedicated inventory to other members without sensitive sections or controls", () => {
    const input: RuntimeSettingsRow = {
      ...row,
      kind: "dedicated",
      assignee: { id: "alice", name: "Alice", email: "alice@test.local" },
      permissions: { manage: false, admin: false },
      opencodeAuthAdvertised: true,
      env: undefined,
      toolchains: undefined,
    };
    const { main, detail } = openDetail(input);
    expect(text(control(main, "org-runtime-assignee-runtime"))).toBe("Alice");
    expect(detail().find(({ type }) => type === RuntimeEnvironmentSection)).toBeUndefined();
    expect(detail().find(({ type }) => type === RuntimeToolchainsSection)).toBeUndefined();
    const settings = subtree(detail().find(({ type }) => type === RuntimeSettingsForm))();
    expect(control(settings, "runtime-settings-max-agents")?.props.disabled).toBe(true);
    expect(nameField(settings).props.disabled).toBe(true);
    expect(control(settings, "runtime-settings-save")).toBeUndefined();
    expect(control(subtree(opened().action)(), "delete-runtime")).toBeUndefined();
  });

  it("omits restricted redaction diagnostics without hiding host resources", () => {
    vi.useFakeTimers();
    try {
      const cellText = (
        props: Pick<
          RuntimeSettingsRow,
          "redactionNeedleCount" | "redactionNeedleBytes" | "redactionFull"
        >,
      ) => text(mount(() => RuntimeCapacityCell({ ...row, ...props }))()[0]);
      const inventory = cellText({});
      expect(inventory).toContain("Running agents / limit");
      expect(inventory).toContain("Memory:");
      expect(inventory).toContain("Disk:");
      expect(inventory).not.toContain("Redaction:");
      expect(
        cellText({ redactionNeedleCount: null, redactionNeedleBytes: null, redactionFull: null }),
      ).toContain("Redaction: Unavailable values / Unavailable bytes");
      expect(
        cellText({ redactionNeedleCount: 3, redactionNeedleBytes: 52, redactionFull: true }),
      ).toContain("Redaction: 3 values / 52 bytes (full)");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the last install error and stderr", () => {
    const failed = openDetail({
      ...row,
      confidential: true,
      toolchainsStatus: "failed",
      toolchainsFinishedAt: new Date("2026-11-20T10:00:00Z"),
      toolchainsError: "mise failed",
      toolchainsErrorTail: "Fetching jq\nconnection reset",
    });
    const nodes = sectionOf(failed.detail())();
    expect(text(control(nodes, "runtime-toolchains-confidential")?.props.children)).toContain(
      "not covered by attestation",
    );
    const banner = nodes.find(({ props }) => props.role === "alert");
    expect(text(banner?.props.children)).toContain("Toolchain install failed");
    expect(text(banner?.props.children)).toContain("mise failed");
    expect(elements(banner).find(({ type }) => type === "time")).toBeDefined();
    expect(text(elements(banner).find(({ type }) => type === "pre")?.props.children)).toBe(
      "Fetching jq\nconnection reset",
    );
  });
});

describe("runtime connect instructions", () => {
  it.each([false, true])("defaults to Compose and offers Install (settings=%s)", (settings) => {
    mocks.values = [];
    const props = {
      created: { id: "runtime-id", apiKey: "runtime-key", name: "runtime" },
      ...(settings ? { onDone: vi.fn() } : {}),
    };
    function panel() {
      mocks.cursor = 0;
      return RuntimeCreatedConnectPanel(props);
    }
    const initial = panel();
    const nodes = elements(initial);
    const choices = nodes.find((node) => node.type === ToggleGroup);
    expect(choices?.props).toMatchObject({ value: ["compose"] });
    expect(
      elements(choices)
        .slice(1)
        .map((node) => [node.props.value, node.props.children]),
    ).toEqual([
      ["compose", "Docker Compose"],
      ["install", "Install"],
    ]);
    expect(
      elements(initial).some(
        (node) => node.props.children === "docker compose --profile runtime up -d",
      ),
    ).toBe(true);
    expect(
      elements(initial).some(
        (node) => node.props.value === "UNC_RUNTIME_ID=runtime-id\nUNC_RUNTIME_API_KEY=runtime-key",
      ),
    ).toBe(true);
    mocks.values[0] = "install";
    const install = elements(panel());
    expect(
      install.some(
        (node) =>
          node.props.children ===
          "git clone https://github.com/uncooks/unc.git && cd unc && cargo install --path runtime --locked --bin runtime --bin mem --bin doc --bin workers --bin todos",
      ),
    ).toBe(true);
    expect(
      install.some(
        (node) =>
          typeof node.props.children === "string" &&
          node.props.children.includes("runtime connect --url"),
      ),
    ).toBe(true);
    expect(
      install.some(
        (node) =>
          node.props.children ===
          "Needs a Rust toolchain. Puts unc, mem and doc in ~/.cargo/bin; keep it on your PATH.",
      ),
    ).toBe(true);
  });
});
