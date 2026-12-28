import { readFile } from "node:fs/promises";
import { runtimeChoiceLabel, runtimePresentation } from "@/lib/runtime-choice";
import { NoRuntimeAvailable, NoRuntimeOptions } from "@/components/settings/no-runtime-available";
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bindRejectionMessage,
  integrationStatusPresentation,
  SlackAddProjectForm,
  SlackDisconnectSafetyNotice,
  SlackRotationSafetyNotice,
  slackRateLimitDisplay,
  AccountIntegrationListView,
  McpConnectionDetailView,
  type McpAccountIntegrationView,
  ProjectIntegrationListView,
  type AccountIntegrationView,
} from "@/components/settings/integration-settings-views";
import { slackConnectFailureMessage } from "@/components/settings/slack-setup-wizard";
import {
  SlackApplyManifestStep,
  SlackArtifactRows,
  SlackInstallAppStep,
  SlackMentionStep,
  SlackPlaceholderManifestStep,
  SlackRequestUrlsSection,
} from "@/components/settings/slack-setup";
import { resolveProjectSettingsTab } from "@/components/settings/project-settings-modal";
import { type AccountIntegrationStatus } from "@/server/trpc/routers/directory";

type HookValue = object | string | number | boolean | null | undefined;

// Capture hooks only for direct component interaction; SSR tests use real React hooks.
const hookCapture = vi.hoisted(() => ({
  active: false,
  index: 0,
  refIndex: 0,
  states: [] as HookValue[],
  refs: [] as { current: HookValue }[],
  error: vi.fn(),
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: <T extends HookValue>(initial: T | (() => T)) => {
      if (!hookCapture.active) return react.useState(initial);
      const index = hookCapture.index++;
      if (!(index in hookCapture.states))
        hookCapture.states[index] =
          typeof initial === "function" ? (initial as () => T)() : initial;
      return [
        hookCapture.states[index] as T,
        (next: T | ((current: T) => T)) => {
          hookCapture.states[index] =
            typeof next === "function"
              ? (next as (current: T) => T)(hookCapture.states[index] as T)
              : next;
        },
      ] as const;
    },
    useRef: <T extends HookValue>(initial: T) => {
      if (!hookCapture.active) return react.useRef(initial);
      return (hookCapture.refs[hookCapture.refIndex++] ??= { current: initial }) as {
        current: T;
      };
    },
  };
});
vi.mock("sonner", () => ({ toast: { error: hookCapture.error, success: vi.fn() } }));
// These shallow renders exercise the option-request ordering, not saves.
vi.mock("@/hooks/use-editor-submission", () => ({
  useEditorSubmission: () => ({
    changed: vi.fn(),
    matches: () => true,
    submit: vi.fn(),
    asyncProps: { "data-async": "idle" },
  }),
}));
afterEach(() => {
  hookCapture.active = false;
});

type BindingOptions = Awaited<
  ReturnType<React.ComponentProps<typeof SlackAddProjectForm>["loadProjectOptions"]>
>;
function optionsDeferred() {
  const deferred = Promise.withResolvers<BindingOptions>();
  return {
    ...deferred,
    settled: () =>
      deferred.promise.then(
        () => undefined,
        () => undefined,
      ),
  };
}
function bindingHarness(
  loadProjectOptions: React.ComponentProps<typeof SlackAddProjectForm>["loadProjectOptions"],
) {
  hookCapture.states = [];
  hookCapture.refs = [];
  hookCapture.error.mockClear();
  type Control = ReactElement<{
    children?: ReactNode;
    onValueChange: (value: string | null) => void;
    disabled?: boolean;
  }>;
  const controls = (node: ReactNode): Control[] =>
    Children.toArray(node).flatMap((child) => {
      if (
        !isValidElement<{ children?: ReactNode; onValueChange?: (value: string | null) => void }>(
          child,
        )
      )
        return [];
      return typeof child.props.onValueChange === "function"
        ? [child as Control]
        : controls(child.props.children);
    });
  const render = () => {
    hookCapture.index = 0;
    hookCapture.refIndex = 0;
    hookCapture.active = true;
    try {
      const form = SlackAddProjectForm({
        projects: [
          { id: "A", slug: "project-a" },
          { id: "reset", slug: "project-reset" },
        ],
        pending: false,
        loadProjectOptions,
        onCancel: vi.fn(),
        onSubmit: vi.fn(),
      });
      const [project, runtime, workflow] = controls(form);
      if (!project || !runtime || !workflow) throw new Error("Binding selects missing");
      return { project, runtime, workflow };
    } finally {
      hookCapture.active = false;
    }
  };
  const state = () => {
    const draft = hookCapture.states[0] as {
      input: { projectId: string; runtimeId: string; workflowId: string };
      options: BindingOptions;
    };
    return {
      project: draft.input.projectId,
      runtime: draft.input.runtimeId,
      workflow: draft.input.workflowId,
      options: draft.options,
      pending: hookCapture.states[1],
    };
  };
  return { render, state };
}
const bindingOptions: BindingOptions = {
  runtimes: [{ id: "runtime-a", name: "Runtime A", kind: "shared", assignee: null }],
  workflows: [{ id: "workflow-a", name: "Workflow A" }],
};
const emptyOptions: BindingOptions = { runtimes: [], workflows: [] };

