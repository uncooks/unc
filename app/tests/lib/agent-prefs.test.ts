import { describe, expect, it } from "vitest";
import { parseAgentPrefs, defaultAgentPrefs, resolveSetupAgentPrefs } from "@/lib/agent-prefs";
import {
  aggregateAvailableAdapters,
  matchingCatalogModels,
  groupCatalogModels,
  pickerModelSections,
} from "@/lib/available-adapters";
import { type RuntimeAdapterEntry, type RuntimeModelEntry } from "@/server/db/json-types";
import {
  harnessSettingsSchema,
  resolveHarnessSettings,
  resolvePromptOutputStyle,
} from "@/lib/harness-settings";
import { buildAgentColorMap, coordinatorSenderColor, senderInitials } from "@/components/agent-tag";

describe("matching catalog models", () => {
  const runtimes: { status: string; availableAdapters: RuntimeAdapterEntry[] }[] = [
    {
      status: "connected",
      availableAdapters: [
        {
          id: "codex",
          name: "Codex",
          models: [
            { efforts: [], id: "gpt-6-sol" },
            { efforts: [], id: "gpt-6-luna" },
          ],
        },
      ],
    },
    {
      status: "disconnected",
      availableAdapters: [
        {
          id: "codex",
          name: "Codex",
          models: [
            { efforts: [], id: "gpt-6-sol" },
            { efforts: [], id: "gpt-6-astra" },
            { efforts: [], id: "sol" },
          ],
        },
        { id: "opencode", name: "OpenCode", models: [{ efforts: [], id: "gpt-6-sol" }] },
      ],
    },
  ];

  it("unions offline catalogs, deduplicates per adapter, and sorts matching IDs", () => {
    const expected = [
      { adapterId: "codex", modelId: "gpt-6-astra" },
      { adapterId: "codex", modelId: "gpt-6-sol" },
      { adapterId: "codex", modelId: "sol" },
      { adapterId: "opencode", modelId: "gpt-6-sol" },
    ];
    expect(matchingCatalogModels(runtimes, " SOL, astra, sol, ")).toEqual(expected);
    expect(matchingCatalogModels([...runtimes].reverse(), "sol, astra")).toEqual(expected);
  });

  it("supports blank, unmatched, and empty catalogs", () => {
    expect(matchingCatalogModels(runtimes, "")).toHaveLength(5);
    expect(matchingCatalogModels(runtimes, "sol*")).toEqual([]);
    expect(matchingCatalogModels([], "sol, astra")).toEqual([]);
  });
});

describe("agent-prefs", () => {
  /**
   * A stored prefs blob with no `effort` key parses without error and yields
   * `effort: undefined`, deferring to the adapter or CLI default.
   */

  describe("parseAgentPrefs — effort", () => {
    it("returns effort: undefined for a legacy prefs blob with no effort key", () => {
      const raw = JSON.stringify({ runtimeId: "rt-1", adapterId: "claude", model: "opus" });
      const prefs = parseAgentPrefs(raw);
      expect(prefs.effort).toBeUndefined();
      expect(prefs.model).toBe("opus");
      expect(prefs.adapterId).toBe("claude");
    });

    it("parses a string effort through", () => {
      const raw = JSON.stringify({
        runtimeId: "rt-1",
        adapterId: "claude",
        model: "opus",
        effort: "high",
      });
      const prefs = parseAgentPrefs(raw);
      expect(prefs.effort).toBe("high");
    });

    it("drops a non-string effort rather than throwing", () => {
      const raw = JSON.stringify({
        runtimeId: "rt-1",
        adapterId: "claude",
        model: "opus",
        effort: 5,
      });
      const prefs = parseAgentPrefs(raw);
      expect(prefs.effort).toBeUndefined();
    });

    it("drops a null effort", () => {
      const raw = JSON.stringify({
        runtimeId: "rt-1",
        adapterId: "claude",
        model: "opus",
        effort: null,
      });
      const prefs = parseAgentPrefs(raw);
      expect(prefs.effort).toBeUndefined();
    });

    it("null raw input returns defaultAgentPrefs (still no effort)", () => {
      const prefs = parseAgentPrefs(null);
      expect(prefs).toEqual(defaultAgentPrefs);
      expect(prefs.effort).toBeUndefined();
    });

    it("malformed JSON falls back to defaultAgentPrefs without throwing", () => {
      const prefs = parseAgentPrefs("{not json");
      expect(prefs).toEqual(defaultAgentPrefs);
    });
  });
});

