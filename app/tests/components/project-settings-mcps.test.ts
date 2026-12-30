import superjson from "superjson";
import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";
import { toast } from "sonner";
import { sealSecret } from "@/lib/sealed-secret";
import {
  Children,
  createElement,
  isValidElement,
  type DependencyList,
  type EffectCallback,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AccountMcpServerForm,
  type McpServerFormInput,
  type McpServerFormValue,
} from "@/components/project-settings-mcps";
import { RuntimeEnvVarForm } from "@/components/runtime-detail-row";
import { deferred } from "../helpers/client-commands";
import { jsxNodes } from "../helpers/shallow-component";
import { must } from "../helpers/assert";

type HookValue = object | string | boolean | null;

interface EnvironmentResult {
  env: { name: string; last4: string | null }[];
}

const environmentKey = {
  accountId: "synthetic-account",
  kid: "11111111-1111-4111-8111-111111111111",
  publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
};
const state = vi.hoisted(() => ({
  index: 0,
  overrides: new Map<number, HookValue>(),
  renderingRuntime: false,
  patchEnv: vi.fn<(input: object) => Promise<EnvironmentResult>>(),
  fetchSealingKey: vi.fn<() => Promise<typeof environmentKey>>(),
  responseAccountId: "synthetic-account",
}));
const runtimeHarness = await vi.hoisted(async () => {
  const { shallowHooks } = await import("../helpers/shallow-hooks");
  return shallowHooks();
});
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const { hooks } = runtimeHarness;
  return {
    ...actual,
    useId: () => "mcp-fixture-id",
    useRef: <T>(initial: T) =>
      state.renderingRuntime ? hooks.useRef(initial) : { current: initial },
    useEffect: (effect: EffectCallback, deps?: DependencyList) => {
      if (state.renderingRuntime) hooks.useEffect(effect, deps);
      else actual.useEffect(effect, deps);
    },
    useMemo: <T>(read: () => T, deps: DependencyList) =>
      state.renderingRuntime ? hooks.useMemo(read, deps) : actual.useMemo(read, deps),
    useCallback: <T>(fn: T, deps: DependencyList) =>
      state.renderingRuntime ? hooks.useCallback(fn, deps) : fn,
    useSyncExternalStore: <T>(
      subscribe: (listener: () => void) => () => void,
      read: () => T,
      readServer?: () => T,
    ) =>
      state.renderingRuntime
        ? hooks.useSyncExternalStore(() => undefined, read)
        : actual.useSyncExternalStore(subscribe, read, readServer),
    useState: (initial: HookValue) => {
      if (state.renderingRuntime) return hooks.useState(initial);
      const index = state.index++;
      const value = state.overrides.get(index) ?? initial;
      return [
        value,
        (next: HookValue | ((previous: HookValue) => HookValue)) => {
          state.overrides.set(
            index,
            typeof next === "function" ? (next as (previous: HookValue) => HookValue)(value) : next,
          );
        },
      ];
    },
  };
});
vi.mock("@/components/providers", () => ({
  trpc: {
    runtime: {
      setEnvVar: { useMutation: () => ({ mutateAsync: state.patchEnv }) },
    },
    useUtils: () => ({
      runtime: {
        envSealingKey: { fetch: state.fetchSealingKey },
      },
      account: {
        publicKey: {
          fetch: () =>
            Promise.resolve({
              accountId: state.responseAccountId,
              kid: "11111111-1111-4111-8111-111111111111",
              publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            }),
        },
      },
    }),
  },
}));
vi.mock("@/lib/sealed-secret", async (original) => {
  const actual = await original<typeof import("@/lib/sealed-secret")>();
  const { TEST_SEALED_ENVELOPE } = await import("../fixtures/sealed-envelope");
  return {
    ...actual,
    sealSecret: vi.fn(actual.sealSecret).mockResolvedValue(TEST_SEALED_ENVELOPE),
  };
});
vi.mock("@/components/ui/select", () => ({
  Select: () => null,
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}));