describe("project-settings-slack-artifacts", () => {
  it("keeps latest A/reset/A ownership when reset options finish after cached A", async () => {
    const first = optionsDeferred(),
      reset = optionsDeferred(),
      latest = optionsDeferred();
    const load = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(reset.promise)
      .mockReturnValueOnce(latest.promise);
    const h = bindingHarness(load);
    h.render().project.props.onValueChange("A");
    first.resolve(bindingOptions);
    await first.settled();
    h.render().runtime.props.onValueChange("runtime-a");
    h.render().workflow.props.onValueChange("workflow-a");
    expect(h.state()).toMatchObject({
      project: "A",
      runtime: "runtime-a",
      workflow: "workflow-a",
      pending: false,
    });
    h.render().project.props.onValueChange("reset");
    expect(h.state()).toEqual({
      project: "reset",
      runtime: "",
      workflow: "",
      options: emptyOptions,
      pending: true,
    });
    expect(h.render().runtime.props.disabled).toBe(true);
    expect(h.render().workflow.props.disabled).toBe(true);
    h.render().project.props.onValueChange("A");
    latest.resolve(bindingOptions);
    await latest.settled();
    h.render().runtime.props.onValueChange("runtime-a");
    h.render().workflow.props.onValueChange("workflow-a");
    const current = h.state();
    reset.resolve(emptyOptions);
    await reset.settled();
    expect(h.state()).toEqual(current);
    expect(current).toEqual({
      project: "A",
      runtime: "runtime-a",
      workflow: "workflow-a",
      options: bindingOptions,
      pending: false,
    });
    expect(hookCapture.error).not.toHaveBeenCalled();
    expect(load.mock.calls).toEqual([["A"], ["reset"], ["A"]]);
  });

  it.each(["success", "error"] as const)(
    "ignores stale %s and finally while the latest selection is pending",
    async (kind) => {
      const first = optionsDeferred(),
        reset = optionsDeferred(),
        latest = optionsDeferred();
      const h = bindingHarness(
        vi
          .fn()
          .mockReturnValueOnce(first.promise)
          .mockReturnValueOnce(reset.promise)
          .mockReturnValueOnce(latest.promise),
      );
      h.render().project.props.onValueChange("A");
      h.render().project.props.onValueChange("reset");
      h.render().project.props.onValueChange("A");
      const pending = h.state();
      if (kind === "success") reset.resolve(emptyOptions);
      else reset.reject(new Error("superseded reset"));
      await reset.settled();
      first.reject(new Error("superseded first A"));
      await first.settled();
      expect(h.state()).toEqual(pending);
      expect(h.render().runtime.props.disabled).toBe(true);
      expect(h.render().workflow.props.disabled).toBe(true);
      expect(hookCapture.error).not.toHaveBeenCalled();
      latest.resolve(bindingOptions);
      await latest.settled();
      expect(h.state()).toEqual({
        project: "A",
        runtime: "",
        workflow: "",
        options: bindingOptions,
        pending: false,
      });
      expect(h.render().runtime.props.disabled).toBe(false);
      expect(h.render().workflow.props.disabled).toBe(false);
    },
  );

  it("surfaces latest selection failure and settles its dependent controls", async () => {
    const latest = optionsDeferred();
    const h = bindingHarness(vi.fn().mockReturnValue(latest.promise));
    h.render().project.props.onValueChange("A");
    latest.reject(new Error("active options failure"));
    await latest.settled();
    expect(hookCapture.error).toHaveBeenCalledExactlyOnceWith(
      "Could not load runtimes and workflows for project A: active options failure",
    );
    expect(h.state()).toEqual({
      project: "A",
      runtime: "",
      workflow: "",
      options: emptyOptions,
      pending: false,
    });
  });

  it("renders explicit empty binding labels and disables dependent selections", () => {
    const html = renderToStaticMarkup(
      createElement(SlackAddProjectForm, {
        projects: [{ id: "opaque-project-id", slug: "visible-project" }],
        pending: false,
        loadProjectOptions: vi.fn().mockResolvedValue({ runtimes: [], workflows: [] }),
        onCancel: vi.fn(),
        onSubmit: vi.fn().mockResolvedValue(undefined),
      }),
    );
    expect(html).toContain("Select a project");
    expect(html).toContain("Select a runtime");
    expect(html).toContain("Select a workflow");
    expect(html).not.toContain(">opaque-project-id<");
    const triggers = html.match(/<button[^>]*role="combobox"[^>]*>/g) ?? [];
    expect(triggers).toHaveLength(3);
    expect(triggers[0]).not.toContain('disabled=""');
    expect(triggers[1]).toContain('disabled=""');
    expect(triggers[2]).toContain('disabled=""');
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*>(?:<svg\b[^>]*>(?:<(?!\/svg>)[^>]*>)*<\/svg>)?Add project<\/button>/,
    );
  });

  it.each([
    ["in place of a picker", NoRuntimeAvailable],
    ["in a picker's open list", NoRuntimeOptions],
  ])("shares actionable no-runtime guidance across project binding forms (%s)", (_place, view) => {
    const html = renderToStaticMarkup(createElement(view, { testId: "empty-runtime" }));
    expect(html).toContain("No runtime available");
    expect(html).toContain(
      "Ask an admin to add a Shared runtime or dedicate one to you in this organization.",
    );
    expect(html).toContain('data-testid="empty-runtime"');
    // Only the open list shows the guidance as text of its own.
    expect(html.includes("sr-only")).toBe(view === NoRuntimeAvailable);
  });
  describe("Slack settings artifacts", () => {
    it("labels old rate-limit timestamps as historical, never recent", () => {
      const historical = slackRateLimitDisplay({
        rateLimitedAt: new Date("2026-01-01T00:00:00.000Z"),
        rateLimitedMinute: 42,
        recentlyRateLimited: false,
      });
      expect(historical.label).toBe("Historical rate limit");
      expect(historical.description).toContain("historical observation");
      expect(JSON.stringify(historical)).not.toContain("Recently rate-limited");

      const current = slackRateLimitDisplay({
        rateLimitedAt: new Date("2026-01-01T00:59:59.000Z"),
        rateLimitedMinute: null,
        recentlyRateLimited: true,
      });
      expect(current.label).toBe("Recently rate-limited");
    });

    it("disables every callback and manifest control while the server origin is unavailable", () => {
      const html = renderToStaticMarkup(
        createElement(SlackArtifactRows, {
          integrationId: "binding-id",
          externalPublicOrigin: null,
        }),
      );

      expect(html.match(/ disabled=""/g)).toHaveLength(4);
      expect(html).not.toContain("localhost");
      expect(html).not.toContain("/api/integrations/slack/binding-id");
    });

    it("enables every control with callback URLs from the server origin", () => {
      const html = renderToStaticMarkup(
        createElement(SlackArtifactRows, {
          integrationId: "binding-id",
          externalPublicOrigin: "https://public.example",
        }),
      );

      expect(html).not.toContain(' disabled="');
      expect(html).toContain("https://public.example/api/integrations/slack/binding-id/events");
      expect(html).toContain(
        "https://public.example/api/integrations/slack/binding-id/interactivity",
      );
    });

    /**
     * A bare strip of buttons could not say that the manifest, the events URL and
     * the interactivity URL each go to a DIFFERENT page of the Slack app config.
     * One labelled row each is what carries that.
     *
     * Rows are for artifacts ONLY. Delayed Events had a row here once and read as
     * a setting whose switch had gone missing — it is an errand, and lives in a
     * warning callout on step 4 instead.
     */
    it("gives every artifact its own labelled row, and nothing else a row", () => {
      const html = renderToStaticMarkup(
        createElement(SlackArtifactRows, {
          integrationId: "binding-id",
          externalPublicOrigin: "https://public.example",
        }),
      );

      for (const testId of [
        "settings-slack-manifest-row",
        "settings-slack-verify-request-url",
        "settings-slack-interactivity-row",
      ]) {
        expect(html).toContain(testId);
      }
      expect(html).toContain("App Manifest");
      expect(html).toContain("Event Subscriptions");
      expect(html).toContain("Interactivity &amp; Shortcuts");
      expect(html).not.toContain("Delayed Events");
      // The row label names the URL, so the button says only what it does.
      expect(html).not.toContain(">Events URL<");
      expect(html).not.toContain(">Interactivity URL<");
    });
  });

  describe("Slack install sequence", () => {
    /**
     * Step 1's manifest needs no server origin and no integration id — unlike
     * step 4's binding-specific manifest, it must never be disabled. If this
     * regresses to depending on server origin the way `SlackArtifactRows` does,
     * step 1 would show a disabled control before any connection exists,
     * recreating the exact chicken-and-egg this step exists to break.
     */
    it("offers the placeholder manifest from step 1, always enabled", () => {
      const html = renderToStaticMarkup(createElement(SlackPlaceholderManifestStep));

      expect(html).not.toContain(' disabled="');
      expect(html).toContain("settings-slack-copy-placeholder-manifest");
      expect(html).toContain("settings-slack-download-placeholder-manifest");
      expect(html).toContain("Step 1");
    });

    /**
     * JSX drops the leading space of a text node that spans lines, so prose
     * wrapped around an inline `<a>`/`<strong>` silently renders as
     * "api.slack.com/appsfrom". It has now happened twice in this file's copy, so
     * every sentence that wraps an inline element is pinned across the join.
     *
     * Tags are stripped to NOTHING, not to a space: replacing them with a space
     * would reinsert the very character whose absence is the bug.
     */
    it.each([
      [
        createElement(SlackPlaceholderManifestStep),
        "On api.slack.com/apps, choose Create New App → From a manifest, then pick the workspace",
      ],
      [createElement(SlackInstallAppStep), "From the same app page, install it to the workspace"],
      [
        createElement(SlackApplyManifestStep, {
          integrationId: "binding-id",
          externalPublicOrigin: "https://public.example",
        }),
        "Paste it into api.slack.com/apps → your app → Features → App Manifest",
      ],
      [
        createElement(SlackApplyManifestStep, {
          integrationId: "binding-id",
          externalPublicOrigin: "https://public.example",
        }),
        "Before leaving Event Subscriptions, turn on Delayed Events.",
      ],
      [
        createElement(SlackRequestUrlsSection, {
          integrationId: "binding-id",
          externalPublicOrigin: "https://public.example",
        }),
        "Apply them on api.slack.com/apps again whenever",
      ],
    ])("keeps the spaces around inline elements (case %#)", (element, phrase) => {
      const text = renderToStaticMarkup(element)
        .replaceAll(/<[^>]+>/g, "")
        .replaceAll("&#x27;", "'")
        .replaceAll("&amp;", "&")
        // Rendered prose carries the source's own newlines and indentation.
        .replaceAll(/\s+/g, " ");
      expect(text).toContain(phrase);
    });

    /**
     * Step 4 carries the Delayed Events errand alongside the Request URLs.
     *
     * It must stay a WARNING, never a row: as a labelled row with an empty
     * control slot it read as a setting whose switch had gone missing, when it is
     * an errand unc cannot perform and cannot read back.
     */
    it("carries the Delayed Events errand as a warning, not a settings row", () => {
      const html = renderToStaticMarkup(
        createElement(SlackApplyManifestStep, {
          integrationId: "binding-id",
          externalPublicOrigin: "https://public.example",
        }),
      );

      expect(html).toContain("settings-slack-delayed-events");
      expect(html).toContain('role="note"');
      expect(html).toContain("tone-attention");
      // The artifact rows are still rows, and still name their own pages.
      expect(html).toContain("settings-slack-verify-request-url");
      expect(html).toContain("Request URL");
    });

    /**
     * Manage is not the tutorial. It carries the same artifacts for as long as
     * the connection lives — the public origin can change under it — but a step
     * number there would claim a sequence this screen does not run.
     */
    it("hands out the same artifacts on Manage without numbering them", () => {
      const html = renderToStaticMarkup(
        createElement(SlackRequestUrlsSection, {
          integrationId: "binding-id",
          externalPublicOrigin: "https://public.example",
        }),
      );

      expect(html).toContain("https://public.example/api/integrations/slack/binding-id/events");
      expect(html).not.toMatch(/Step \d/);
    });

    it("waits for a real event rather than declaring step 6 done", () => {
      const waiting = renderToStaticMarkup(createElement(SlackMentionStep, { received: false }));
      expect(waiting).toContain("settings-slack-awaiting-event");
      expect(waiting).not.toContain("Setup complete");

      const done = renderToStaticMarkup(createElement(SlackMentionStep, { received: true }));
      expect(done).toContain("Setup complete");
      expect(done).not.toContain("settings-slack-awaiting-event");
    });

    /**
     * A token that works proves unc can CALL Slack; it says nothing about Slack
     * reaching unc, and a connection missing the second half is not "Connected"
     * in any sense an admin acts on. The chip has to agree with the button beside
     * it, which opens the wizard rather than a management screen.
     */
    it("never reports a workspace Slack has not reached as connected", () => {
      const incomplete = integrationStatusPresentation("setup_incomplete");
      expect(incomplete.label).toBe("Incomplete");
      expect(incomplete.tone).toBe("attention");
      expect(incomplete.reason).toMatch(/never delivered an event/i);
      expect(incomplete.label).not.toMatch(/connected/i);
      // The Health column has no room to spare — see the label's own comment.
      // Anything longer than the widest chip already there scrolls the table.
      expect(incomplete.label.length).toBeLessThanOrEqual(
        integrationStatusPresentation("unchecked").label.length,
      );
      // The credential verdict itself is untouched and still means what it said.
      expect(integrationStatusPresentation("connected").label).toBe("Connected");
    });

    it("maps runtime bind rejections to distinct actionable copy", () => {
      expect(bindRejectionMessage("no_runtime_bound")).toBe("Choose a runtime for this binding.");
      expect(bindRejectionMessage("models_unavailable")).toMatch(/This runtime lacks models/);
      expect(bindRejectionMessage("models_unavailable: Coder (claude/opus)")).toContain(
        "Coder (claude/opus)",
      );
      expect(bindRejectionMessage("runtime_ineligible")).toContain("Choose a Shared runtime");
      expect(bindRejectionMessage("workflow_not_in_project")).toMatch(/does not belong/);
      const reasons = [
        "no_runtime_bound",
        "models_unavailable",
        "runtime_ineligible",
        "workflow_not_in_project",
      ];
      expect(new Set(reasons.map(bindRejectionMessage)).size).toBe(reasons.length);
      expect(bindRejectionMessage("some_future_reason")).toBe("some_future_reason");
    });

    it("names every atomic rotation consequence without implying routing changes", () => {
      const html = renderToStaticMarkup(createElement(SlackRotationSafetyNotice));

      expect(html).toContain("replaces both the bot token and signing secret");
      expect(html).toContain("stale app and self-identity state");
      expect(html).toContain("entire previous collision result");
      expect(html).toContain("re-enables the workspace only after Slack validates");
      expect(html).toContain("Runtime and workflow routing do not change");
    });

    it("describes disconnect as a retained, remotely observable drain", () => {
      const html = renderToStaticMarkup(createElement(SlackDisconnectSafetyNotice));

      expect(html).toContain("disables every project binding");
      expect(html).toContain("Live Slack conversations are completed");
      expect(html).toContain("unc history is retained");
      expect(html).toContain("Remote Slack canvases may remain");
      expect(html).not.toContain("deleted");
    });
  });

  describe("Slack connect failures", () => {
    it("sends the admin to the thing that is actually wrong", () => {
      // Slack's own `auth.test` codes reach the UI verbatim, and most of them are
      // not about what was typed into the form.
      expect(slackConnectFailureMessage("account_inactive")).toMatch(/deactivated/i);
      expect(slackConnectFailureMessage("account_inactive")).toMatch(/reinstall the app/i);
      expect(slackConnectFailureMessage("token_revoked")).toMatch(/revoked/i);
      expect(slackConnectFailureMessage("invalid_auth")).toMatch(/xoxb-/);
      expect(slackConnectFailureMessage("workspace_token_mismatch")).toMatch(
        /different workspace/i,
      );
      expect(slackConnectFailureMessage("missing_scope")).toMatch(/scope/i);
      expect(slackConnectFailureMessage("workspace_already_connected")).toMatch(
        /already connected/i,
      );
    });

    it("only blames the entered fields when the reason is unknown", () => {
      const generic = "Slack could not be connected. Check the workspace ID and credentials.";
      expect(slackConnectFailureMessage("slack_auth_failed")).toBe(generic);
      expect(slackConnectFailureMessage("some_future_slack_code")).toBe(generic);
      // Every mapped code must say something else, or the mapping is decoration.
      for (const code of [
        "account_inactive",
        "token_revoked",
        "invalid_auth",
        "not_authed",
        "workspace_token_mismatch",
        "missing_scope",
        "workspace_already_connected",
      ]) {
        expect(slackConnectFailureMessage(code)).not.toBe(generic);
      }
    });
  });
});