describe("setup-agent-prefs", () => {
  /**
   * `resolveSetupAgentPrefs` decides when task setup's Go button has the
   * workflow's coordinator config to start with. Go stays disabled while it
   * returns null.
   */

  const coordinator = { type: "opencode", model: "fake/scripted", effort: "high" };

  describe("resolveSetupAgentPrefs", () => {
    it("waits for the workflow", () => {
      expect(
        resolveSetupAgentPrefs({
          workflowSettled: false,
          savedRuntimePref: { runtimeId: "rt-1" },
          savedRuntimePrefFailed: false,
          coordinator,
        }),
      ).toBeNull();
    });

    it("waits for the saved runtime preference while it loads", () => {
      expect(
        resolveSetupAgentPrefs({
          workflowSettled: true,
          savedRuntimePref: undefined,
          savedRuntimePrefFailed: false,
          coordinator,
        }),
      ).toBeNull();
    });

    it("takes the coordinator config and the saved runtime", () => {
      expect(
        resolveSetupAgentPrefs({
          workflowSettled: true,
          savedRuntimePref: { runtimeId: "rt-1" },
          savedRuntimePrefFailed: false,
          coordinator,
        }),
      ).toEqual({
        runtimeId: "rt-1",
        adapterId: "opencode",
        model: "fake/scripted",
        effort: "high",
      });
    });

    it("treats a failed runtime preference query as none saved", () => {
      expect(
        resolveSetupAgentPrefs({
          workflowSettled: true,
          savedRuntimePref: undefined,
          savedRuntimePrefFailed: true,
          coordinator,
        }),
      ).toEqual({ runtimeId: null, adapterId: "opencode", model: "fake/scripted", effort: "high" });
    });

    it("falls back to the default adapter without a coordinator config", () => {
      expect(
        resolveSetupAgentPrefs({
          workflowSettled: true,
          savedRuntimePref: { runtimeId: null },
          savedRuntimePrefFailed: false,
          coordinator: null,
        }),
      ).toEqual({ ...defaultAgentPrefs, effort: undefined });
    });
  });
});

