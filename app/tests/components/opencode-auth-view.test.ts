/**
 * The decisions the credential UI makes, and the markup it makes them into.
 *
 * The vitest environment is "node" with no jsdom, so this covers the pure
 * gates plus server-rendered markup of the pieces that take plain props. The
 * gates are where the mistakes live: which rows a search shows, whether a
 * logout would actually disconnect anything, whether a conditional prompt
 * applies, and — the one with teeth — whether the panel may render a stop
 * control at all.
 */

import { createElement, isValidElement, type ReactNode, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  activeOauthSession,
  applicableAnswers,
  BlockedNotice,
  canLogout,
  PromptField,
  ProviderRow,
  promptApplies,
  providerRowsMatching,
  sessionFate,
  type Blocked,
} from "@/components/opencode-auth-view";
import { opencodeAuthPanelPhase } from "@/components/opencode-auth-body";
import { ClaudeAuthInstructions } from "@/components/claude-auth-body";
import type { OpencodeProviderRow } from "@/server/runtime/protocol";

function row(overrides: Partial<OpencodeProviderRow> = {}): OpencodeProviderRow {
  return {
    id: "anthropic",
    name: "Anthropic",
    connected: true,
    credentialType: "api",
    source: "file",
    envVars: [],
    methods: [],
    ...overrides,
  };
}

function renderRow(target: OpencodeProviderRow, readOnly = false) {
  return renderToStaticMarkup(
    createElement(ProviderRow, {
      row: target,
      readOnly,
      busy: false,
      onLogout: () => undefined,
    }),
  );
}

describe("provider search", () => {
  const rows = [
    row({ id: "zai-coding-plan", name: "Z.AI Coding Plan" }),
    row({ id: "anthropic", name: "Anthropic" }),
    row({ id: "openrouter", name: "OpenRouter" }),
  ];

  it("keeps the runtime's connected-first order when nothing is typed", () => {
    expect(providerRowsMatching(rows, "").map((r) => r.id)).toEqual([
      "zai-coding-plan",
      "anthropic",
      "openrouter",
    ]);
    expect(providerRowsMatching(rows, "   ")).toHaveLength(3);
  });

  it("matches on the id or the display name, case-insensitively", () => {
    expect(providerRowsMatching(rows, "ZAI").map((r) => r.id)).toEqual(["zai-coding-plan"]);
    expect(providerRowsMatching(rows, "router").map((r) => r.id)).toEqual(["openrouter"]);
    expect(providerRowsMatching(rows, "coding plan").map((r) => r.id)).toEqual(["zai-coding-plan"]);
    expect(providerRowsMatching(rows, "nothing")).toHaveLength(0);
    expect(providerRowsMatching(undefined, "zai")).toHaveLength(0);
  });
});

describe("logout is offered only where an entry exists to remove", () => {
  it("offers it for a file entry and for a file entry alongside a variable", () => {
    expect(canLogout(row({ source: "file" }), false)).toBe(true);
    expect(canLogout(row({ source: "both" }), false)).toBe(true);
  });

  it("withholds it for env, authContent and unconnected providers", () => {
    expect(canLogout(row({ source: "env", credentialType: null }), false)).toBe(false);
    expect(canLogout(row({ source: "authContent" }), false)).toBe(false);
    expect(canLogout(row({ source: "none", connected: false }), false)).toBe(false);
  });

  it("withholds it from the whole view while OPENCODE_AUTH_CONTENT is set", () => {
    expect(canLogout(row({ source: "file" }), true)).toBe(false);
  });
});

describe("a provider row", () => {
  it("names the variable an env-sourced provider is connected by, and offers no logout", () => {
    const html = renderRow(
      row({
        id: "openrouter",
        source: "env",
        credentialType: null,
        envVars: ["OPENROUTER_API_KEY"],
      }),
    );
    expect(html).toContain("OPENROUTER_API_KEY");
    expect(html).toContain("environment variable");
    expect(html).not.toContain("opencode-logout-openrouter");
  });

  it("warns that signing out of a `both` provider leaves it connected", () => {
    const html = renderRow(row({ source: "both", envVars: ["ANTHROPIC_API_KEY"] }));
    expect(html).toContain("Actions for Anthropic");
    expect(html).toContain("connected through Environment");
  });

  it("shows a file-sourced provider as connected with a logout", () => {
    const html = renderRow(row({ source: "file" }));
    expect(html).toContain("Actions for Anthropic");
    expect(html).toContain("auth.json");
  });
});