const saved: McpServerFormValue = {
  alias: "synthetic-server",
  url: "https://old.example.test/mcp",
  authType: "bearer",
  bearerToken: { last4: "tok1" },
  oauthClientId: null,
  oauthScopes: null,
  staticHeaders: [
    { name: "X-First", last4: "one1" },
    { name: "X-Second", last4: "two2" },
  ],
};

function expectDescription(html: string, input: RegExp, message: string, invalid: boolean) {
  const element = html.match(input)?.[0];
  expect(element).toBeDefined();
  const ids = element?.match(/aria-describedby="([^"]+)"/)?.[1]?.split(" ") ?? [];
  const descriptions = [...html.matchAll(/<([a-z]+)\b[^>]*\bid="([^"]+)"[^>]*>([^<]*)<\/\1>/g)]
    .filter((match) => ids.includes(match[2] ?? ""))
    .map((match) => match[3]);
  expect(descriptions.some((text) => text?.includes(message))).toBe(true);
  if (invalid) expect(element).toContain('aria-invalid="true"');
  else expect(element).not.toContain('aria-invalid="true"');
}

function render(value: McpServerFormValue | undefined = saved) {
  state.index = 0;
  const html = renderToStaticMarkup(
    createElement(AccountMcpServerForm, {
      accountId: "synthetic-account",
      value,
      pending: false,
      onSubmit: vi.fn(),
      onCancel: vi.fn(),
    }),
  );
  const submit = /<button[^>]*data-testid="settings-mcp-submit"[^>]*>/.exec(html)?.[0];
  if (!submit) throw new Error("Missing submit button");
  return { html, disabled: submit.includes("disabled") };
}

beforeEach(() => {
  state.overrides.clear();
  state.patchEnv.mockReset().mockResolvedValue({ env: [] });
  state.fetchSealingKey
    .mockReset()
    .mockImplementation(() =>
      Promise.resolve({ ...environmentKey, accountId: state.responseAccountId }),
    );
  vi.mocked(sealSecret).mockClear();
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  state.responseAccountId = "synthetic-account";
});
afterEach(() => {
  runtimeHarness.dispose();
});

describe("MCP credential changes", () => {
  it("preserves blank write-only fields at the saved URL", () => {
    const { html, disabled } = render();
    expect(disabled).toBe(false);
    expect(html).toContain("Leave blank to keep the stored token.");
    expect(html).not.toContain("Changing the URL clears");
    expect(html).not.toContain('aria-invalid="true"');
  });

  it("warns about cleared credentials and requires every saved header to be re-entered or removed", () => {
    state.overrides.set(1, "https://new.example.test/mcp");
    let result = render();
    expect(result.disabled).toBe(true);
    expectDescription(
      result.html,
      /<input[^>]*\bid="mcp-url"[^>]*>/,
      "Changing the URL clears the stored bearer token and static headers.",
      false,
    );
    expect(result.html).toContain("Leave blank to clear the stored token for the new URL.");
    expect(result.html.match(/aria-invalid="true"/g)).toHaveLength(2);
    expect(result.html).not.toContain("••••tok1");

    state.overrides.set(6, [["X-First", "synthetic-replacement"]]);
    expect(render().disabled).toBe(true);
    state.overrides.set(7, ["X-Second"]);
    result = render();
    expect(result.disabled).toBe(false);
    expect(result.html).not.toContain('aria-invalid="true"');
  });

  it("allows explicit removal of all stored headers", () => {
    state.overrides.set(1, "https://new.example.test/mcp");
    state.overrides.set(6, []);
    state.overrides.set(7, ["X-First", "X-Second"]);
    expect(render().disabled).toBe(false);
  });

  it("allows retyping all stored headers and restores preservation when the URL is reverted", () => {
    state.overrides.set(1, "https://new.example.test/mcp");
    state.overrides.set(6, [
      ["X-First", "synthetic-first"],
      ["X-Second", "synthetic-second"],
    ]);
    expect(render().disabled).toBe(false);
    state.overrides.set(1, saved.url);
    state.overrides.set(
      6,
      saved.staticHeaders.map<[string, string]>((header) => [header.name, ""]),
    );
    const { html, disabled } = render();
    expect(disabled).toBe(false);
    expect(html).not.toContain("Changing the URL clears");
  });
});