describe("project-settings-tabs", () => {
  describe("project settings tab routing", () => {
    it("opens Behavior and Models directly and does not alias Rules", () => {
      expect(resolveProjectSettingsTab("behavior")).toBe("behavior");
      expect(resolveProjectSettingsTab("models")).toBe("models");
      expect(resolveProjectSettingsTab("tasks")).toBe("tasks");
      expect(resolveProjectSettingsTab("rules")).toBe("general");
    });

    it("keeps unrelated legacy aliases and the hub memory fallback", () => {
      expect(resolveProjectSettingsTab("roles")).toBe("workflows");
      expect(resolveProjectSettingsTab("connections")).toBe("integrations");
      expect(resolveProjectSettingsTab("memories")).toBe("memories");
    });
  });
});

describe("integration-settings-views", () => {
  const nonHealthyAccountStatuses = [
    "oauth_disconnected",
    "unchecked",
    "credentials_invalid",
    "uninstalled",
    "tokens_revoked",
    "disconnected",
  ] as const satisfies readonly AccountIntegrationStatus[];

  const integrations: AccountIntegrationView[] = [
    {
      id: "slack-1",
      provider: "slack",
      status: "connected",
      selectedProjectCount: 2,
      totalProjectCount: 3,
      accessRevision: 4,
      workspaceId: "T123",
      workspaceName: "Acme",
      externalPublicOrigin: "https://unc.example.test",
      events: { status: "never_received" },
      resultCards: null,
      healthCheckedAt: new Date("2026-01-02T03:04:05.000Z"),
      healthError: null,
      rateLimit: { label: "No rate limit recorded", description: "" },
      selfServeClaimEnabled: true,
      defaultProjectId: "project-a",
      defaultProjectSlug: "alpha",
      bindings: [],
    },
    {
      id: "mcp-1",
      accountId: "account-1",
      bearerToken: null,
      staticHeaders: [],
      provider: "mcp",
      status: "oauth_disconnected",
      selectedProjectCount: 3,
      totalProjectCount: 3,
      accessRevision: 2,
      alias: "metabase",
      url: "https://metabase.example.test/mcp",
      authType: "oauth",
      oauthClientId: null,
      oauthScopes: null,
      accessMode: "all_projects",
      selectedProjectIds: [],
    },
  ];

  describe("account integration settings", () => {
    it("shows provider identity, health, access, and admin controls", () => {
      const html = renderToStaticMarkup(
        createElement(AccountIntegrationListView, {
          integrations,
          isLoading: false,
          canManage: true,
          onManage: vi.fn(),
          onAddMcp: vi.fn(),
          onConnectSlack: vi.fn(),
        }),
      );

      expect(html).toContain("settings-account-integrations");
      expect(html).toContain("Acme");
      expect(html).toContain("T123");
      expect(html).toContain("metabase");
      expect(html).toContain("Connected");
      expect(html).toContain("Reconnect");
      expect(html).toContain("2 of 3 projects");
      expect(html).toContain("All projects");
      // The default project is NOT here: it is one connection's routing detail,
      // only ever set for Slack, and the column it had cost the row the width
      // its action needed. It is read on the connection itself.
      expect(html).not.toContain("Starts new work in");
      expect(html).toContain("settings-add-integration");
      // The row is the control — there is no trailing button column. It has to
      // be reachable and announce its one action, or the whole surface becomes
      // mouse-only.
      expect(html).toContain("settings-integration-row-slack-1");
      expect(html).toContain('tabindex="0"');
      expect(html).toContain('aria-label="Manage Slack Acme"');
      expect(html).not.toContain("xoxb-");
    });

    it("does not render mutation controls for a member who cannot manage integrations", () => {
      const html = renderToStaticMarkup(
        createElement(AccountIntegrationListView, {
          integrations,
          isLoading: false,
          canManage: false,
          onManage: vi.fn(),
          onAddMcp: vi.fn(),
          onConnectSlack: vi.fn(),
        }),
      );

      expect(html).not.toContain("settings-add-integration");
      expect(html).not.toContain("settings-connect-slack");
      expect(html).not.toContain("settings-add-mcp");
      // A member sees the inventory, but the rows are inert: no focus stop, no
      // pointer affordance, and nothing announcing an action they cannot take.
      expect(html).toContain("settings-integration-row-slack-1");
      expect(html).not.toContain('tabindex="0"');
      expect(html).not.toContain('aria-label="Manage');
      expect(html).not.toContain("cursor-pointer");
    });

    it("gives every non-healthy state a concrete reason", () => {
      for (const status of nonHealthyAccountStatuses) {
        expect(integrationStatusPresentation(status).reason).not.toBeNull();
      }
      for (const status of ["binding_disabled", "binding_unconfigured"] as const) {
        expect(integrationStatusPresentation(status).reason).not.toBeNull();
      }
      expect(integrationStatusPresentation("connected").reason).toBeNull();
    });
  });

  describe("project integration settings", () => {
    it("renders the accessible subset as read-only project state", () => {
      const html = renderToStaticMarkup(
        createElement(ProjectIntegrationListView, {
          projectSlug: "alpha",
          accountSlug: "acme",
          totalAccountIntegrations: 3,
          isLoading: false,
          onOpenOrganizationSettings: vi.fn(),
          integrations: [
            {
              id: "slack-1",
              provider: "slack",
              status: "connected",
              workspaceId: "T123",
              workspaceName: "Acme",
              runtimeName: "Primary",
              workflowName: "Conversational",
              isDefaultProject: true,
            },
            {
              id: "mcp-1",
              provider: "mcp",
              status: "oauth_disconnected",
              alias: "metabase",
              url: "https://metabase.example.test/mcp",
            },
          ],
        }),
      );

      expect(html).toContain("settings-project-integrations");
      expect(html).toContain("Primary");
      expect(html).not.toContain("Primary queue");
      expect(html).toContain("Conversational");
      expect(html).toContain("new work starts here");
      expect(html).toContain("The OAuth connection is missing or expired");
      expect(html).not.toContain("settings-connect-slack");
      expect(html).not.toContain("settings-add-mcp");
      expect(html).not.toContain("settings-integration-manage-");
    });

    it("keeps a missing runtime visible as needing configuration", () => {
      const html = renderToStaticMarkup(
        createElement(ProjectIntegrationListView, {
          projectSlug: "alpha",
          accountSlug: "acme",
          totalAccountIntegrations: 1,
          isLoading: false,
          onOpenOrganizationSettings: vi.fn(),
          integrations: [
            {
              id: "slack-null-runtime",
              provider: "slack",
              status: "connected",
              runtimeName: null,
              workflowName: "Conversational",
            },
          ],
        }),
      );
      expect(html).toContain("Needs a runtime");
      expect(html).toContain("Conversational");
    });

    it("names the account restriction when no integration reaches the project", () => {
      const html = renderToStaticMarkup(
        createElement(ProjectIntegrationListView, {
          projectSlug: "alpha",
          accountSlug: "acme",
          integrations: [],
          totalAccountIntegrations: 2,
          isLoading: false,
          onOpenOrganizationSettings: vi.fn(),
        }),
      );

      expect(html).toContain("No integrations reach this project");
      expect(html).toContain("acme has 2 connections");
      expect(html).toContain("do not include alpha");
    });
  });
});