describe("a blocked mutation", () => {
  const blocked: Blocked = {
    status: "blockedByOauthRefresh",
    oauthProviders: ["github-copilot"],
    writers: [
      { entryId: "e-alive", runtimeId: "runtime-1", agentId: "agent-4", liveness: "alive" },
      { entryId: "e-stale", runtimeId: "runtime-2", agentId: "agent-9", liveness: "unverifiable" },
    ],
    foreignProcesses: 0,
  };

  it("names the agents to stop and offers a clear only for the unverifiable one", () => {
    const html = renderToStaticMarkup(
      createElement(BlockedNotice, { blocked, onClear: () => undefined }),
    );
    expect(html).toContain("agent-4");
    expect(html).toContain("agent-9");
    expect(html).toContain("github-copilot");
    // Clearing a writer whose process is verifiably alive is the one thing
    // that op must never do, so the control is not even offered.
    expect(html).not.toContain("opencode-auth-clear-e-alive");
    expect(html).toContain("opencode-auth-clear-e-stale");
  });

  it("offers no clear at all where one is not wired up", () => {
    const html = renderToStaticMarkup(createElement(BlockedNotice, { blocked }));
    expect(html).not.toContain("opencode-auth-clear-e-stale");
  });

  it("reports a process unc did not launch, which no entry id can unblock", () => {
    const html = renderToStaticMarkup(
      createElement(BlockedNotice, {
        blocked: { ...blocked, writers: [], foreignProcesses: 1 },
      }),
    );
    expect(html).toContain("opencode-auth-foreign-writers");
    expect(html).toContain("outside unc");
  });

  it("explains a login holding the store, and the auth-content read-only state", () => {
    const login = renderToStaticMarkup(
      createElement(BlockedNotice, {
        blocked: {
          status: "blockedByLogin",
          holder: { provider: "github-copilot", mode: "code" },
        },
      }),
    );
    expect(login).toContain("github-copilot");

    const content = renderToStaticMarkup(
      createElement(BlockedNotice, {
        blocked: { status: "blockedByAuthContent", providers: ["anthropic"] },
      }),
    );
    expect(content).toContain("OPENCODE_AUTH_CONTENT");
  });
});

describe("declared prompts", () => {
  it("applies a conditional field only when the answer it depends on matches", () => {
    const conditional = {
      type: "text" as const,
      key: "enterpriseUrl",
      message: "Enter your GitHub Enterprise URL or domain",
      when: { key: "deploymentType", op: "eq" as const, value: "enterprise" },
    };
    expect(promptApplies(conditional, {})).toBe(false);
    expect(promptApplies(conditional, { deploymentType: "github.com" })).toBe(false);
    expect(promptApplies(conditional, { deploymentType: "enterprise" })).toBe(true);

    const negated = { ...conditional, when: { ...conditional.when, op: "neq" as const } };
    expect(promptApplies(negated, { deploymentType: "github.com" })).toBe(true);
    expect(promptApplies(negated, { deploymentType: "enterprise" })).toBe(false);
  });

  it("applies an unconditional field always", () => {
    expect(
      promptApplies({ type: "text", key: "instanceUrl", message: "GitLab instance URL" }, {}),
    ).toBe(true);
  });

  it("renders a select with its options and a text field with its placeholder", () => {
    const select = renderToStaticMarkup(
      createElement(PromptField, {
        prompt: {
          type: "select",
          key: "deploymentType",
          message: "Select GitHub deployment type",
          options: [
            { label: "GitHub.com", value: "github.com" },
            { label: "GitHub Enterprise", value: "enterprise" },
          ],
        },
        value: "",
        testId: "opencode-input-github-copilot-deploymentType",
        onChange: () => undefined,
      }),
    );
    expect(select).toContain("GitHub Enterprise");
    expect(select).toContain('value="enterprise"');

    const text = renderToStaticMarkup(
      createElement(PromptField, {
        prompt: {
          type: "text",
          key: "instanceUrl",
          message: "GitLab instance URL",
          placeholder: "https://gitlab.com",
        },
        value: "",
        testId: "opencode-input-gitlab-instanceUrl",
        onChange: () => undefined,
      }),
    );
    expect(text).toContain("https://gitlab.com");
  });
});

describe("the recovery panel's phase", () => {
  const allowed = { canManage: true, supportsOpencodeAuth: true, runtimeId: "runtime-1" };

  it("is hidden for a viewer who cannot manage the runtime", () => {
    // The stop control only exists in the `stop` phase, so a hidden panel
    // cannot issue StopAgent — which is the whole point of evaluating the
    // gate first.
    expect(opencodeAuthPanelPhase({ ...allowed, canManage: false, hasProcess: true })).toBe(
      "hidden",
    );
  });

  it("is hidden for a runtime that cannot serve the flow", () => {
    expect(
      opencodeAuthPanelPhase({ ...allowed, supportsOpencodeAuth: false, hasProcess: true }),
    ).toBe("hidden");
  });

  it("is hidden while the availability answer has not arrived", () => {
    expect(
      opencodeAuthPanelPhase({
        canManage: false,
        supportsOpencodeAuth: false,
        runtimeId: null,
        hasProcess: true,
      }),
    ).toBe("hidden");
  });

  it("asks to stop the agent first, and only then offers the credential form", () => {
    // Ordered by the agent's process, not by a flag: a live opencode process
    // shares the credential store and could not use a new credential anyway.
    expect(opencodeAuthPanelPhase({ ...allowed, hasProcess: true })).toBe("stop");
    expect(opencodeAuthPanelPhase({ ...allowed, hasProcess: false })).toBe("form");
  });
});

describe("what happens to an open sign-in panel", () => {
  it("keeps the panel when the runtime still holds the session", () => {
    // A blocked commit parked the credential on the session. Clearing the
    // panel here would make the user start the whole login again after
    // stopping the agent the notice named.
    expect(sessionFate({ status: "blockedByOauthRefresh" })).toBe("retry");
    expect(sessionFate({ status: "blockedByLogin" })).toBe("retry");
    expect(sessionFate({ status: "failed", reason: "code_rejected" })).toBe("retry");
    expect(sessionFate({ status: "failed", reason: "provider_unreachable" })).toBe("retry");
  });

  it("clears it once the runtime has nothing left to retry", () => {
    expect(sessionFate({ status: "ok" })).toBe("settled");
    for (const reason of ["timed_out", "cancelled", "env_changed", "callback_failed"]) {
      expect(sessionFate({ status: "failed", reason })).toBe("settled");
    }
  });
});