interface ActionProps {
  children?: ReactNode;
  "aria-label"?: string;
  id?: string;
  readOnly?: boolean;
  "data-async"?: string;
  disabled?: boolean;
  pending?: boolean;
  submitTestId?: string;
  value?: string;
  onChange?: (event: { target: { value: string } }) => void;
  onClick?: () => void;
  onSubmit?: (event: SyntheticEvent<HTMLFormElement>) => void;
}

function runtimeView(
  name: string,
  overrides: Partial<Parameters<typeof RuntimeEnvVarForm>[0]> = {},
) {
  const render = runtimeHarness.mount();
  return () => {
    state.renderingRuntime = true;
    try {
      const tree = render(() =>
        RuntimeEnvVarForm({
          runtimeId: "runtime",
          accountId: "synthetic-account",
          previous: { name, last4: null },
          existing: [name],
          onSaved: () => Promise.resolve(),
          onClose: vi.fn(),
          ...overrides,
        }),
      );
      const nodes = jsxNodes<ActionProps>(tree);
      return {
        html: renderToStaticMarkup(tree),
        name: must(
          nodes.find(({ props }) => props.id === "runtime-env-name"),
          "Runtime environment name",
        ).props,
        value: must(
          nodes.find(({ props }) => props.id === "runtime-env-value"),
          "Runtime environment value",
        ).props,
        submitPending: nodes.find(({ props }) => props.submitTestId === "runtime-env-submit")?.props
          .pending,
        submit: () => {
          const preventDefault: () => void = vi.fn();
          must(
            nodes[0]?.props.onSubmit,
            "Runtime environment submission",
          )({ preventDefault } as SyntheticEvent<HTMLFormElement>);
        },
      };
    } finally {
      state.renderingRuntime = false;
    }
  };
}
it("names an invalid or duplicate runtime variable under the Name input", () => {
  const view = runtimeView("TOKEN", { previous: null });
  const input = /<input[^>]*\bid="runtime-env-name"[^>]*>/;
  const duplicate = "A variable with this name already exists.";
  const invalid = "Use letters, numbers, and underscores. Do not start with a number.";
  view().name.onChange?.({ target: { value: "TOKEN" } });
  expectDescription(view().html, input, duplicate, true);
  view().name.onChange?.({ target: { value: "9TOKEN" } });
  expectDescription(view().html, input, invalid, true);
  expect(view().html).not.toContain(duplicate);
  view().name.onChange?.({ target: { value: "NEW_TOKEN" } });
  expect(view().html).not.toContain(invalid);
  expect(input.exec(view().html)?.[0]).not.toContain('aria-invalid="true"');
});