describe("stdio MCP integration presentation", () => {
  const integration: McpAccountIntegrationView = {
    id: "stdio-1",
    accountId: "account-1",
    provider: "mcp",
    status: "connected",
    selectedProjectCount: 0,
    totalProjectCount: 0,
    accessRevision: 1,
    alias: "fetch",
    transport: "stdio",
    command: "uvx",
    package: "pkg[extra]==1.2.0",
    args: ["--mode", "two words", ""],
    env: [
      { name: "Api_Token", last4: "1234" },
      { name: "OTHER", last4: null },
    ],
    url: "",
    authType: "none",
    oauthClientId: null,
    oauthScopes: null,
    bearerToken: null,
    staticHeaders: [],
    accessMode: "all_projects",
    selectedProjectIds: [],
  };
  it.each(["npx", "uvx"] as const)(
    "renders a URL-less %s row with launcher/package subtitle",
    (command) => {
      const html = renderToStaticMarkup(
        createElement(AccountIntegrationListView, {
          integrations: [{ ...integration, command }],
          isLoading: false,
          canManage: true,
          onManage: vi.fn(),
          onAddMcp: vi.fn(),
          onConnectSlack: vi.fn(),
        }),
      );
      expect(html).toContain(`title="${command} pkg[extra]==1.2.0"`);
      expect(html).toContain('aria-label="Manage fetch"');
      expect(html).not.toContain("https://");
      expect(html).not.toContain("OAuth");
    },
  );
  it("renders launcher, package, args and redacted env without HTTP or OAuth controls", () => {
    const html = renderToStaticMarkup(
      createElement(McpConnectionDetailView, {
        integration,
        projects: [],
        actions: {
          accessSource: {
            read: () => ({
              accessMode: integration.accessMode,
              grantedProjectIds: integration.selectedProjectIds,
              accessRevision: integration.accessRevision,
            }),
            refresh: vi.fn(() => Promise.resolve()),
          },
          previewAccess: vi.fn(() => Promise.resolve({ accessRevision: 1, affected: [] })),
          saveAccess: vi.fn(() => Promise.resolve()),
          connectOAuth: vi.fn(() => Promise.resolve()),
          revokeOAuth: vi.fn(() => Promise.resolve()),
          reconnectIntegration: vi.fn(() => Promise.resolve()),
          editServer: vi.fn(() => Promise.resolve()),
          disconnect: vi.fn(() => Promise.resolve()),
          removeServer: vi.fn(() => Promise.resolve()),
        },
      }),
    );
    for (const text of [
      "Launcher",
      "uvx",
      "Package",
      "pkg[extra]==1.2.0",
      "Arguments",
      "--mode",
      "two words",
      "&quot;&quot;",
      "Environment variables",
      "Api_Token: ••••1234",
      "OTHER: ••••",
    ])
      expect(html).toContain(text);
    for (const text of [
      "OAuth",
      "Reconnect OAuth",
      "Disconnect OAuth",
      "Static headers",
      "Stored credentials",
      "Authentication",
      ">URL<",
    ])
      expect(html).not.toContain(text);
  });
});