describe("the answers a login sends", () => {
  const deployment = {
    type: "select" as const,
    key: "deploymentType",
    message: "Select GitHub deployment type",
    options: [
      { label: "GitHub.com", value: "github.com" },
      { label: "GitHub Enterprise", value: "enterprise" },
    ],
  };
  const enterpriseUrl = {
    type: "text" as const,
    key: "enterpriseUrl",
    message: "Enter your GitHub Enterprise URL",
    when: { key: "deploymentType", op: "eq" as const, value: "enterprise" },
  };

  it("drops what the user typed into a field a later answer hid", () => {
    const inputs = { deploymentType: "github.com", enterpriseUrl: "company.ghe.com" };
    const showing = [deployment, enterpriseUrl].filter((prompt) => promptApplies(prompt, inputs));
    expect(applicableAnswers(showing, inputs)).toEqual({ deploymentType: "github.com" });
  });

  it("sends a hidden field's answer once its condition holds", () => {
    const inputs = { deploymentType: "enterprise", enterpriseUrl: "company.ghe.com" };
    const showing = [deployment, enterpriseUrl].filter((prompt) => promptApplies(prompt, inputs));
    expect(applicableAnswers(showing, inputs)).toEqual(inputs);
  });

  it("names an unanswered prompt with an empty value rather than omitting it", () => {
    expect(applicableAnswers([deployment], {})).toEqual({ deploymentType: "" });
  });
});

describe("which sign-in session an open form shows", () => {
  const resumed = {
    provider: "github-copilot",
    mode: "auto" as const,
    url: "https://github.com/login/device",
    instructions: "Enter code: CDEA-73DA",
  };
  const local = { mode: "code" as const, url: "https://accounts.example/authorize" };

  it("resumes the runtime's session when the form has none of its own", () => {
    // A reload, a closed row, or a remounted task-chat panel: local state is
    // gone but the runtime still holds the login, and only these controls can
    // finish it or cancel it.
    expect(
      activeOauthSession({
        local: null,
        resumed,
        dismissed: false,
        cancelGeneration: 0,
      }),
    ).toEqual({ mode: "auto", url: resumed.url });
  });

  it("prefers the session this form just started", () => {
    expect(
      activeOauthSession({
        local: { ...local, cancelGenerationAtStart: 3 },
        resumed,
        dismissed: false,
        cancelGeneration: 3,
      }),
    ).toEqual(local);
  });

  it("stays closed once a session settled, until the refetch clears it", () => {
    expect(
      activeOauthSession({ local: null, resumed, dismissed: true, cancelGeneration: 0 }),
    ).toBeNull();
    expect(
      activeOauthSession({ local: null, resumed: null, dismissed: false, cancelGeneration: 0 }),
    ).toBeNull();
  });

  it("drops a locally started session once a Cancel lands, in either mode", () => {
    // The Cancel control lives in the notice, which cannot reach this form's
    // state. Left showing, a code submission answers NoSession forever and an
    // auto session polls that same error every three seconds.
    for (const mode of ["auto", "code"] as const) {
      expect(
        activeOauthSession({
          local: { mode, url: "https://accounts.example/authorize", cancelGenerationAtStart: 0 },
          resumed: null,
          dismissed: false,
          cancelGeneration: 1,
        }),
      ).toBeNull();
    }
  });

  it("keeps a session started AFTER that cancel", () => {
    // The generation matches again, so this is a new login, not the dead one.
    expect(
      activeOauthSession({
        local: { ...local, cancelGenerationAtStart: 1 },
        resumed: null,
        dismissed: false,
        cancelGeneration: 1,
      }),
    ).toEqual(local);
  });
});

describe("ClaudeAuthInstructions", () => {
  it("tells the user to sign in with /login from the agent terminal, then restart", () => {
    const html = renderToStaticMarkup(createElement(ClaudeAuthInstructions));
    expect(html).toContain("Open terminal");
    expect(html).toContain("/login");
    expect(html).toContain("every Claude agent on this runtime");
    expect(html).toContain("Restart the agent");
  });
});