function findAction(node: ReactNode, label: string): ActionProps {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<ActionProps>(child)) continue;
    if (child.props["aria-label"] === label) return child.props;
    try {
      return findAction(child.props.children, label);
    } catch {
      /* Try the next branch. */
    }
  }
  throw new Error("Action missing");
}
function form(
  onSubmit: (input: McpServerFormInput) => Promise<void>,
  value: McpServerFormValue | undefined = saved,
) {
  state.index = 0;
  return AccountMcpServerForm({
    accountId: "synthetic-account",
    value,
    pending: false,
    onSubmit,
    onCancel: vi.fn(),
  });
}
async function submitDraft(
  onSubmit: (input: McpServerFormInput) => Promise<void>,
  value: McpServerFormValue | undefined = saved,
) {
  const tree = form(onSubmit, value);
  if (!isValidElement<ActionProps>(tree) || !tree.props.onSubmit) throw new Error("Form missing");
  const preventDefault: () => void = vi.fn();
  tree.props.onSubmit({ preventDefault } as SyntheticEvent<HTMLFormElement>);
  await vi.waitFor(() => {
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
}

it.each(["__proto__", "constructor", "prototype", "toString"])(
  "seals the own header key %s in the MCP form",
  async (name) => {
    state.overrides.set(6, [[name, "header-value"]]);
    const onSubmit = vi.fn((_input: McpServerFormInput) => Promise.resolve());
    await submitDraft(onSubmit);
    const headers = onSubmit.mock.calls[0]?.[0].staticHeaders;
    if (!headers) throw new Error("missing sealed headers");
    const transported = superjson.parse<typeof headers>(superjson.stringify(headers));
    expect(transported.map(([key]) => key)).toEqual([name]);
    expect(Object.hasOwn(Object.fromEntries(transported), name)).toBe(true);
  },
);

it.each(["__proto__", "constructor", "prototype", "toString"])(
  "seals the own env key %s in the runtime editor",
  async (name) => {
    const view = runtimeView(name);
    view().value.onChange?.({ target: { value: "env-value" } });
    view().submit();
    await vi.waitFor(() => {
      expect(state.patchEnv).toHaveBeenCalledOnce();
    });
    const patch = state.patchEnv.mock.calls[0]?.[0] as { key: string; value: object };
    const transported = superjson.parse<typeof patch>(superjson.stringify(patch));
    expect(transported.key).toBe(name);
    expect(transported.value).toBeDefined();
  },
);

it("trashing a new duplicate-name row preserves the loaded header", async () => {
  state.overrides.set(6, [
    ["X-First", "", "X-First"],
    ["X-Second", "", "X-Second"],
    ["X-First", ""],
  ]);
  const onSubmit = vi.fn((_input: McpServerFormInput) => Promise.resolve());
  findAction(form(onSubmit), "Remove static header 3").onClick?.();
  expect(state.overrides.get(7)).toBeUndefined();
  await submitDraft(onSubmit);
  expect(onSubmit.mock.calls[0]?.[0].staticHeaders).toBeUndefined();
});

it("ignores a removed stored name while a row with that name remains", async () => {
  state.overrides.set(6, [
    ["X-Second", "", "X-Second"],
    ["X-First", ""],
  ]);
  state.overrides.set(7, ["X-First"]);
  const onSubmit = vi.fn((_input: McpServerFormInput) => Promise.resolve());
  await submitDraft(onSubmit);
  expect(onSubmit.mock.calls[0]?.[0].staticHeaders).toBeUndefined();
});

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

it("rejects an environment sealing key from a different account", async () => {
  const view = runtimeView("TOKEN", { accountId: "other-account" });
  view().value.onChange?.({ target: { value: "secret" } });
  view().submit();
  await vi.waitFor(() => {
    expect(toast.error).toHaveBeenCalledWith("Account key belongs to another account");
  });
  expect(sealSecret).not.toHaveBeenCalled();
  expect(state.patchEnv).not.toHaveBeenCalled();
  expect(view().value["data-async"]).toBe("error");
});

it("keeps environment fields editable through sealing and saving and preserves a newer draft", async () => {
  const key = deferred<typeof environmentKey>();
  const write = deferred<EnvironmentResult>();
  const onClose = vi.fn();
  const onSaved = vi.fn(() => Promise.resolve());
  const view = runtimeView("TOKEN", { onClose, onSaved });
  state.fetchSealingKey.mockReturnValueOnce(key.promise);
  state.patchEnv.mockReturnValueOnce(write.promise);

  view().value.onChange?.({ target: { value: "first-draft-value" } });
  view().submit();
  const expectSaving = () => {
    const fields = view();
    expect(fields.submitPending).toBe(true);
    for (const field of [fields.name, fields.value]) {
      expect(field["data-async"]).toBe("saving");
      expect(field.disabled).toBeFalsy();
    }
  };
  await vi.waitFor(() => {
    expect(state.fetchSealingKey).toHaveBeenCalledOnce();
  });
  expectSaving();
  key.resolve(environmentKey);
  await vi.waitFor(() => {
    expect(state.patchEnv).toHaveBeenCalledOnce();
  });
  expectSaving();
  expect(view().name.readOnly).toBe(true);
  view().value.onChange?.({ target: { value: "new-draft-update" } });
  view().submit();
  expect(state.patchEnv).toHaveBeenCalledOnce();

  write.resolve({
    env: [
      { name: "TOKEN", last4: "alue" },
      { name: "OTHER_EDITOR", last4: null },
    ],
  });
  await vi.waitFor(() => {
    expect(view().value["data-async"]).toBe("saved");
  });
  expect(view().name).toMatchObject({ value: "TOKEN", readOnly: true, "data-async": "saved" });
  expect(view().value.value).toBe("new-draft-update");
  expect(onSaved).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
  expect(toast.success).not.toHaveBeenCalled();

  view().submit();
  await vi.waitFor(() => {
    expect(onClose).toHaveBeenCalledOnce();
  });
  expect(state.patchEnv).toHaveBeenLastCalledWith({
    runtimeId: "runtime",
    key: "TOKEN",
    value: { envelope: TEST_SEALED_ENVELOPE, last4: "date" },
  });
});

it("keeps the stored environment value when an edit is saved blank", () => {
  const onClose = vi.fn();
  const view = runtimeView("TOKEN", { onClose });
  expect(view().name.readOnly).toBe(true);
  view().submit();
  expect(onClose).toHaveBeenCalledOnce();
  expect(state.fetchSealingKey).not.toHaveBeenCalled();
  expect(state.patchEnv).not.toHaveBeenCalled();
});

vi.mock("@/components/settings/kbs-key-pending-notice", () => ({
  useKbsKeyPending: () => false,
  KbsKeyPendingNotice: () => null,
}));

const savedStdio: McpServerFormValue = {
  alias: "fetch",
  transport: "stdio",
  command: "uvx",
  package: "pkg[extra]==1.2.0",
  args: ["--mode", "two words"],
  env: [
    { name: "Api_Token", last4: "1234" },
    { name: "OTHER", last4: "5678" },
  ],
  url: "",
  authType: "none",
  bearerToken: null,
  oauthClientId: null,
  oauthScopes: null,
  staticHeaders: [],
};

function createForm(onSubmit = vi.fn((_input: McpServerFormInput) => Promise.resolve())) {
  state.index = 0;
  return AccountMcpServerForm({
    accountId: "synthetic-account",
    pending: false,
    onSubmit,
    onCancel: vi.fn(),
  });
}
function invoke(tree: ReactNode) {
  if (!isValidElement<ActionProps>(tree) || !tree.props.onSubmit) throw new Error("Form missing");
  const preventDefault: () => void = vi.fn();
  tree.props.onSubmit({ preventDefault } as SyntheticEvent<HTMLFormElement>);
}
function findSelect(node: ReactNode, value: string): { onValueChange: (value: string) => void } {
  for (const child of Children.toArray(node)) {
    if (
      !isValidElement<{
        children?: ReactNode;
        value?: string;
        onValueChange?: (value: string) => void;
      }>(child)
    )
      continue;
    if (child.props.value === value && child.props.onValueChange)
      return { onValueChange: child.props.onValueChange };
    try {
      return findSelect(child.props.children, value);
    } catch {
      /* Try the next branch. */
    }
  }
  throw new Error("Select missing");
}

describe("stdio MCP form", () => {
  it("explains invalid package, argument and environment rows independently", () => {
    state.overrides.set(12, "-bad-package");
    state.overrides.set(13, ["ok", "bad\nargument"]);
    state.overrides.set(14, [["BAD-NAME", "secret"]]);
    let result = render(savedStdio);
    expect(result.disabled).toBe(true);
    expectDescription(
      result.html,
      /<input[^>]*\bid="mcp-package"[^>]*>/,
      "Enter a valid package",
      true,
    );
    expectDescription(
      result.html,
      /<input[^>]*aria-label="Argument 2"[^>]*>/,
      "control characters",
      true,
    );
    expectDescription(
      result.html,
      /<input[^>]*aria-label="Environment variable 1 name"[^>]*>/,
      "name",
      true,
    );

    state.overrides.set(12, savedStdio.package ?? "");
    state.overrides.set(13, ["ok", "fixed"]);
    result = render(savedStdio);
    expect(result.html).not.toContain("Enter a valid package");
    expect(result.html).not.toContain("control characters");
    expect(result.disabled).toBe(true);
    expectDescription(
      result.html,
      /<input[^>]*aria-label="Environment variable 1 name"[^>]*>/,
      "name",
      true,
    );
  });

  it("offers a transport switch on creation only and hides HTTP-only controls for stdio", () => {
    const tree = createForm();
    expect(renderToStaticMarkup(tree)).toContain('for="mcp-transport"');
    findSelect(tree, "http").onValueChange("stdio");
    expect(state.overrides.get(10)).toBe("stdio");
    const html = renderToStaticMarkup(createForm());
    expect(html).toContain("Launcher");
    expect(html).toContain("npm package spec");
    for (const text of ["MCP server URL", "Authentication", "Static headers", "OAuth client ID"])
      expect(html).not.toContain(text);
    for (const value of [saved, savedStdio])
      expect(render(value).html).not.toContain('for="mcp-transport"');
    expect(render(savedStdio).html).toContain("Its executable must have the package name.");
  });

  it.each(["npx", "uvx"] as const)(
    "seals %s env using the exact package and case-sensitive name and omits HTTP inputs",
    async (command) => {
      state.overrides.set(0, "new-server");
      state.overrides.set(10, "stdio");
      state.overrides.set(11, command);
      state.overrides.set(12, "@scope/pkg@1.2.3");
      state.overrides.set(13, ["--flag", "two words", ""]);
      state.overrides.set(14, [["Api_Token", "synthetic-secret-1234"]]);
      const onSubmit = vi.fn((_input: McpServerFormInput) => Promise.resolve());
      invoke(createForm(onSubmit));
      await vi.waitFor(() => {
        expect(onSubmit).toHaveBeenCalledOnce();
      });
      expect(sealSecret).toHaveBeenCalledOnce();
      expect(vi.mocked(sealSecret).mock.calls[0]?.slice(2)).toEqual([
        "synthetic-secret-1234",
        { purpose: "mcp-env", target: `mcp-stdio:${command}:@scope/pkg@1.2.3`, label: "Api_Token" },
      ]);
      expect(onSubmit.mock.calls[0]?.[0]).toEqual({
        alias: "new-server",
        transport: "stdio",
        authType: "none",
        command,
        package: "@scope/pkg@1.2.3",
        args: ["--flag", "two words", ""],
        env: [["Api_Token", { envelope: TEST_SEALED_ENVELOPE, last4: "1234" }]],
      });
    },
  );

  it.each([
    { index: 12, value: "-package" },
    { index: 12, value: "é".repeat(129) },
    { index: 13, value: ["é".repeat(513)] },
    { index: 13, value: ["bad\narg"] },
    { index: 13, value: Array.from({ length: 65 }, () => "a") },
    { index: 14, value: [["TOKEN", "é".repeat(4097)]] },
    { index: 14, value: [["TOKEN", "nul\0value"]] },
    { index: 14, value: [["pAtH", "secret"]] },
    { index: 14, value: [["UNC_TOKEN", "secret"]] },
    { index: 14, value: [["BAD-NAME", "secret"]] },
    {
      index: 14,
      value: [
        ["TOKEN", "one"],
        ["TOKEN", "two"],
      ],
    },
    { index: 14, value: Array.from({ length: 33 }, (_, i) => [`TOKEN_${String(i)}`, "secret"]) },
  ])("blocks invalid plaintext before sealing in button and handler %#", ({ index, value }) => {
    state.overrides.set(index, value);
    expect(render(savedStdio).disabled).toBe(true);
    const onSubmit = vi.fn((_input: McpServerFormInput) => Promise.resolve());
    invoke(form(onSubmit, savedStdio));
    expect(toast.error).toHaveBeenCalledOnce();
    expect(sealSecret).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("accepts the exact plaintext UTF-8 byte boundary", async () => {
    state.overrides.set(14, [
      ["Api_Token", "é".repeat(4096), "Api_Token"],
      ["OTHER", "", "OTHER"],
    ]);
    const onSubmit = vi.fn((_input: McpServerFormInput) => Promise.resolve());
    expect(render(savedStdio).disabled).toBe(false);
    await submitDraft(onSubmit, savedStdio);
    expect(sealSecret).toHaveBeenCalledOnce();
  });

  it("shows stored last4 and preserves blank env on unchanged launch and args-only edits", async () => {
    const html = render(savedStdio).html;
    expect(html).toContain("••••1234");
    expect(html).toContain("••••5678");
    expect(html).not.toContain('aria-invalid="true"');
    state.overrides.set(13, ["--changed"]);
    const onSubmit = vi.fn((_input: McpServerFormInput) => Promise.resolve());
    await submitDraft(onSubmit, savedStdio);
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ args: ["--changed"], env: undefined });
    expect(sealSecret).not.toHaveBeenCalled();
  });

  it.each([
    { index: 11, value: "npx" },
    { index: 12, value: "pkg[extra]==2.0.0" },
  ])(
    "requires every stored env after launch identity change %# and restores on revert",
    async ({ index, value }) => {
      state.overrides.set(index, value);
      let result = render(savedStdio);
      expect(result.disabled).toBe(true);
      expect(result.html).toContain(
        "Changing the launcher or package clears stored environment variables.",
      );
      expect(result.html.match(/aria-invalid="true"/g)).toHaveLength(2);
      expect(result.html).not.toContain("••••1234");
      const blocked = vi.fn((_input: McpServerFormInput) => Promise.resolve());
      invoke(form(blocked, savedStdio));
      expect(blocked).not.toHaveBeenCalled();
      expect(sealSecret).not.toHaveBeenCalled();
      state.overrides.set(14, [
        ["Api_Token", "synthetic-replacement-5678", "Api_Token"],
        ["OTHER", "", "OTHER"],
      ]);
      expect(render(savedStdio).disabled).toBe(true);
      findAction(form(blocked, savedStdio), "Remove environment variable 2").onClick?.();
      result = render(savedStdio);
      expect(result.disabled).toBe(false);
      expect(result.html).not.toContain('aria-invalid="true"');
      await submitDraft(blocked, savedStdio);
      expect(blocked.mock.calls[0]?.[0].env).toEqual(
        expect.arrayContaining([
          ["OTHER", null],
          ["Api_Token", expect.objectContaining({ last4: "5678" })],
        ]),
      );
      state.overrides.delete(index);
      state.overrides.set(14, savedStdio.env?.map((entry) => [entry.name, "", entry.name]) ?? []);
      state.overrides.set(15, []);
      result = render(savedStdio);
      expect(result.disabled).toBe(false);
      expect(result.html).not.toContain("Changing the launcher or package clears");
      const preserved = vi.fn((_input: McpServerFormInput) => Promise.resolve());
      await submitDraft(preserved, savedStdio);
      expect(preserved.mock.calls[0]?.[0].env).toBeUndefined();
    },
  );

  it("allows all stored env to be trashed after a package change", async () => {
    state.overrides.set(12, "new-package");
    const onSubmit = vi.fn((_input: McpServerFormInput) => Promise.resolve());
    findAction(form(onSubmit, savedStdio), "Remove environment variable 2").onClick?.();
    findAction(form(onSubmit, savedStdio), "Remove environment variable 1").onClick?.();
    expect(render(savedStdio).disabled).toBe(false);
    await submitDraft(onSubmit, savedStdio);
    expect(onSubmit.mock.calls[0]?.[0].env).toEqual([
      ["OTHER", null],
      ["Api_Token", null],
    ]);
    expect(sealSecret).not.toHaveBeenCalled();
  });

  it("trashing a new duplicate env row does not remove the stored row", async () => {
    state.overrides.set(14, [
      ["Api_Token", "", "Api_Token"],
      ["OTHER", "", "OTHER"],
      ["Api_Token", ""],
    ]);
    const onSubmit = vi.fn((_input: McpServerFormInput) => Promise.resolve());
    findAction(form(onSubmit, savedStdio), "Remove environment variable 3").onClick?.();
    expect(state.overrides.get(15)).toBeUndefined();
    await submitDraft(onSubmit, savedStdio);
    expect(onSubmit.mock.calls[0]?.[0].env).toBeUndefined();
  });
});
