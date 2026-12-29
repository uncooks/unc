/**
 * Every `OpencodeAuth` ack shape, parsed strictly.
 *
 * The runtime answers on `CommandAck.result`, which is free-form JSON. These
 * schemas are the only thing between it and the UI, and they are `.strict()`
 * so a field the runtime renames shows up here rather than as a control that
 * silently stops working. The blocked arms matter most: a blocked mutation is
 * an ACCEPTED result, not a rejection, precisely because the view needs the
 * `entryId` it carries to offer the clear that unblocks it.
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  opencodeAuthBeginOauthResultSchema,
  opencodeAuthCancelResultSchema,
  opencodeAuthClearWriterResultSchema,
  opencodeAuthListResultSchema,
  opencodeAuthMutationResultSchema,
  opencodeAuthOauthProgressResultSchema,
} from "@/server/runtime/protocol";

const modelsSummarySchema = opencodeAuthMutationResultSchema.options[0].shape.models;

const opencodeAuthRefreshResultSchema = z.strictObject({
  status: z.literal("ok"),
  models: modelsSummarySchema,
});

/** Read entries from either successful acknowledgement fixture. */
const opencodeModelCarrierSchema = z.object({
  status: z.literal("ok"),
  models: z.object({ entries: modelsSummarySchema.shape.entries }),
});

const MODELS = {
  entries: [{ id: "zai-coding-plan/glm-4.7", contextLength: 204_800, efforts: [] }],
  count: 1,
  truncated: false,
  dropped: 0,
};

const BLOCKED_BY_OAUTH = {
  status: "blockedByOauthRefresh",
  oauthProviders: ["github-copilot"],
  writers: [
    {
      entryId: "runtime_1-agent_7-3-0191f1f0-0000-7000-8000-000000000000",
      runtimeId: "runtime_1",
      agentId: "agent_7",
      liveness: "unverifiable",
    },
  ],
  foreignProcesses: 0,
};