describe("binding runtime ownership labels", () => {
  it("keeps Shared and Dedicated runtimes with equal names distinguishable", () => {
    const assignee = { id: "assignee", name: "Alice", email: "alice@example.test" };
    const members = new Map([[assignee.id, assignee]]);
    const shared = runtimePresentation({ assigneeUserId: null }, members);
    const dedicated = runtimePresentation({ assigneeUserId: assignee.id }, members);
    expect(shared).toEqual({ kind: "shared", assignee: null });
    expect(dedicated).toEqual({ kind: "dedicated", assignee });
    expect(runtimeChoiceLabel({ name: "Same machine", ...shared })).toBe("Same machine (Shared)");
    expect(runtimeChoiceLabel({ name: "Same machine", ...dedicated })).toBe(
      "Same machine (Dedicated)",
    );
  });
  it.each(["integration-settings-views", "forge-automation"])(
    "%s renders runtime options with their owner labels",
    async (name) => {
      const source = await readFile(
        new URL(`../../src/components/settings/${name}.tsx`, import.meta.url),
        "utf8",
      );
      expect(source).toContain("runtimeChoiceLabel");
      expect(source).toMatch(/runtimeChoiceLabel\((?:row|option)\)/);
    },
  );
  it.each(["slack-setup-wizard", "account-integrations-settings"])(
    "%s retains runtime ownership when loading choices",
    async (name) => {
      const source = await readFile(
        new URL(`../../src/components/settings/${name}.tsx`, import.meta.url),
        "utf8",
      );
      expect(source).toContain("kind");
      expect(source).toContain("assignee");
    },
  );
});