describe("available-adapters", () => {
  describe("cached adapter aggregation", () => {
    it("includes offline-only adapters and preserves family metadata and launch limits", () => {
      const model = {
        id: "sol",
        family: "sol",
        version: "6",
        label: "Sol",
        resolvesTo: "gpt-6-sol",
        contextLength: 272_000,
        outputLimit: 32_000,
        efforts: ["low", "high"],
      };
      const runtimes: {
        socketConnected: boolean;
        availableAdapters: readonly RuntimeAdapterEntry[];
      }[] = [
        {
          socketConnected: true,
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
          ],
        },
        {
          socketConnected: false,
          availableAdapters: [
            {
              id: "codex",
              name: "Codex",
              models: [
                model,
                { efforts: [], id: "gpt-6-sol", family: "sol", version: "6", label: "Sol 6" },
              ],
            },
          ],
        },
      ];
      const before = structuredClone(runtimes);
      expect(aggregateAvailableAdapters(runtimes)).toEqual([
        { id: "claude", name: "Claude", models: [{ id: "opus", efforts: undefined }] },
        {
          id: "codex",
          name: "Codex",
          models: [
            model,
            {
              id: "gpt-6-sol",
              family: "sol",
              version: "6",
              label: "Sol 6",
              efforts: undefined,
            },
          ],
        },
      ]);
      expect(runtimes).toEqual(before);
    });

    it("deduplicates within each adapter, intersects efforts across online and offline advertisements, and keeps latest metadata", () => {
      const runtimes: {
        socketConnected: boolean;
        availableAdapters: readonly RuntimeAdapterEntry[];
      }[] = [
        {
          socketConnected: true,
          availableAdapters: [
            {
              id: "codex",
              name: "Codex",
              models: [
                {
                  id: "sol",
                  family: "sol",
                  version: "6",
                  label: "Sol",
                  resolvesTo: "gpt-6-sol",
                  contextLength: 200_000,
                  efforts: ["low", "high", "high"],
                },
                { id: "only-here", efforts: ["high"] },
              ],
            },
          ],
        },
        {
          socketConnected: false,
          availableAdapters: [
            {
              id: "codex",
              name: "Codex latest",
              models: [
                {
                  id: "sol",
                  family: "sol",
                  version: "6.1",
                  label: "Sol latest",
                  resolvesTo: "gpt-6.1-sol",
                  contextLength: 272_000,
                  outputLimit: 32_000,
                  efforts: ["high", "xhigh"],
                },
              ],
            },
            { id: "claude", name: "Claude", models: [{ id: "sol", efforts: ["low"] }] },
          ],
        },
      ];
      expect(aggregateAvailableAdapters(runtimes)).toEqual([
        {
          id: "codex",
          name: "Codex",
          models: [
            {
              id: "sol",
              family: "sol",
              version: "6.1",
              label: "Sol latest",
              resolvesTo: "gpt-6.1-sol",
              contextLength: 272_000,
              outputLimit: 32_000,
              efforts: ["high"],
            },
            { id: "only-here", efforts: ["high"] },
          ],
        },
        { id: "claude", name: "Claude", models: [{ id: "sol", efforts: ["low"] }] },
      ]);
    });

    it.each([
      { name: "absent", efforts: undefined },
      { name: "empty", efforts: [] },
      { name: "disjoint", efforts: ["low"] },
    ])("offers no effort for $name advertisements", ({ efforts }) => {
      expect(
        aggregateAvailableAdapters([
          {
            availableAdapters: [
              { id: "codex", name: "Codex", models: [{ id: "sol", efforts: ["high"] }] },
            ],
          },
          { availableAdapters: [{ id: "codex", name: "Codex", models: [{ id: "sol", efforts }] }] },
        ])[0]?.models[0]?.efforts,
      ).toBeUndefined();
    });

    it("handles empty runtime and adapter catalogs without manufacturing models", () => {
      expect(aggregateAvailableAdapters([])).toEqual([]);
      expect(aggregateAvailableAdapters([{ availableAdapters: [] }])).toEqual([]);
      expect(
        aggregateAvailableAdapters([
          { availableAdapters: [{ id: "codex", name: "Codex", models: [] }] },
        ]),
      ).toEqual([{ id: "codex", name: "Codex", models: [] }]);
    });
  });

  describe("catalog family ordering", () => {
    it("groups aliases before numerically ordered versions while retaining standalone order", () => {
      const models: RuntimeModelEntry[] = [
        { id: "standalone-first", label: "First" },
        { id: "gpt-6.2-sol", family: "sol", version: "6.2", label: "Sol 6.2" },
        { id: "standalone-second" },
        { id: "gpt-6.10-sol", family: "sol", version: "6.10", label: "Sol 6.10" },
        { id: "sol", family: "sol", version: "6.10", resolvesTo: "gpt-6.10-sol", label: "Sol" },
        { id: "claude-opus-4-8", family: "opus", version: "4.8", label: "Opus 4.8" },
        { id: "opus", family: "opus", label: "Opus" },
      ];
      const before = structuredClone(models);
      expect(groupCatalogModels(models).map((model) => model.id)).toEqual([
        "standalone-first",
        "sol",
        "gpt-6.10-sol",
        "gpt-6.2-sol",
        "standalone-second",
        "opus",
        "claude-opus-4-8",
      ]);
      expect(models).toEqual(before);
      expect(groupCatalogModels([])).toEqual([]);
    });
  });

  describe("picker model sections", () => {
    it("lists provider-scoped OpenCode families on top and their pinned versions below", () => {
      // Shape produced by the runtime's opencode family builder.
      const models: RuntimeModelEntry[] = [
        {
          id: "anthropic/opus",
          family: "anthropic/opus",
          version: "5.5",
          resolvesTo: "anthropic/claude-opus-5-5",
        },
        { id: "anthropic/claude-opus-5-5", family: "anthropic/opus", version: "5.5" },
        { id: "anthropic/claude-opus-5", family: "anthropic/opus", version: "5" },
        {
          id: "github-copilot/opus",
          family: "github-copilot/opus",
          version: "5",
          resolvesTo: "github-copilot/claude-opus-5",
        },
        { id: "github-copilot/claude-opus-5", family: "github-copilot/opus", version: "5" },
        {
          id: "zai-coding-plan/glm",
          family: "zai-coding-plan/glm",
          version: "5.3",
          resolvesTo: "zai-coding-plan/glm-5.3",
        },
        { id: "zai-coding-plan/glm-5.3", family: "zai-coding-plan/glm", version: "5.3" },
        { id: "openai/gpt-5.5" },
        { id: "zai-coding-plan/glm-4.5v" },
      ];
      expect(pickerModelSections(models)).toEqual([
        {
          id: "latest",
          items: [
            "anthropic/opus",
            "github-copilot/opus",
            "zai-coding-plan/glm",
            "openai/gpt-5.5",
            "zai-coding-plan/glm-4.5v",
          ],
        },
        {
          id: "pinned",
          items: [
            "anthropic/claude-opus-5-5",
            "anthropic/claude-opus-5",
            "github-copilot/claude-opus-5",
            "zai-coding-plan/glm-5.3",
          ],
        },
      ]);
    });

    it("keeps a lone unknown model selectable under latest", () => {
      expect(pickerModelSections([{ id: "custom/model" }])).toEqual([
        { id: "latest", items: ["custom/model"] },
        { id: "pinned", items: [] },
      ]);
    });
  });
});