describe("opencode auth ack shapes", () => {
  it("parses a provider list with each credential source", () => {
    const parsed = opencodeAuthListResultSchema.parse({
      status: "ok",
      providers: [
        {
          id: "anthropic",
          name: "Anthropic",
          connected: true,
          credentialType: "oauth",
          source: "file",
          envVars: [],
          methods: [],
        },
        {
          id: "openrouter",
          name: "OpenRouter",
          connected: true,
          credentialType: null,
          source: "env",
          envVars: ["OPENROUTER_API_KEY"],
          methods: [],
        },
        {
          id: "openai",
          name: "OpenAI",
          connected: false,
          credentialType: null,
          source: "none",
          envVars: [],
          // Recorded verbatim from a live `GET /provider/auth` on opencode
          // 1.18.30: github-copilot's block, the only one that declares both
          // a select and a field conditional on its answer. A method that
          // declares nothing arrives with no `prompts` key at all, which the
          // runtime turns into an empty list.
          methods: [
            {
              index: 0,
              type: "oauth",
              label: "Login with GitHub Copilot",
              prompts: [
                {
                  type: "select",
                  key: "deploymentType",
                  message: "Select GitHub deployment type",
                  options: [
                    { label: "GitHub.com", value: "github.com", hint: "Public" },
                    {
                      label: "GitHub Enterprise",
                      value: "enterprise",
                      hint: "Data residency or self-hosted",
                    },
                  ],
                },
                {
                  type: "text",
                  key: "enterpriseUrl",
                  message: "Enter your GitHub Enterprise URL or domain",
                  placeholder: "company.ghe.com or https://company.ghe.com",
                  when: { key: "deploymentType", op: "eq", value: "enterprise" },
                },
              ],
            },
            { index: 1, type: "api", label: "Manually enter API Key", prompts: [] },
          ],
        },
      ],
      authContent: null,
      login: null,
    });
    expect(parsed.providers.map((p) => p.source)).toEqual(["file", "env", "none"]);
    // The `when` conditional is what lets the form hide a field until the
    // answer it depends on is given.
    expect(parsed.providers[2]?.methods[0]?.prompts[1]).toMatchObject({
      when: { key: "deploymentType", op: "eq", value: "enterprise" },
    });
  });

  it("carries an in-flight login and the auth-content read-only state", () => {
    const parsed = opencodeAuthListResultSchema.parse({
      status: "ok",
      providers: [],
      authContent: { providers: ["anthropic"], parseError: null },
      login: {
        provider: "github-copilot",
        mode: "auto",
        url: "https://github.com/login/device",
        instructions: "Enter code: CDEA-73DA",
      },
    });
    expect(parsed.authContent?.providers).toEqual(["anthropic"]);
    expect(parsed.login?.mode).toBe("auto");
  });

  it("reports an unparsable OPENCODE_AUTH_CONTENT without quoting it", () => {
    const parsed = opencodeAuthListResultSchema.parse({
      status: "ok",
      providers: [],
      authContent: { providers: [], parseError: "not valid JSON" },
      login: null,
    });
    expect(parsed.authContent?.parseError).toBe("not valid JSON");
  });

  it("rejects a provider row with an unknown field", () => {
    const result = opencodeAuthListResultSchema.safeParse({
      status: "ok",
      providers: [
        {
          id: "anthropic",
          name: "Anthropic",
          connected: true,
          credentialType: "oauth",
          source: "file",
          envVars: [],
          methods: [],
          key: "sk-this-must-never-be-sent-back",
        },
      ],
      authContent: null,
      login: null,
    });
    expect(result.success).toBe(false);
  });

  it("parses a successful credential change with its models", () => {
    const parsed = opencodeAuthMutationResultSchema.parse({
      status: "ok",
      provider: "zai-coding-plan",
      credentialType: "api",
      models: MODELS,
    });
    expect(parsed.status === "ok" && parsed.models.entries[0]?.id).toBe("zai-coding-plan/glm-4.7");
  });

  it("parses every blocked arm, and the oauth arm keeps the entryId the view clears", () => {
    const blocked = opencodeAuthMutationResultSchema.parse(BLOCKED_BY_OAUTH);
    expect(blocked.status).toBe("blockedByOauthRefresh");
    if (blocked.status !== "blockedByOauthRefresh") return;
    expect(blocked.writers[0]?.entryId).toBe(
      "runtime_1-agent_7-3-0191f1f0-0000-7000-8000-000000000000",
    );
    expect(blocked.writers[0]?.liveness).toBe("unverifiable");

    expect(
      opencodeAuthMutationResultSchema.parse({
        status: "blockedByAuthContent",
        providers: ["anthropic"],
      }).status,
    ).toBe("blockedByAuthContent");

    expect(
      opencodeAuthMutationResultSchema.parse({
        status: "blockedByLogin",
        holder: { provider: "github-copilot", mode: "code" },
      }).status,
    ).toBe("blockedByLogin");

    // A login held by another runtime process: the lock is the kernel's, so
    // there is a holder but no session here to describe.
    expect(
      opencodeAuthMutationResultSchema.parse({ status: "blockedByLogin", holder: null }).status,
    ).toBe("blockedByLogin");
  });

  it("counts a writer unc did not launch, which no entryId can unblock", () => {
    const blocked = opencodeAuthMutationResultSchema.parse({
      ...BLOCKED_BY_OAUTH,
      writers: [],
      foreignProcesses: 2,
    });
    expect(blocked.status === "blockedByOauthRefresh" && blocked.foreignProcesses).toBe(2);
  });

  it("parses both authorize outcomes", () => {
    const started = opencodeAuthBeginOauthResultSchema.parse({
      status: "ok",
      mode: "code",
      url: "https://accounts.example/authorize?code=1",
      instructions: null,
    });
    expect(started.status === "ok" && started.mode).toBe("code");

    const refused = opencodeAuthBeginOauthResultSchema.parse({
      status: "loopbackUnsupported",
      headlessMethod: { index: 1, label: "API key" },
    });
    expect(refused.status === "loopbackUnsupported" && refused.headlessMethod?.label).toBe(
      "API key",
    );

    // A provider whose only method binds a local port has nowhere to send the
    // user, and the refusal has to say so rather than name a method.
    expect(
      opencodeAuthBeginOauthResultSchema.parse({
        status: "loopbackUnsupported",
        headlessMethod: null,
      }).status,
    ).toBe("loopbackUnsupported");

    expect(opencodeAuthBeginOauthResultSchema.safeParse(BLOCKED_BY_OAUTH).success).toBe(true);
  });

  it("parses pending, each failure reason, and completion of a login", () => {
    expect(opencodeAuthOauthProgressResultSchema.parse({ status: "pending" }).status).toBe(
      "pending",
    );
    for (const reason of [
      "authorize_failed",
      "callback_failed",
      "code_rejected",
      "provider_unreachable",
      "timed_out",
      "cancelled",
      "env_changed",
    ]) {
      expect(opencodeAuthOauthProgressResultSchema.parse({ status: "failed", reason }).status).toBe(
        "failed",
      );
    }
    // Anything but the allowlist, so no provider response body can steer the
    // message the UI shows.
    expect(
      opencodeAuthOauthProgressResultSchema.safeParse({
        status: "failed",
        reason: "Bearer token rejected by https://api.example (key sk-abc)",
      }).success,
    ).toBe(false);
    expect(
      opencodeAuthOauthProgressResultSchema.parse({
        status: "ok",
        provider: "github-copilot",
        credentialType: "oauth",
        models: MODELS,
      }).status,
    ).toBe("ok");
  });

  it("parses the refresh, cancel and clear-writer results", () => {
    expect(
      opencodeAuthRefreshResultSchema.parse({ status: "ok", models: MODELS }).models.count,
    ).toBe(1);
    expect(opencodeAuthCancelResultSchema.parse({ status: "ok" }).status).toBe("ok");
    for (const outcome of ["cleared", "alive", "absent"]) {
      expect(opencodeAuthClearWriterResultSchema.parse({ status: "ok", outcome }).outcome).toBe(
        outcome,
      );
    }
    // `alive` is the one outcome that removed nothing, so an extra state the
    // UI does not know about must not slip through as a success.
    expect(
      opencodeAuthClearWriterResultSchema.safeParse({ status: "ok", outcome: "maybe" }).success,
    ).toBe(false);
  });

  it("reads the models out of any successful arm without knowing which op answered", () => {
    for (const result of [
      { status: "ok", provider: "anthropic", credentialType: "api", models: MODELS },
      { status: "ok", models: MODELS },
    ]) {
      const parsed = opencodeModelCarrierSchema.safeParse(result);
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.models.entries).toHaveLength(1);
    }
    // A blocked or pending result carries no replacement model catalog.
    expect(opencodeModelCarrierSchema.safeParse(BLOCKED_BY_OAUTH).success).toBe(false);
    expect(opencodeModelCarrierSchema.safeParse({ status: "pending" }).success).toBe(false);
  });

  it("caps the model list at the wire limit the handshake enforces", () => {
    const entries = Array.from({ length: 1025 }, (_, i) => ({
      id: `p/m${String(i)}`,
      efforts: [],
    }));
    expect(
      opencodeAuthRefreshResultSchema.safeParse({
        status: "ok",
        models: { entries, count: 1025, truncated: false, dropped: 0 },
      }).success,
    ).toBe(false);
  });
});