// Invoke element handlers with deterministic hooks; browser coverage verifies chat ownership.
const recovery = vi.hoisted(() => ({
  availability: undefined as
    | undefined
    | {
        runtimeId: string | null;
        runtimeKind: "shared" | "dedicated" | null;
        assigneeName: string | null;
        sealingAccountId: string | null;
        canManage: boolean;
        envEditable: boolean;
        supportsOpencodeAuth: boolean;
      },
  error: null as null | { message: string },
  control: true,
  pending: false,
  updatePending: false,
  busy: false,
  apiKey: "",
  flagSetters: [] as ReturnType<typeof vi.fn>[],
  /** What every null-initialized state reads in this render. */
  nullState: null as null | "key_saved",
  nullSetters: [] as ReturnType<typeof vi.fn>[],
  latestCallback: (() => Promise.resolve(false)) as (...args: never[]) => Promise<boolean>,
  enqueue: vi.fn(() => Promise.resolve()),
  device: vi.fn(() => Promise.resolve()),
  update: vi.fn(() => Promise.resolve()),
  seal: vi.fn((..._args: Parameters<(typeof import("@/lib/sealed-secret"))["sealSecret"]>) =>
    Promise.resolve({ ciphertext: "sealed" }),
  ),
  sealingKey: vi.fn(() =>
    Promise.resolve({
      accountId: "account",
      publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      kid: "11111111-1111-4111-8111-111111111111",
    }),
  ),
}));
// Each direct component call is one render: state is a snapshot (`busy` forces
// the false-initialized flags on, `nullState` stands in for null-initialized
// ones) and false- and null-initialized setters are recorded, not applied.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: string | boolean | number | null) => {
    const set = vi.fn();
    if (initial === false) recovery.flagSetters.push(set);
    if (initial === null) {
      recovery.nullSetters.push(set);
      return [recovery.nullState, set];
    }
    return [
      initial === "" ? recovery.apiKey : initial === false && recovery.busy ? true : initial,
      set,
    ];
  },
}));
vi.mock("@/hooks/use-task-detail-readiness", () => ({
  useTaskDetailReadiness: () => ({ canControlAgents: recovery.control }),
}));
// Like the real hook, the stable wrapper runs the latest render's handler.
vi.mock("@/hooks/use-event-callback", () => ({
  useEventCallback: (fn: (...args: never[]) => Promise<boolean>) => {
    recovery.latestCallback = fn;
    return (...args: never[]) => recovery.latestCallback(...args);
  },
}));
vi.mock("@/hooks/use-task-command", () => ({
  CommandConfirmationEnded: class extends Error {},
  useTaskCommand: () => ({
    pending: recovery.pending,
    entries: [],
    discard: vi.fn(),
    enqueueAndWait: recovery.enqueue,
  }),
}));
vi.mock("@/lib/sealed-secret", async (original) => ({
  ...(await original<typeof import("@/lib/sealed-secret")>()),
  sealSecret: (...args: Parameters<(typeof import("@/lib/sealed-secret"))["sealSecret"]>) =>
    recovery.seal(...args),
  runtimeEnvBinding: (key: string) => key,
  computeLast4: (value: string) => value.slice(-4),
}));
vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({ runtime: { envSealingKey: { fetch: recovery.sealingKey } } }),
    runtime: {
      agentAuthAvailability: {
        useQuery: () => ({ data: recovery.availability, error: recovery.error }),
      },
      startCodexDeviceAuth: {
        useMutation: () => ({ mutateAsync: recovery.device, isPending: false }),
      },
      setEnvVar: {
        useMutation: () => ({ mutateAsync: recovery.update, isPending: recovery.updatePending }),
      },
      opencodeProviders: {
        useQuery: () => ({
          data: { providers: [row()], login: null },
          isPending: false,
          refetch: vi.fn(),
        }),
      },
    },
  },
}));
import { AgentAuthPanel, isAgentAuthFailure } from "@/components/agent-auth-panel";
import { ClaudeAuthBody } from "@/components/claude-auth-body";
import { CodexAuthBody } from "@/components/codex-auth-body";
import { OpencodeAuthBody } from "@/components/opencode-auth-body";
import { ConnectForm } from "@/components/opencode-auth-view";
import { RuntimeApiKeyFields } from "@/components/runtime-api-key-recovery";
import { CommandConfirmationEnded } from "@/hooks/use-task-command";

interface ElementProps {
  children?: ReactNode;
  hasTerminal?: boolean;
  runtimeId?: string | null;
  sealingAccountId?: string | null;
  envEditable?: boolean;
  onChanged?: () => void;
  onOpenTerminal?: () => void;
}
function elements(node: ReactNode): ReactElement<ElementProps>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<ElementProps>(node)) return [];
  return [node, ...elements(node.props.children)];
}
function button(tree: ReactNode, label: string) {
  const found =
    elements(tree).find(
      (e) =>
        e.type === "button" &&
        elements(e.props.children).length === 0 &&
        e.props.children === label,
    ) ?? elements(tree).find((e) => e.type === "button" && renderToStaticMarkup(e).includes(label));
  if (!found) throw new Error(`Missing button ${label}`);
  return found.props as { disabled?: boolean; onClick: () => void };
}
/** The Authenticate button of a body's shared API key block. */
function apiKeyButton(tree: ReactNode) {
  const fields = elements(tree).find((e) => e.type === RuntimeApiKeyFields);
  if (!fields) throw new Error("Missing API key fields");
  return button(
    RuntimeApiKeyFields(fields.props as Parameters<typeof RuntimeApiKeyFields>[0]),
    "Authenticate",
  );
}
function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const scope = { projectId: "project", taskId: "task", agentId: 7 };
const body = {
  ...scope,
  runtimeId: "runtime",
  sealingAccountId: "account",
  authState: null,
  envEditable: true,
};
const claudeBody = {
  ...scope,
  hasTerminal: true,
  onOpenTerminal: vi.fn(),
  runtimeId: "runtime",
  sealingAccountId: "account",
  envEditable: true,
};
function panel(
  adapter: "claude" | "codex" | "opencode",
  hasProcess = true,
  runtimeId: string | null = "runtime",
  message: string | null = null,
  onOpenTerminal: (agentId: number) => void = vi.fn(),
) {
  return AgentAuthPanel({
    ...scope,
    agent: {
      id: 7,
      state: "errored",
      hasProcess,
      runtimeId,
      agentConfig: { type: adapter, model: "anthropic/model" },
    },
    errorDetail: { detail: "auth_failure", providerMessage: message },
    authState: null,
    onOpenTerminal,
  });
}