describe("harness-settings", () => {
  describe("harness settings", () => {
    it("resolves fixed-off features and adapter defaults for an unset project", () => {
      expect(resolveHarnessSettings(null, "claude").options).toMatchObject({
        autoMemory: false,
        remoteControl: false,
        agentView: false,
        workflows: false,
        artifacts: false,
        commitAttribution: true,
      });
      expect(resolveHarnessSettings(null, "codex").options).toEqual({
        memory: false,
        startupUpdateCheck: false,
      });
      expect(resolveHarnessSettings(null, "opencode").options).toEqual({
        sharing: false,
        snapshots: false,
        autoUpdate: false,
      });
    });

    it("sends the native AskUserQuestion option only when the project enables it", () => {
      expect(resolveHarnessSettings(null, "claude").options).not.toHaveProperty("askUserQuestion");
      expect(
        resolveHarnessSettings({ version: 1, claude: { askUserQuestion: false } }, "claude")
          .options,
      ).not.toHaveProperty("askUserQuestion");
      expect(
        resolveHarnessSettings({ version: 1, claude: { askUserQuestion: true } }, "claude").options
          .askUserQuestion,
      ).toBe(true);
      expect(
        harnessSettingsSchema.safeParse({ version: 1, codex: { askUserQuestion: true } }).success,
      ).toBe(false);
    });

    it("sends built-in surface options only when the project enables them", () => {
      const keys = {
        claude: ["bundledSkills", "claudeAiSync", "sessionTools"],
        codex: ["multiAgent", "apps", "bundledSkills"],
        opencode: ["externalSkills"],
      } as const;
      for (const [adapter, options] of Object.entries(keys) as [
        keyof typeof keys,
        readonly string[],
      ][]) {
        const off = resolveHarnessSettings(
          { version: 1, [adapter]: Object.fromEntries(options.map((key) => [key, false])) },
          adapter,
        ).options;
        const on = resolveHarnessSettings(
          { version: 1, [adapter]: Object.fromEntries(options.map((key) => [key, true])) },
          adapter,
        ).options;
        for (const key of options) {
          expect(resolveHarnessSettings(null, adapter).options).not.toHaveProperty(key);
          expect(off).not.toHaveProperty(key);
          expect(on[key]).toBe(true);
        }
      }
      expect(
        harnessSettingsSchema.safeParse({ version: 1, opencode: { multiAgent: true } }).success,
      ).toBe(false);
      for (const adapter of ["codex", "opencode"] as const) {
        expect(
          harnessSettingsSchema.safeParse({ version: 1, [adapter]: { sessionTools: true } })
            .success,
        ).toBe(false);
      }
    });

    it("keeps an Advanced OpenCode external-skills env value valid for every adapter", () => {
      const stored = {
        version: 1,
        opencode: { env: { OPENCODE_DISABLE_EXTERNAL_SKILLS: "1" } },
      } as const;
      expect(harnessSettingsSchema.safeParse(stored).success).toBe(true);
      expect(resolveHarnessSettings(stored, "opencode").env).toEqual({
        OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
      });
      expect(resolveHarnessSettings(stored, "claude").env).toEqual({});
      expect(resolveHarnessSettings(stored, "codex").env).toEqual({});
    });

    it("resolves Codex verbosity natively and Claude/OpenCode output style for the prompt", () => {
      const stored = harnessSettingsSchema.parse({
        version: 1,
        claude: { outputStyle: "concise" },
        opencode: { outputStyle: "explanatory" },
        codex: {
          verbosity: "high",
          native: { model_verbosity: "low", hide_agent_reasoning: true },
        },
      });
      expect(resolveHarnessSettings(stored, "codex").native).toEqual({
        model_verbosity: "high",
        hide_agent_reasoning: true,
      });
      expect(resolvePromptOutputStyle(stored, "claude")).toBe("concise");
      expect(resolvePromptOutputStyle(stored, "opencode")).toBe("explanatory");
      expect(resolvePromptOutputStyle(stored, "codex")).toBe("default");
      expect(resolvePromptOutputStyle(null, "claude")).toBe("default");
      expect(resolveHarnessSettings(stored, "claude").native).toEqual({});

      const advanced = {
        version: 1,
        codex: { verbosity: "default", native: { model_verbosity: "low" } },
      } as const;
      expect(resolveHarnessSettings(advanced, "codex").native).toEqual({ model_verbosity: "low" });
      expect(resolveHarnessSettings(null, "codex").native).toEqual({});

      for (const value of [
        { version: 1, codex: { outputStyle: "concise" } },
        { version: 1, claude: { verbosity: "low" } },
        { version: 1, opencode: { verbosity: "low" } },
        { version: 1, claude: { outputStyle: "Learning" } },
        { version: 1, codex: { verbosity: "max" } },
      ]) {
        expect(harnessSettingsSchema.safeParse(value).success).toBe(false);
      }
    });

    it("keeps settings in their adapter and accepts native non-secret options", () => {
      const stored = harnessSettingsSchema.parse({
        version: 1,
        claude: {
          workflows: true,
          commitAttribution: false,
          env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8192" },
          args: ["--verbose"],
          native: { attribution: { commit: "Custom" } },
        },
        opencode: { snapshots: true },
      });
      expect(resolveHarnessSettings(stored, "claude")).toMatchObject({
        env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8192" },
        args: ["--verbose"],
        native: { attribution: { commit: "Custom" } },
        options: { workflows: true, commitAttribution: false },
      });
      expect(resolveHarnessSettings(stored, "opencode").options.snapshots).toBe(true);
      expect(resolveHarnessSettings(stored, "codex").args).toEqual([]);
    });

    it("rejects runtime-owned settings before storage and again at launch", () => {
      for (const value of [
        { version: 1, claude: { env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" } } },
        { version: 1, claude: { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "999999" } } },
        { version: 1, claude: { env: { GIT_AUTHOR_EMAIL: "other@example.com" } } },
        { version: 1, claude: { native: { disableRemoteControl: false } } },
        { version: 1, claude: { native: { disableAgentView: false } } },
        { version: 1, claude: { env: { CLAUDE_CODE_DISABLE_AGENT_VIEW: "0" } } },
        { version: 1, claude: { agentView: true } },
        { version: 1, claude: { native: { disableAllHooks: true } } },
        { version: 1, claude: { native: { allowManagedHooksOnly: true } } },
        { version: 1, codex: { native: { features: { memories: true } } } },
        { version: 1, codex: { native: { model_auto_compact_token_limit: 999999 } } },
        { version: 1, opencode: { native: { share: "manual" } } },
        { version: 1, opencode: { native: { autoshare: true } } },
        { version: 1, opencode: { native: { snapshot: true } } },
        { version: 1, opencode: { env: { OPENCODE_CONFIG_CONTENT: '{"share":"auto"}' } } },
        { version: 1, opencode: { env: { OPENCODE_PERMISSION: '{"bash":"allow"}' } } },
        { version: 1, opencode: { env: { OPENCODE_AUTH_CONTENT: "credential" } } },
        { version: 1, opencode: { env: { OPENCODE_SERVER_PASSWORD: "password" } } },
        { version: 1, opencode: { env: { OPENCODE_AUTO_SHARE: "1" } } },
        { version: 1, claude: { args: ["--mcp-config=other.json"] } },
        { version: 1, codex: { args: ["-cfeatures.memories=true"] } },
      ]) {
        expect(harnessSettingsSchema.safeParse(value).success).toBe(false);
        expect(() => resolveHarnessSettings(value as never, "claude")).toThrow();
      }
    });

    it("uses UTF-8 byte limits for env, args, native keys, and resolved launch payloads", () => {
      const candidates = [
        { version: 1, claude: { env: { LANG_NOTE: "é".repeat(3000) } } },
        { version: 1, claude: { args: ["é".repeat(600)] } },
        { version: 1, claude: { native: { ["é".repeat(65)]: true } } },
      ];
      for (const settings of candidates) {
        expect(harnessSettingsSchema.safeParse(settings).success).toBe(false);
      }
      const nearWireLimit = { version: 1, claude: { native: { blob: "x".repeat(32600) } } };
      expect(new TextEncoder().encode(JSON.stringify(nearWireLimit)).length).toBeLessThanOrEqual(
        32_768,
      );
      expect(harnessSettingsSchema.safeParse(nearWireLimit).success).toBe(false);
      expect(
        harnessSettingsSchema.safeParse({
          version: 1,
          claude: { env: { LANG_NOTE: "é".repeat(2048) } },
        }).success,
      ).toBe(true);
    });
  });
});

describe("agent-tag", () => {
  describe("senderInitials", () => {
    it("uses the first two letters for a single-word role", () => {
      expect(senderInitials("coordinator")).toBe("CO");
    });

    it("uses both parts of a hyphenated role", () => {
      expect(senderInitials("rust-dev")).toBe("RD");
    });

    it("keeps numeric wire-name suffixes distinguishable", () => {
      expect(senderInitials("ts_2")).toBe("T2");
    });
  });

  describe("buildAgentColorMap", () => {
    it("reserves a stable non-blue color for the coordinator", () => {
      const colors = buildAgentColorMap(
        new Map([
          [10, "coordinator"],
          [11, "rust-dev"],
        ]),
        10,
      );

      expect(colors.get(10)).toBe(coordinatorSenderColor);
      expect(colors.get(11)).not.toBe(coordinatorSenderColor);
    });
  });
});