describe("shared agent authentication recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    recovery.availability = {
      runtimeId: "runtime",
      runtimeKind: "shared",
      assigneeName: null,
      sealingAccountId: "account",
      canManage: true,
      envEditable: true,
      supportsOpencodeAuth: true,
    };
    recovery.error = null;
    recovery.control = true;
    recovery.pending = false;
    recovery.updatePending = false;
    recovery.busy = false;
    recovery.flagSetters = [];
    recovery.nullState = null;
    recovery.nullSetters = [];
    recovery.apiKey = "";
  });
  it("gates only errored auth failures", () => {
    expect(isAgentAuthFailure("errored", { detail: "auth_failure", providerMessage: null })).toBe(
      true,
    );
    for (const state of [null, "idle", "working"])
      expect(isAgentAuthFailure(state, { detail: "auth_failure", providerMessage: null })).toBe(
        false,
      );
    expect(isAgentAuthFailure("errored", null)).toBe(false);
    expect(isAgentAuthFailure("errored", { detail: "network", providerMessage: null })).toBe(false);
  });
  it.each(["claude", "codex", "opencode"] as const)(
    "renders %s title and trimmed cause, with a blank-message fallback",
    (adapter) => {
      const html = renderToStaticMarkup(
        panel(adapter, true, "runtime", "  provider session expired  "),
      );
      expect(html).toContain("sign-in required");
      expect(html).toContain(">provider session expired</p>");
      expect(html).not.toContain("runtime-name");
      const fallback = renderToStaticMarkup(panel(adapter, true, "runtime", "   "));
      expect(fallback).toContain(
        adapter === "opencode"
          ? "No usable credential for anthropic"
          : adapter === "claude"
            ? "Claude Code isn’t signed in"
            : "Codex isn’t authenticated",
      );
    },
  );
  it.each(["codex", "opencode"] as const)(
    "gives %s non-managers steps but no mutations",
    (adapter) => {
      if (!recovery.availability) throw new Error("Missing availability");
      recovery.availability.canManage = false;
      const html = renderToStaticMarkup(panel(adapter));
      expect(html).toContain("What to do next");
      expect(html).toContain("Ask an account admin to sign in.");
      expect(html).not.toContain("<button");
      expect(html).not.toContain("<input");
      expect(recovery.enqueue).not.toHaveBeenCalled();
      expect(recovery.device).not.toHaveBeenCalled();
      expect(recovery.update).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["Alice", "Ask an account admin or Alice (the runtime&#x27;s assignee) to sign in."],
    [null, "Ask an account admin or the runtime&#x27;s assignee to sign in."],
  ])("gives Dedicated non-managers the assignee option (name: %s)", (assigneeName, copy) => {
    if (!recovery.availability) throw new Error("Missing availability");
    Object.assign(recovery.availability, {
      runtimeKind: "dedicated",
      assigneeName,
      canManage: false,
    });
    for (const adapter of ["codex", "opencode"] as const) {
      const html = renderToStaticMarkup(panel(adapter));
      expect(html).toContain(copy);
      expect(html).not.toContain("<button");
      expect(html).not.toContain("<input");
    }
  });
  it("does not confuse loading, missing runtime or query failure with non-manager authority", () => {
    for (const availability of [
      undefined,
      {
        runtimeId: null,
        runtimeKind: null,
        assigneeName: null,
        sealingAccountId: null,
        canManage: false,
        envEditable: false,
        supportsOpencodeAuth: false,
      },
    ]) {
      recovery.availability = availability;
      const html = renderToStaticMarkup(panel("codex"));
      expect(html).toContain("What to do next");
      expect(html).not.toContain("Ask an account admin");
      expect(html).not.toContain("<button");
    }
    recovery.error = { message: "availability failed" };
    expect(renderToStaticMarkup(panel("opencode"))).toContain("availability failed");
  });
  it.each([
    [true, "runtime", true],
    [false, "runtime", false],
    [true, null, false],
  ] as const)("Claude process=%s runtime=%s hasTerminal=%s", (hasProcess, runtimeId, expected) => {
    const tree = panel("claude", hasProcess, runtimeId);
    const child = elements(tree).find((e) => e.type === ClaudeAuthBody);
    if (!child) throw new Error("Missing Claude body");
    expect(child.props.hasTerminal).toBe(expected);
    const html = renderToStaticMarkup(tree);
    expect(html).toContain(expected ? "Restart agent" : "Start agent");
    expect(html).toContain(
      expected ? "Open the agent terminal" : "Start the agent, then open its terminal",
    );
  });
  it("passes the status agent id through the shared terminal callback", () => {
    const open = vi.fn();
    const child = elements(panel("claude", true, "runtime", null, open)).find(
      (e) => e.type === ClaudeAuthBody,
    );
    if (!child?.props.onOpenTerminal) throw new Error("Missing terminal callback");
    child.props.onOpenTerminal();
    expect(open).toHaveBeenCalledExactlyOnceWith(7);
  });
  it("opens the selected Claude terminal and sends respawnAgent, respecting readiness and pending", async () => {
    const open = vi.fn();
    const props = {
      ...scope,
      hasTerminal: true,
      onOpenTerminal: open,
      runtimeId: null,
      sealingAccountId: null,
      envEditable: false,
    };
    const tree = ClaudeAuthBody(props);
    button(tree, "Open terminal").onClick();
    expect(open).toHaveBeenCalledOnce();
    button(tree, "Restart agent").onClick();
    await vi.waitFor(() => {
      expect(recovery.enqueue).toHaveBeenCalledWith("respawnAgent", scope, "Starting…");
    });
    recovery.enqueue.mockClear();
    for (const pending of [false, true]) {
      recovery.control = pending;
      recovery.pending = pending;
      const blocked = ClaudeAuthBody(props);
      expect(button(blocked, "Restart agent").disabled).toBe(true);
      expect(button(blocked, "Open terminal").disabled).toBe(true);
      button(blocked, "Restart agent").onClick();
    }
    expect(recovery.enqueue).not.toHaveBeenCalled();
  });
  it("Codex offers device auth independently of env editing and restarts only after completion", async () => {
    const tree = CodexAuthBody({ ...body, envEditable: false });
    expect(renderToStaticMarkup(tree)).not.toContain("Replacement OpenAI API key");
    button(tree, "Sign in with device code").onClick();
    await vi.waitFor(() => {
      expect(recovery.device).toHaveBeenCalledWith({ runtimeId: "runtime" });
    });
    expect(recovery.enqueue).not.toHaveBeenCalled();
    const required = CodexAuthBody({
      ...body,
      authState: { type: "required", code: "CODE-123", url: "https://example.test/device" },
    });
    expect(renderToStaticMarkup(required)).toContain("CODE-123");
    expect(renderToStaticMarkup(required)).toContain('href="https://example.test/device"');
    button(CodexAuthBody({ ...body, authState: { type: "complete" } }), "Restart agent").onClick();
    await vi.waitFor(() => {
      expect(recovery.enqueue).toHaveBeenCalledWith("respawnAgent", scope, "Starting…");
    });
  });
  it("seals a Codex key before mutation, then restarts the scoped agent", async () => {
    recovery.apiKey = "secret-1234";
    apiKeyButton(CodexAuthBody(body)).onClick();
    await vi.waitFor(() => {
      expect(recovery.enqueue).toHaveBeenCalled();
    });
    expect(recovery.sealingKey).toHaveBeenCalledWith({ runtimeId: "runtime" });
    expect(recovery.seal).toHaveBeenCalledWith(
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "11111111-1111-4111-8111-111111111111",
      "secret-1234",
      "OPENAI_API_KEY",
    );
    expect(recovery.update).toHaveBeenCalledWith({
      runtimeId: "runtime",
      key: "OPENAI_API_KEY",
      value: { envelope: { ciphertext: "sealed" }, last4: "1234" },
    });
    expect(recovery.update.mock.invocationCallOrder[0]).toBeLessThan(
      recovery.enqueue.mock.invocationCallOrder[0] ?? 0,
    );
  });
  it("blocks Codex sealing when the response names a different account", async () => {
    recovery.apiKey = "secret-1234";
    const error = vi.spyOn(toast, "error").mockReturnValue(0);
    try {
      apiKeyButton(CodexAuthBody({ ...body, sealingAccountId: "another-account" })).onClick();
      await vi.waitFor(() => {
        expect(error).toHaveBeenCalledWith("Account key belongs to another account");
      });
      expect(recovery.seal).not.toHaveBeenCalled();
      expect(recovery.update).not.toHaveBeenCalled();
      expect(recovery.enqueue).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
  it.each(["codex", "opencode"] as const)(
    "passes runtime account context to the %s body",
    (adapter) => {
      const child = elements(panel(adapter, false)).find(
        (e) => e.type === (adapter === "codex" ? CodexAuthBody : OpencodeAuthBody),
      );
      expect(child?.props.sealingAccountId).toBe("account");
    },
  );
  it("keeps Codex device recovery independent of OpenCode capability", () => {
    if (!recovery.availability) throw new Error("Missing availability");
    recovery.availability.supportsOpencodeAuth = false;
    expect(renderToStaticMarkup(panel("codex"))).toContain("Sign in with device code");
    expect(renderToStaticMarkup(panel("opencode"))).not.toContain("opencode-auth-panel-stop");
    expect(renderToStaticMarkup(panel("opencode"))).toContain("What to do next");
  });
  it("does not restart Codex after a rejected credential mutation", async () => {
    recovery.apiKey = "secret-1234";
    recovery.update.mockRejectedValueOnce(new Error("credential refused"));
    apiKeyButton(CodexAuthBody(body)).onClick();
    await vi.waitFor(() => {
      expect(recovery.update).toHaveBeenCalled();
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recovery.enqueue).not.toHaveBeenCalled();
  });
  it("passes Claude runtime env authority to its body, hidden on non-manager or query error", () => {
    const claudeProps = () => {
      const child = elements(panel("claude")).find((e) => e.type === ClaudeAuthBody);
      if (!child) throw new Error("Missing Claude body");
      return child.props;
    };
    expect(claudeProps()).toMatchObject({
      runtimeId: "runtime",
      sealingAccountId: "account",
      envEditable: true,
    });
    expect(renderToStaticMarkup(panel("claude"))).toContain("Replacement Anthropic API key");
    if (!recovery.availability) throw new Error("Missing availability");
    recovery.availability.canManage = false;
    expect(claudeProps().envEditable).toBe(false);
    recovery.availability.canManage = true;
    recovery.error = { message: "availability failed" };
    expect(claudeProps().envEditable).toBe(false);
    expect(renderToStaticMarkup(panel("claude"))).not.toContain("Replacement Anthropic API key");
    recovery.error = null;
    recovery.availability = undefined;
    expect(claudeProps()).toMatchObject({ runtimeId: null, envEditable: false });
  });
  it("Claude shows the API key block only with env authority and a runtime", () => {
    expect(renderToStaticMarkup(ClaudeAuthBody(claudeBody))).toContain(
      "Update this runtime’s Anthropic API key and restart the interrupted agent.",
    );
    for (const props of [
      { ...claudeBody, envEditable: false },
      { ...claudeBody, runtimeId: null },
    ])
      expect(elements(ClaudeAuthBody(props)).some((e) => e.type === RuntimeApiKeyFields)).toBe(
        false,
      );
  });
  it("disables Claude Authenticate without task control or while a command is pending", () => {
    recovery.apiKey = "sk-ant-1234";
    expect(apiKeyButton(ClaudeAuthBody(claudeBody)).disabled).toBe(false);
    recovery.control = false;
    expect(apiKeyButton(ClaudeAuthBody(claudeBody)).disabled).toBe(true);
    recovery.control = true;
    recovery.pending = true;
    expect(apiKeyButton(ClaudeAuthBody(claudeBody)).disabled).toBe(true);
  });
  it("seals a Claude key as ANTHROPIC_API_KEY and respawns only after the write, with every control held meanwhile", async () => {
    recovery.apiKey = "sk-ant-1234";
    const write = deferred();
    recovery.update.mockImplementationOnce(() => write.promise);
    const open = vi.fn();
    const success = vi.spyOn(toast, "success").mockReturnValue(0);
    try {
      apiKeyButton(ClaudeAuthBody({ ...claudeBody, onOpenTerminal: open })).onClick();
      await vi.waitFor(() => {
        expect(recovery.update).toHaveBeenCalledWith({
          runtimeId: "runtime",
          key: "ANTHROPIC_API_KEY",
          value: { envelope: { ciphertext: "sealed" }, last4: "1234" },
        });
      });
      expect(recovery.sealingKey).toHaveBeenCalledWith({ runtimeId: "runtime" });
      expect(recovery.seal).toHaveBeenCalledWith(
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "11111111-1111-4111-8111-111111111111",
        "sk-ant-1234",
        "ANTHROPIC_API_KEY",
      );
      expect(recovery.enqueue).not.toHaveBeenCalled();

      for (const held of ["busy", "updatePending"] as const) {
        recovery[held] = true;
        const busy = ClaudeAuthBody({ ...claudeBody, onOpenTerminal: open });
        recovery[held] = false;
        for (const control of [
          button(busy, "Open terminal"),
          button(busy, "Restart agent"),
          apiKeyButton(busy),
        ]) {
          expect(control.disabled).toBe(true);
          control.onClick();
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(open).not.toHaveBeenCalled();
      expect(recovery.enqueue).not.toHaveBeenCalled();
      expect(recovery.update).toHaveBeenCalledOnce();

      write.resolve();
      await vi.waitFor(() => {
        expect(success).toHaveBeenCalledWith("Anthropic API key saved and agent restarted");
      });
      expect(recovery.enqueue).toHaveBeenCalledExactlyOnceWith(
        "respawnAgent",
        { ...scope, apiKeyRecovery: true },
        "Starting…",
      );
      expect(recovery.nullSetters[0]?.mock.calls).toEqual([["key_saved"], [null]]);
    } finally {
      success.mockRestore();
    }
  });
  it("never restarts Claude after a rejected key write", async () => {
    recovery.apiKey = "sk-ant-1234";
    recovery.update.mockRejectedValueOnce(new Error("credential refused"));
    const error = vi.spyOn(toast, "error").mockReturnValue(0);
    try {
      apiKeyButton(ClaudeAuthBody(claudeBody)).onClick();
      await vi.waitFor(() => {
        expect(error).toHaveBeenCalledWith("credential refused");
      });
      expect(recovery.enqueue).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
  it.each([
    ["unconfirmed", () => new CommandConfirmationEnded("Command ended without confirmation"), 0],
    ["rejected", () => new Error("respawn refused"), 1],
  ] as const)(
    "announces no Claude success after a saved key and %s respawn, and the next Restart recovers",
    async (_label, failure, errors) => {
      recovery.apiKey = "sk-ant-1234";
      recovery.enqueue.mockRejectedValueOnce(failure());
      const success = vi.spyOn(toast, "success").mockReturnValue(0);
      const error = vi.spyOn(toast, "error").mockReturnValue(0);
      try {
        apiKeyButton(ClaudeAuthBody(claudeBody)).onClick();
        const [savedKey] = recovery.nullSetters;
        if (!savedKey) throw new Error("Missing saved-key state");
        await vi.waitFor(() => {
          expect(recovery.enqueue).toHaveBeenCalledOnce();
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(success).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledTimes(errors);
        expect(savedKey.mock.calls).toEqual([["key_saved"]]);

        // The refused Start (e.g. a paused task) keeps the saved key for the next Restart.
        recovery.nullState = "key_saved";
        button(ClaudeAuthBody(claudeBody), "Restart agent").onClick();
        await vi.waitFor(() => {
          expect(success).toHaveBeenCalledWith("Claude agent restarted");
        });
        expect(recovery.enqueue).toHaveBeenLastCalledWith(
          "respawnAgent",
          { ...scope, apiKeyRecovery: true },
          "Starting…",
        );
      } finally {
        success.mockRestore();
        error.mockRestore();
      }
    },
  );
  it("holds the Claude key recovery busy from sealing through the confirmed restart", async () => {
    recovery.apiKey = "sk-ant-1234";
    let releaseKey: () => void = () => undefined;
    const keyFetched = new Promise<void>((resolve) => {
      releaseKey = resolve;
    });
    const fetchKey = recovery.sealingKey.getMockImplementation();
    if (!fetchKey) throw new Error("Missing sealing key mock");
    recovery.sealingKey.mockImplementationOnce(() => keyFetched.then(fetchKey));
    const restart = deferred();
    recovery.enqueue.mockImplementationOnce(() => restart.promise);
    const success = vi.spyOn(toast, "success").mockReturnValue(0);
    try {
      const tree = ClaudeAuthBody(claudeBody);
      const [busy] = recovery.flagSetters;
      if (!busy) throw new Error("Missing busy state");
      apiKeyButton(tree).onClick();
      expect(busy.mock.calls).toEqual([[true]]);
      await vi.waitFor(() => {
        expect(recovery.sealingKey).toHaveBeenCalledOnce();
      });
      expect(recovery.update).not.toHaveBeenCalled();
      releaseKey();
      await vi.waitFor(() => {
        expect(recovery.enqueue).toHaveBeenCalledOnce();
      });
      expect(busy.mock.calls).toEqual([[true]]);
      restart.resolve();
      await vi.waitFor(() => {
        expect(busy.mock.calls).toEqual([[true], [false]]);
      });
      expect(success).toHaveBeenCalledWith("Anthropic API key saved and agent restarted");
    } finally {
      success.mockRestore();
    }
  });
  it("skips the Claude restart when the render after the key write lost task control, and the next Restart recovers", async () => {
    recovery.apiKey = "sk-ant-1234";
    const write = deferred();
    recovery.update.mockImplementationOnce(() => write.promise);
    const success = vi.spyOn(toast, "success").mockReturnValue(0);
    const info = vi.spyOn(toast, "info").mockReturnValue(0);
    try {
      apiKeyButton(ClaudeAuthBody(claudeBody)).onClick();
      const [savedKey] = recovery.nullSetters;
      if (!savedKey) throw new Error("Missing saved-key state");
      await vi.waitFor(() => {
        expect(recovery.update).toHaveBeenCalledOnce();
      });
      recovery.control = false;
      ClaudeAuthBody(claudeBody);
      write.resolve();
      await vi.waitFor(() => {
        expect(info).toHaveBeenCalledWith("Anthropic API key saved. Restart the agent to use it.");
      });
      expect(recovery.enqueue).not.toHaveBeenCalled();
      expect(success).not.toHaveBeenCalled();
      expect(savedKey.mock.calls).toEqual([["key_saved"]]);

      // Control returns; the render reads the saved key, so its Restart is the recovery.
      recovery.control = true;
      recovery.nullState = "key_saved";
      recovery.nullSetters = [];
      button(ClaudeAuthBody(claudeBody), "Restart agent").onClick();
      const [cleared] = recovery.nullSetters;
      await vi.waitFor(() => {
        expect(success).toHaveBeenCalledWith("Claude agent restarted");
      });
      expect(recovery.enqueue).toHaveBeenCalledExactlyOnceWith(
        "respawnAgent",
        { ...scope, apiKeyRecovery: true },
        "Starting…",
      );
      expect(cleared?.mock.calls).toEqual([[null]]);
    } finally {
      success.mockRestore();
      info.mockRestore();
    }
  });
  it("OpenCode stops before exposing ConnectForm and respawns after a credential change", async () => {
    const props = {
      ...scope,
      runtimeId: "runtime",
      sealingAccountId: "account",
      model: "anthropic/model",
      hasProcess: true,
    };
    const live = OpencodeAuthBody(props);
    expect(elements(live).some((e) => e.type === ConnectForm)).toBe(false);
    button(live, "Stop the agent and sign in").onClick();
    await vi.waitFor(() => {
      expect(recovery.enqueue).toHaveBeenCalledWith("stopAgent", scope, "Stopping…");
    });
    const stopped = OpencodeAuthBody({ ...props, hasProcess: false });
    const form = elements(stopped).find((e) => e.type === ConnectForm);
    if (!form) throw new Error("Missing connection form");
    expect(form.props.runtimeId).toBe("runtime");
    expect(form.props.sealingAccountId).toBe("account");
    (form.props.onChanged as () => void)();
    await vi.waitFor(() => {
      expect(recovery.enqueue).toHaveBeenLastCalledWith("respawnAgent", scope, "Starting…");
    });
  });
});
