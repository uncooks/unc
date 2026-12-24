import {
  checkoutReviewHeadResultSchema,
  mcpHttpServerEntrySchema,
} from "@/server/runtime/protocol";
import { codeTargetLaunchSchema, taskCodeTargetSchema } from "@/server/db/json-types";
import { durableSpawnLaunchSchema } from "@/server/task-state/durable-spawn-launch";
import { codeTargetPushBlockedReason, isCodeTargetTask } from "@/lib/task-state/code-target";
import { pullRequestStatusSchema } from "@/server/git/schemas";
import {
  RUNTIME_PROTOCOL_VERSION,
  writeAgentFilesCommandSchema,
  writeAgentFilesResultSchema,
  controlPlaneToRuntimeMessageSchema,
  serializeControlPlaneMessage,
  wireCommandIdSchema,
  type ControlPlaneToRuntimeMessage,
  agentConfigSchema,
  runtimeSignalSchema,
  gitMergeLineageResultSchema,
  gitMergeabilityResultSchema,
  runtimeCommandBodySchema,
  configureToolchainsAckResultSchema,
  listAgentIdsResultSchema,
  removeAgentResultSchema,
  removeCheckoutResultSchema,
  LIST_WORKTREES_MAX_CURSOR_BYTES,
  LIST_WORKTREES_MAX_PAGE_SIZE,
  listWorktreesResultSchema,
  MAX_ARTIFACT_CONTENTS_LEN,
  MAX_PRESENT_FILE_BYTES,
  attachWireframeBundleResultSchema,
  mcpConfigSchema,
} from "@/server/runtime/protocol";
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { TEST_CONNECTION_ID } from "../helpers/runtime-signal";
import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";
import {
  sendInputCommand,
  listWorktreesCommand,
  listAgentIdsCommand,
  removeAgentCommand,
  removeCheckoutCommand,
} from "@/server/runtime/commands";
import { readFileSync } from "node:fs";
import path from "node:path";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";

const exact = {
  expectedExecutionGeneration: 7,
  expectedSpawnIncarnationId: "00000000-0000-4000-8000-000000000007",
};
const exampleOwner = {
  provider: "github",
  forgeOrigin: "https://example.com",
  repositoryId: "42",
} as const;
const exampleTestOwner = { ...exampleOwner, forgeOrigin: "https://example.test" };

const commands = [
  { type: "SendInput", agentId: "1", text: "hello" },
  { type: "PtyInput", agentId: "1", data: "eA==" },
  { type: "PtyResize", agentId: "1", rows: 24, cols: 80 },
  { type: "PtyStreamStart", agentId: "1", streamId: "stream" },
  { type: "PtyStreamStop", agentId: "1", streamId: "stream" },
  { type: "PtyStreamStopAll", agentId: "1" },
  { type: "ProvideAnswers", agentId: "1", answers: [{ type: "freeText", text: "yes" }] },
  { type: "ProvideFeedback", agentId: "1", option: "1" },
  {
    type: "AttachUploads",
    agentId: "1",
    projectSlug: "project",
    taskNumber: 1,
    files: [
      {
        uploadId: crypto.randomUUID(),
        filename: "a.txt",
        url: "https://example.test/a",
        sizeBytes: 1,
      },
    ],
  },
] as const;

describe("exact browser agent command identity", () => {
  for (const command of commands) {
    it(`${command.type} requires and preserves generation plus incarnation`, () => {
      const envelope = { v: RUNTIME_PROTOCOL_VERSION, kind: "command", commandId: ulid(), command };
      expect(controlPlaneToRuntimeMessageSchema.safeParse(envelope).success).toBe(false);
      const parsed = controlPlaneToRuntimeMessageSchema.parse({
        ...envelope,
        command: { ...command, ...exact },
      });
      expect(parsed.command).toMatchObject(exact);
    });
  }
});

/**
 * Wire `commandId` accepts the qualified form.
 *
 * One durable record often has to issue several distinct commands, so the
 * control plane derives their ids as `<effectId>:<qualifier>`. The production
 * serializer must accept these IDs so cleanup commands can reach the runtime.
 * These cases exercise the serializer directly, unlike suites that mock
 * `sendRuntimeCommand` and only assert the derived ID string.
 */

function envelope(commandId: string): ControlPlaneToRuntimeMessage {
  return {
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "command",
    commandId,
    command: { type: "AuthenticateCLI", adapterType: "codex" },
  };
}

describe("wire commandId", () => {
  it("accepts a bare ULID", () => {
    expect(wireCommandIdSchema.safeParse(ulid()).success).toBe(true);
  });

  /**
   * Every qualifier the control plane actually derives today. If a call site
   * adds another shape, it belongs here — the failure mode is silent (a
   * retryable effect that never dispatches), so the wire shape is the only
   * place it gets caught.
   */
  it.each(["stop", "remove-worktree", "purge-session", "result-publish"])(
    "accepts the %s qualifier",
    (qualifier) => {
      expect(wireCommandIdSchema.safeParse(`${ulid()}:${qualifier}`).success).toBe(true);
    },
  );

  it("accepts a multi-segment qualifier", () => {
    // `purgeTaskDataEffect` appends the agent id: `${effectId}:purge-session:${agentId}`.
    expect(wireCommandIdSchema.safeParse(`${ulid()}:purge-session:1845`).success).toBe(true);
  });

  it.each([
    ["not a ULID prefix", "nope:stop"],
    ["a bare qualifier", ":stop"],
    ["a trailing separator", `${ulid()}:`],
    ["an empty segment", `${ulid()}::stop`],
    ["a separator inside the ULID", `${ulid().slice(0, 25)}:x`],
    ["whitespace", `${ulid()}:remove worktree`],
  ])("rejects %s", (_label, candidate) => {
    expect(wireCommandIdSchema.safeParse(candidate).success).toBe(false);
  });

  it("serializes a qualified id onto the wire unchanged", () => {
    const commandId = `${ulid()}:remove-worktree`;
    expect(JSON.parse(serializeControlPlaneMessage(envelope(commandId)))).toMatchObject({
      commandId,
    });
  });

  it("still refuses a malformed id at the serializer", () => {
    expect(() => serializeControlPlaneMessage(envelope("not-a-command-id"))).toThrow();
  });
});

/**
 * Schema coverage for the per-model "effort" feature.
 *
 * Three zod schemas carry `effort`/`efforts`:
 *  - `agentConfigSchema` (exported) — `{ type, model, effort? }`, used by
 *    role.agent / agents.agentConfig / task.workerAgentOverrides.
 *  - `modelEntrySchema` (private — exercised via the `Handshake` signal's
 *    `availableAdapters[].models[]`) — `{ id, contextLength?, outputLimit?,
 *    efforts? }`.
 *  - `spawnConfigSchema` (private — exercised via the `SpawnAgent` command's
 *    `config`) — `{ model, effort?, extraArgs, env, inactivityIdleSecs,
 *    autoCompactTokens }`.
 *
 * All three are `.strict()` — unknown keys must still be rejected after this
 * change. Effort strings are capped at 256 chars; the `efforts` array itself
 * is capped at 64 entries.
 */

const LONG_257 = "e".repeat(257);
const LONG_256 = "e".repeat(256);

describe("agentConfigSchema — effort", () => {
  it("accepts a config without effort", () => {
    const parsed = agentConfigSchema.safeParse({ type: "claude", model: "sonnet" });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.effort).toBeUndefined();
  });

  it("accepts a config with a valid effort", () => {
    const parsed = agentConfigSchema.safeParse({ type: "claude", model: "sonnet", effort: "high" });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.effort).toBe("high");
  });

  it("accepts effort at exactly the 256-char cap", () => {
    const parsed = agentConfigSchema.safeParse({
      type: "claude",
      model: "sonnet",
      effort: LONG_256,
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects effort over the 256-char cap", () => {
    const parsed = agentConfigSchema.safeParse({
      type: "claude",
      model: "sonnet",
      effort: LONG_257,
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects an empty-string effort (min length 1 — absence must be encoded by omission, not '')", () => {
    const parsed = agentConfigSchema.safeParse({ type: "claude", model: "sonnet", effort: "" });
    expect(parsed.success).toBe(false);
  });

  it("rejects a non-string effort", () => {
    const parsed = agentConfigSchema.safeParse({ type: "claude", model: "sonnet", effort: 5 });
    expect(parsed.success).toBe(false);
  });

  it("rejects a null effort (must be omitted, not null)", () => {
    const parsed = agentConfigSchema.safeParse({ type: "claude", model: "sonnet", effort: null });
    expect(parsed.success).toBe(false);
  });

  it("still rejects unknown keys (.strict())", () => {
    const parsed = agentConfigSchema.safeParse({
      type: "claude",
      model: "sonnet",
      effort: "high",
      bogus: 1,
    });
    expect(parsed.success).toBe(false);
  });
});

describe("modelEntrySchema (via Handshake.availableAdapters[].models[])", () => {
  function handshakeWithModel(model: object, overrides: object = {}) {
    return runtimeSignalSchema.safeParse({
      connectionId: TEST_CONNECTION_ID,
      type: "Handshake",
      store: { encrypted: false, tokenKid: null },
      admission: {
        kind: "local",
        admissionToken: "synthetic-admission-token",
        runtimePublicKey: Buffer.alloc(32, 1).toString("base64url"),
      },
      runtimeId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",

      version: "1.0.0",
      availableAdapters: [{ id: "claude", name: "Claude", models: [model] }],
      ...overrides,
    });
  }

  it("rejects legacy API-key credentials and a missing admission token", () => {
    expect(handshakeWithModel({ id: "haiku" }, { apiKey: "legacy-key" }).success).toBe(false);
    expect(
      handshakeWithModel(
        { id: "haiku" },
        {
          admission: { kind: "local", runtimePublicKey: Buffer.alloc(32, 1).toString("base64url") },
        },
      ).success,
    ).toBe(false);
  });

  it("rejects a model with no efforts field", () => {
    const parsed = handshakeWithModel({ id: "haiku" });
    expect(parsed.success).toBe(false);
  });

  it("accepts a model with efforts: [] (model has no effort setting)", () => {
    const parsed = handshakeWithModel({ id: "haiku", efforts: [] });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === "Handshake") {
      expect(parsed.data.availableAdapters[0]?.models[0]?.efforts).toEqual([]);
    }
  });

  it("accepts a model with a populated efforts list", () => {
    const parsed = handshakeWithModel({ id: "opus", efforts: ["low", "medium", "high"] });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === "Handshake") {
      expect(parsed.data.availableAdapters[0]?.models[0]?.efforts).toEqual([
        "low",
        "medium",
        "high",
      ]);
    }
  });

  it("accepts efforts at exactly the 64-item cap", () => {
    const efforts = Array.from({ length: 64 }, (_, i) => `level-${String(i)}`);
    const parsed = handshakeWithModel({ id: "opus", efforts });
    expect(parsed.success).toBe(true);
  });

  it("rejects efforts over the 64-item cap", () => {
    const efforts = Array.from({ length: 65 }, (_, i) => `level-${String(i)}`);
    const parsed = handshakeWithModel({ id: "opus", efforts });
    expect(parsed.success).toBe(false);
  });

  it("rejects a non-string entry inside efforts", () => {
    const parsed = handshakeWithModel({ id: "opus", efforts: ["low", 5] });
    expect(parsed.success).toBe(false);
  });

  it("rejects an over-length effort string inside efforts", () => {
    const parsed = handshakeWithModel({ id: "opus", efforts: [LONG_257] });
    expect(parsed.success).toBe(false);
  });

  it("accepts every model tier and keeps it", () => {
    for (const tier of ["frontier", "deep", "fast"]) {
      const parsed = handshakeWithModel({ id: "opus", family: "opus", tier, efforts: [] });
      expect(parsed.success).toBe(true);
      if (parsed.success && parsed.data.type === "Handshake") {
        expect(parsed.data.availableAdapters[0]?.models[0]?.tier).toBe(tier);
      }
    }
  });

  it("rejects an unknown model tier", () => {
    expect(handshakeWithModel({ id: "opus", tier: "ultra" }).success).toBe(false);
  });

  it("still rejects unknown keys on the model entry (.strict())", () => {
    const parsed = handshakeWithModel({ id: "opus", efforts: ["high"], bogus: 1 });
    expect(parsed.success).toBe(false);
  });
});

describe("spawnConfigSchema (via SpawnAgent command's config)", () => {
  function spawnEnvelope(config: object) {
    return controlPlaneToRuntimeMessageSchema.safeParse({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "command",
      commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      command: {
        type: "SpawnAgent",
        agentId: "1",
        taskId: "1",
        // Required since the execution-incarnation work: every SpawnAgent
        // names the execution incarnation it is dispatching.
        executionGeneration: 0,
        spawnIncarnationId: "00000000-0000-4000-8000-000000000004",
        adapterType: "claude",
        config,
        mcpConfig: { mcpConfigRevision: 1, servers: {} },
        projectSlug: "project",
        files: [],
      },
    });
  }

  const baseConfig = {
    model: "sonnet",
    extraArgs: [],
    env: {},
    sealedEnv: {},
    guardrailPolicy: { commandPrefixes: [] },
    inactivityIdleSecs: 120,
    autoCompactTokens: 300_000,
  };

  it.each([{ sealedEnv: undefined }, { guardrailPolicy: undefined }, { guardrailPolicy: {} }])(
    "rejects missing required spawn config fields: %j",
    (override) => {
      expect(spawnEnvelope({ ...baseConfig, ...override }).success).toBe(false);
    },
  );

  it("preserves own prototype-property env keys in spawn and auth serialization", () => {
    const names = ["__proto__", "constructor", "prototype", "toString"];
    const sealedEnv = Object.fromEntries(names.map((name) => [name, TEST_SEALED_ENVELOPE]));
    const parsed = spawnEnvelope({
      ...baseConfig,
      env: Object.fromEntries(names.map((name) => [name, "value"])),
      sealedEnv,
    });
    if (!parsed.success || parsed.data.command.type !== "SpawnAgent")
      throw new Error("spawn rejected");
    expect(Object.keys(parsed.data.command.config.env).sort()).toEqual([...names].sort());
    expect(Object.keys(parsed.data.command.config.sealedEnv).sort()).toEqual([...names].sort());
    const auth = runtimeCommandBodySchema.parse({
      type: "OpencodeAuth",
      op: { op: "List" },
      sealedEnv,
    });
    if (auth.type !== "OpencodeAuth") throw new Error("auth rejected");
    expect(Object.keys(auth.sealedEnv).sort()).toEqual([...names].sort());
  });

  it("accepts a config without effort", () => {
    const parsed = spawnEnvelope(baseConfig);
    expect(parsed.success).toBe(true);
  });

  it("rejects an auto-compaction threshold outside the supported range", () => {
    expect(spawnEnvelope({ ...baseConfig, autoCompactTokens: 99_999 }).success).toBe(false);
    expect(spawnEnvelope({ ...baseConfig, autoCompactTokens: 1_000_001 }).success).toBe(false);
  });

  it("accepts a config with a valid effort", () => {
    const parsed = spawnEnvelope({ ...baseConfig, effort: "high" });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.command.type === "SpawnAgent") {
      expect(parsed.data.command.config.effort).toBe("high");
    }
  });

  it("rejects effort over the 256-char cap", () => {
    const parsed = spawnEnvelope({ ...baseConfig, effort: LONG_257 });
    expect(parsed.success).toBe(false);
  });

  it("rejects a non-string effort", () => {
    const parsed = spawnEnvelope({ ...baseConfig, effort: 5 });
    expect(parsed.success).toBe(false);
  });

  it("rejects an empty-string effort", () => {
    const parsed = spawnEnvelope({ ...baseConfig, effort: "" });
    expect(parsed.success).toBe(false);
  });

  it("still rejects unknown keys on the spawn config (.strict())", () => {
    const parsed = spawnEnvelope({ ...baseConfig, effort: "high", bogus: 1 });
    expect(parsed.success).toBe(false);
  });
});

describe("MCP own-key wire records", () => {
  it("preserves legacy server aliases and both header maps on the serialized wire", () => {
    const names = ["__proto__", "constructor", "prototype", "toString"];
    const servers = Object.fromEntries(
      names.map((alias) => [
        alias,
        {
          url: "https://mcp.example/",
          headers: Object.fromEntries(names.map((name) => [name, "header-value"])),
          auth: { headers: Object.fromEntries(names.map((name) => [name, TEST_SEALED_ENVELOPE])) },
        },
      ]),
    );
    const config = mcpConfigSchema.parse({ mcpConfigRevision: 1, servers });
    expect(Object.keys(config.servers).sort()).toEqual([...names].sort());
    const frame = {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "command" as const,
      commandId: ulid(),
      command: {
        type: "UpdateMcpServers" as const,
        agentId: "1",
        executionGeneration: 0,
        spawnIncarnationId: "00000000-0000-4000-8000-000000000004",
        ...config,
      },
    };
    const serialized = JSON.parse(serializeControlPlaneMessage(frame)) as typeof frame;
    expect(Object.keys(serialized.command.servers).sort()).toEqual([...names].sort());
    for (const alias of names) {
      const entry = mcpHttpServerEntrySchema.parse(serialized.command.servers[alias]);
      expect(Object.keys(entry.headers ?? {}).sort()).toEqual([...names].sort());
      expect(Object.keys(entry.auth?.headers ?? {}).sort()).toEqual([...names].sort());
    }
  });

  it("validates prototype-property values and rejects non-record inputs", () => {
    for (const servers of [
      [],
      new Date(),
      [["a", { url: "https://mcp.example/" }]],
      Object.fromEntries([["__proto__", { url: "invalid" }]]),
    ]) {
      expect(mcpConfigSchema.safeParse({ mcpConfigRevision: 1, servers }).success).toBe(false);
    }
    expect(
      mcpConfigSchema.safeParse({
        mcpConfigRevision: 1,
        servers: {
          a: {
            url: "https://mcp.example/",
            auth: { headers: Object.fromEntries([["__proto__", "not-sealed"]]) },
          },
        },
      }).success,
    ).toBe(false);
  });
});

describe("git merge lineage runtime contract", () => {
  it("accepts merge-parent derivation and canonical branch evidence", () => {
    const command = {
      type: "InspectGitMerge",
      agentId: "42",
      repoUrl: "https://example.test/project.git",
      verifiedOwner: exampleTestOwner,
      submittedSha: "a".repeat(40),
      mergeSha: "b".repeat(40),
      canonicalBranchRef: "refs/heads/unc/goal/coordinator",
    };
    expect(runtimeCommandBodySchema.parse(command)).toEqual(command);
    expect(
      gitMergeLineageResultSchema.parse({
        submittedSha: "a".repeat(40),
        acceptedHeadSha: "c".repeat(40),
        mergeCommitSha: "b".repeat(40),
        parentShas: ["d".repeat(40), "c".repeat(40)],
        submittedIsAncestor: true,
        acceptedIsAncestorOfMerge: true,
        canonicalHeadSha: "e".repeat(40),
        mergeIsOnCanonicalFirstParent: true,
      }),
    ).toMatchObject({ acceptedHeadSha: "c".repeat(40) });
  });

  it("rejects a non-branch canonical ref", () => {
    expect(
      runtimeCommandBodySchema.safeParse({
        type: "InspectGitMerge",
        agentId: "42",
        repoUrl: "https://example.test/project.git",
        verifiedOwner: exampleTestOwner,
        submittedSha: "a".repeat(40),
        mergeSha: "b".repeat(40),
        canonicalBranchRef: "refs/tags/unrelated",
      }).success,
    ).toBe(false);
  });
  it("rejects missing repository identity", () => {
    expect(
      runtimeCommandBodySchema.safeParse({
        type: "InspectGitMerge",
        agentId: "42",
        submittedSha: "a".repeat(40),
        mergeSha: "b".repeat(40),
      }).success,
    ).toBe(false);
  });
  it("requires a bounded repository URL when listing branch commits", () => {
    const command = {
      type: "ListBranchCommits",
      agentId: "42",
      repoUrl: "https://example.test/project.git",
      verifiedOwner: exampleTestOwner,
      branch: "unc/task/coordinator",
      knownShas: [],
    };
    expect(runtimeCommandBodySchema.parse(command)).toEqual(command);
    const withoutRepo = Object.fromEntries(
      Object.entries(command).filter(([key]) => key !== "repoUrl"),
    );
    expect(runtimeCommandBodySchema.safeParse(withoutRepo).success).toBe(false);
    expect(runtimeCommandBodySchema.safeParse({ ...command, repoUrl: "" }).success).toBe(false);
    expect(
      runtimeCommandBodySchema.safeParse({ ...command, repoUrl: "x".repeat(4097) }).success,
    ).toBe(false);
  });

  it("pushes a repository branch without a process identity", () => {
    const command = {
      type: "GitPush",
      agentId: "42",
      repoUrl: "https://example.test/project.git",
      verifiedOwner: exampleTestOwner,
      gitToken: TEST_SEALED_ENVELOPE,
      authScheme: "github_token",
      credentialExpiresAt: null,
      branch: "unc/task/coordinator",
      pushId: "01JPUSH000000000000000000A",
      prePushHookTimeoutSecs: 600,
    };
    expect(runtimeCommandBodySchema.parse(command)).toEqual(command);
    expect(
      runtimeCommandBodySchema.safeParse({ ...command, prePushHookTimeoutSecs: 7201 }).success,
    ).toBe(false);
    expect(
      runtimeCommandBodySchema.safeParse({
        ...command,
        expectedExecutionGeneration: 1,
        expectedSpawnIncarnationId: crypto.randomUUID(),
      }).success,
    ).toBe(false);
  });
});

describe("SendInput/InputSent correlation", () => {
  it("uses triggeringEventId as the sole wire correlation field", () => {
    expect(
      sendInputCommand("7", "done", "notice_1", {
        expectedExecutionGeneration: 0,
        expectedSpawnIncarnationId: "00000000-0000-0000-0000-000000000007",
      }),
    ).toEqual({
      type: "SendInput",
      agentId: "7",
      text: "done",
      triggeringEventId: "notice_1",
      expectedExecutionGeneration: 0,
      expectedSpawnIncarnationId: "00000000-0000-0000-0000-000000000007",
    });
    expect(
      runtimeSignalSchema.parse({
        type: "InputSent",
        agentId: "7",
        text: "done",
        timestamp: new Date().toISOString(),
        triggeringEventId: "notice_1",
      }),
    ).toMatchObject({ triggeringEventId: "notice_1" });
  });

  it("rejects the removed notification wire fields", () => {
    expect(
      runtimeCommandBodySchema.safeParse({
        type: "SendInput",
        agentId: "7",
        text: "done",
        triggeringEventId: "notice_1",
        notificationId: "notice_1",
      }).success,
    ).toBe(false);
    expect(
      runtimeSignalSchema.safeParse({
        type: "InputSent",
        agentId: "7",
        text: "done",
        timestamp: new Date().toISOString(),
        triggeringEventId: "notice_1",
        notificationCommitted: true,
      }).success,
    ).toBe(false);
    expect(
      runtimeSignalSchema.safeParse({
        type: "InputSent",
        agentId: "7",
        text: "done",
        timestamp: new Date().toISOString(),
        triggeringEventId: "notice_1",
        channelMessageEventId: "runtime-forged-marker",
      }).success,
    ).toBe(false);
  });
});

const entry = {
  repo: "repo",
  agentId: 1,
  sizeBytes: null,
  hasGitdir: true,
  path: "/repos/worktrees/repo/1",
};

describe("protocol v11 ListWorktrees pagination", () => {
  it("builds the default 512-record first page and preserves an opaque cursor", () => {
    expect(listWorktreesCommand()).toEqual({ type: "ListWorktrees", pageSize: 512 });
    const command = {
      type: "ListWorktrees",
      repoUrl: "https://example.com/repo.git",
      verifiedOwner: exampleOwner,
      includeSizes: false,
      pageSize: 17,
      cursor: "opaque:page:2",
    };
    expect(runtimeCommandBodySchema.parse(command)).toEqual(command);
    expect(
      runtimeCommandBodySchema.safeParse({ ...command, verifiedOwner: undefined }).success,
    ).toBe(false);
  });

  it("requires pageSize in 1..512 and caps cursor UTF-8 bytes at 2 KiB", () => {
    expect(runtimeCommandBodySchema.safeParse({ type: "ListWorktrees" }).success).toBe(false);
    expect(runtimeCommandBodySchema.safeParse({ type: "ListWorktrees", pageSize: 0 }).success).toBe(
      false,
    );
    expect(
      runtimeCommandBodySchema.safeParse({
        type: "ListWorktrees",
        pageSize: LIST_WORKTREES_MAX_PAGE_SIZE + 1,
      }).success,
    ).toBe(false);
    expect(
      runtimeCommandBodySchema.safeParse({
        type: "ListWorktrees",
        pageSize: 1,
        cursor: "😀".repeat(LIST_WORKTREES_MAX_CURSOR_BYTES / 4),
      }).success,
    ).toBe(true);
    expect(
      runtimeCommandBodySchema.safeParse({
        type: "ListWorktrees",
        pageSize: 1,
        cursor: `${"😀".repeat(LIST_WORKTREES_MAX_CURSOR_BYTES / 4)}x`,
      }).success,
    ).toBe(false);
  });

  it("validates bounded exact-path checks and distinguishes them from listings", () => {
    const command = listWorktreesCommand({ pageSize: 1, checkPaths: [entry.path] });
    expect(runtimeCommandBodySchema.parse(command)).toEqual(command);
    for (const checkPaths of [[], [""], ["x".repeat(4097)], Array(129).fill(entry.path)]) {
      expect(runtimeCommandBodySchema.safeParse({ ...command, checkPaths }).success).toBe(false);
    }
    const listing = { entries: [], unparsed: [], nextCursor: null };
    const result = { ...listing, missingPaths: [entry.path], artifactFreePaths: [entry.path] };
    expect(listWorktreesResultSchema.parse(result)).toEqual(result);
    expect(listWorktreesResultSchema.parse(listing).missingPaths).toBeUndefined();
    expect(
      listWorktreesResultSchema.safeParse({ ...listing, artifactFreePaths: [entry.path] }).success,
    ).toBe(false);
    expect(
      listWorktreesResultSchema.safeParse({ ...result, artifactFreePaths: ["/unrequested"] })
        .success,
    ).toBe(false);
    expect(listWorktreesResultSchema.safeParse({ ...result, entries: [entry] }).success).toBe(
      false,
    );
    expect(listWorktreesResultSchema.safeParse({ ...result, nextCursor: "next" }).success).toBe(
      false,
    );
    expect(
      listWorktreesResultSchema.safeParse({
        ...listing,
        missingPaths: Array(129).fill(entry.path),
      }).success,
    ).toBe(false);
  });

  it("requires nextCursor and shares one 512-record result budget", () => {
    expect(listWorktreesResultSchema.safeParse({ entries: [], unparsed: [] }).success).toBe(false);
    expect(
      listWorktreesResultSchema.safeParse({ entries: [entry], unparsed: [], nextCursor: null })
        .success,
    ).toBe(true);
    expect(
      listWorktreesResultSchema.safeParse({
        entries: Array.from({ length: 300 }, (_, index) => ({ ...entry, agentId: index + 1 })),
        unparsed: Array.from({ length: 213 }, (_, index) => ({
          repo: "repo",
          name: `bad-${String(index)}`,
        })),
        nextCursor: "next",
      }).success,
    ).toBe(false);
  });
});

/**
 * Schema-level coverage for the `presentId` correlation id added to the
 * `PresentFile` command and the `AgentArtifact` signal (see
 * `signals.ts` and `mcp/tools/dev-server.ts`):
 *  - `PresentFile` requires `presentId` (the blocking `present_file` tool
 *    always sends one; a runtime/control-plane message missing it is invalid).
 *  - `AgentArtifact` echoes the required correlation ID.
 */

describe("protocol.ts — PresentFile command requires presentId", () => {
  const authority = {
    uploadUrl: "https://cp.example/api/artifact-upload/present?token=jwt",
    maxBytes: 1073741824,
    expectedExecutionGeneration: 4,
    expectedSpawnIncarnationId: "00000000-0000-4000-8000-000000000004",
  };

  it("parses a well-formed PresentFile command with presentId", () => {
    const result = runtimeCommandBodySchema.safeParse({
      type: "PresentFile",
      agentId: "42",
      path: "/tmp/worktree/report.html",
      title: "Report",
      presentId: "pf-abc123",
      ...authority,
    });
    expect(result.success).toBe(true);
  });

  it("rejects a PresentFile command missing presentId", () => {
    const result = runtimeCommandBodySchema.safeParse({
      type: "PresentFile",
      agentId: "42",
      path: "/tmp/worktree/report.html",
      title: "Report",
      ...authority,
    });
    expect(result.success).toBe(false);
  });

  it("rejects a PresentFile command with an empty-string presentId", () => {
    const result = runtimeCommandBodySchema.safeParse({
      type: "PresentFile",
      agentId: "42",
      path: "/tmp/worktree/report.html",
      title: "Report",
      presentId: "",
      ...authority,
    });
    expect(result.success).toBe(false);
  });

  it.each([
    "expectedExecutionGeneration",
    "expectedSpawnIncarnationId",
    "uploadUrl",
    "maxBytes",
  ] as const)("rejects missing %s", (field) => {
    const command = {
      type: "PresentFile",
      agentId: "42",
      path: "/tmp/worktree/report.html",
      title: "Report",
      presentId: "pf-abc123",
      ...authority,
    };
    Reflect.deleteProperty(command, field);
    expect(runtimeCommandBodySchema.safeParse(command).success).toBe(false);
  });

  it("rejects the removed expectedWorktreePath field", () => {
    expect(
      runtimeCommandBodySchema.safeParse({
        type: "PresentFile",
        agentId: "42",
        path: "/agents/42/report.html",
        title: "Report",
        presentId: "pf-abc123",
        ...authority,
        expectedWorktreePath: "/tmp/worktree",
      }).success,
    ).toBe(false);
  });
});

describe("protocol.ts — ExportAgentSession", () => {
  const base = {
    type: "ExportAgentSession" as const,
    agentId: "42",
    adapter: "codex" as const,
    sessionId: "0198f4b2-1234",
    repoUrl: "https://example.com/acme/app.git",
    exportId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    eventsUrl: "http://127.0.0.1:3000/api/session-export/x/events?token=t",
    uploadUrl: "http://127.0.0.1:3000/api/session-export/x?token=t",
    manifest: '{"exportId":"x"}',
  };

  it("accepts a fully specified export", () => {
    expect(runtimeCommandBodySchema.safeParse(base).success).toBe(true);
  });

  it("accepts a session-less, repo-less agent", () => {
    expect(
      runtimeCommandBodySchema.safeParse({
        ...base,
        sessionId: null,
        repoUrl: null,
      }).success,
    ).toBe(true);
  });

  it("rejects a non-URL capability endpoint", () => {
    expect(
      runtimeCommandBodySchema.safeParse({
        ...base,
        uploadUrl: "not-a-url",
      }).success,
    ).toBe(false);
  });
});

describe("protocol.ts — AgentArtifact signal requires presentId", () => {
  const base = {
    type: "AgentArtifact" as const,
    agentId: "42",
    filename: "report.html",
    title: "Report",
    contents: Buffer.from("<html></html>").toString("base64"),
    mimeType: "text/html",
  };

  it("round-trips with presentId present", () => {
    const result = runtimeSignalSchema.safeParse({ ...base, presentId: "pf-abc123" });
    expect(result.success).toBe(true);
    if (result.success && result.data.type === "AgentArtifact") {
      expect(result.data.presentId).toBe("pf-abc123");
    }
  });

  it("rejects absent or null presentId", () => {
    expect(runtimeSignalSchema.safeParse(base).success).toBe(false);
    expect(runtimeSignalSchema.safeParse({ ...base, presentId: null }).success).toBe(false);
  });
});

describe("protocol.ts — AgentArtifact contents limit", () => {
  const base = {
    type: "AgentArtifact" as const,
    agentId: "42",
    filename: "report.pdf",
    title: "Report",
    mimeType: "application/pdf",
    presentId: "pf-abc123",
  };

  it("matches the runtime's PresentFile cap", () => {
    const engine = readFileSync(
      path.resolve(__dirname, "../../../runtime/src/engine/mod.rs"),
      "utf8",
    );
    expect(engine).toContain("pub const MAX_PRESENT_FILE_BYTES: u64 = 8 * 1024 * 1024;");
    expect(MAX_PRESENT_FILE_BYTES).toBe(8 * 1024 * 1024);
  });

  it("accepts the base64 of a file at the cap", () => {
    const contents = Buffer.alloc(MAX_PRESENT_FILE_BYTES).toString("base64");
    expect(contents.length).toBe(MAX_ARTIFACT_CONTENTS_LEN);
    expect(runtimeSignalSchema.safeParse({ ...base, contents }).success).toBe(true);
  });

  it("rejects contents longer than the cap's base64", () => {
    const contents = "A".repeat(MAX_ARTIFACT_CONTENTS_LEN + 1);
    expect(runtimeSignalSchema.safeParse({ ...base, contents }).success).toBe(false);
  });
});

const incarnation = "11111111-1111-4111-8111-111111111111";

describe("wireframe runtime protocol", () => {
  it("accepts the fenced presentation and exact bundle shapes", () => {
    expect(
      runtimeCommandBodySchema.parse({
        type: "PresentWireframe",
        agentId: "7",
        expectedExecutionGeneration: 3,
        expectedSpawnIncarnationId: incarnation,
        path: "/repo/7/view.wireframe.json",
        presentId: "present-1",
      }),
    ).toMatchObject({ type: "PresentWireframe", presentId: "present-1" });

    expect(
      runtimeCommandBodySchema.parse({
        type: "AttachWireframeBundle",
        agentId: "7",
        taskId: "unc://demo/task/4",
        ref: "unc://demo/wireframe/2-3",
        jsonUrl: "http://app/api/wireframe-source/json?token=x",
        pngUrl: "http://app/api/wireframe-source/png?token=y",
        jsonSha256: "a".repeat(64),
        jsonSizeBytes: 123,
        pngMaxBytes: 32 * 1024 * 1024,
        expectedExecutionGeneration: 3,
        expectedSpawnIncarnationId: incarnation,
      }),
    ).toMatchObject({ type: "AttachWireframeBundle", ref: "unc://demo/wireframe/2-3" });

    expect(
      attachWireframeBundleResultSchema.parse({
        ref: "unc://demo/wireframe/2-3",
        path: "/tmp/2-3.wireframe.json",
        preview_path: "/tmp/2-3.png",
      }),
    ).toMatchObject({ preview_path: "/tmp/2-3.png" });
  });

  it("accepts the identity-bearing presentation signal and enforces the PNG cap", () => {
    expect(
      runtimeSignalSchema.parse({
        type: "WireframePresented",
        agentId: "7",
        executionGeneration: 3,
        spawnIncarnationId: incarnation,
        presentId: "present-1",
        contents: "{}",
      }),
    ).toMatchObject({ type: "WireframePresented", contents: "{}" });

    const oversized = runtimeCommandBodySchema.safeParse({
      type: "AttachWireframeBundle",
      agentId: "7",
      taskId: "unc://demo/task/4",
      ref: "unc://demo/wireframe/2-3",
      jsonUrl: "http://app/json",
      pngUrl: "http://app/png",
      jsonSha256: "a".repeat(64),
      jsonSizeBytes: 123,
      pngMaxBytes: 32 * 1024 * 1024 + 1,
      expectedExecutionGeneration: 3,
      expectedSpawnIncarnationId: incarnation,
    });
    expect(oversized.success).toBe(false);
  });
});

/**
 * `derivedWireCommandId` and the Result publication id it exists for.
 *
 * `preflightResultPublication` used to seed `sendRuntimeCommand` with the plain
 * string `result-publish:<taskId>:<headSha>`. That is not a wire command id —
 * the base segment must be 26 Crockford characters, and this one led with a
 * word and carried a hyphenated UUID — so `serializeControlPlaneMessage` threw
 * a ZodError on `commandId` before the push ever left the control plane. Every
 * `submit_result` on a repository-backed task failed identically, and because
 * the rejected string is built server-side, no `command_id` the agent supplied
 * could change the outcome (five attempts, one error).
 */

/** The shape a canonical ULID has: Crockford, and a timestamp that fits 48 bits. */
const ULID_SHAPE = /^[0-7][0-9ABCDEFGHJKMNPQRSTVWXYZ]{25}$/;

/** A real task id and head, in the spellings the publication path actually holds. */
const TASK_ID = "f04b6b05-8c4e-4101-9aa4-5655bff57218";
const HEAD_SHA = "3f7c1d9e2b8a4c6f0e5d3a1b9c7e5f3d1a9b7c5e";
const seedFor = (taskId: string, headSha: string) => `result-publish:${taskId}:${headSha}`;

describe("derivedWireCommandId", () => {
  it("produces a canonical ULID shape", () => {
    expect(derivedWireCommandId(seedFor(TASK_ID, HEAD_SHA))).toMatch(ULID_SHAPE);
  });

  it("satisfies the wire schema, qualified as the publication path sends it", () => {
    const commandId = `${derivedWireCommandId(seedFor(TASK_ID, HEAD_SHA))}:result-publish`;
    expect(wireCommandIdSchema.safeParse(commandId).success).toBe(true);
  });

  /** The parameter is the retry key, so a resubmit at the same head must dedupe. */
  it("is stable for one seed", () => {
    expect(derivedWireCommandId(seedFor(TASK_ID, HEAD_SHA))).toBe(
      derivedWireCommandId(seedFor(TASK_ID, HEAD_SHA)),
    );
  });

  it("separates a new head on the same task", () => {
    expect(derivedWireCommandId(seedFor(TASK_ID, HEAD_SHA))).not.toBe(
      derivedWireCommandId(seedFor(TASK_ID, `${HEAD_SHA.slice(0, 39)}c`)),
    );
  });

  /**
   * Two tasks can sit on the same head — a task that committed nothing still
   * has one — so the task id is part of the seed and not just decoration.
   */
  it("separates two tasks at the same head", () => {
    expect(derivedWireCommandId(seedFor(TASK_ID, HEAD_SHA))).not.toBe(
      derivedWireCommandId(seedFor("9c1e77aa-0b42-4d18-8f30-2a6e5b41c7d9", HEAD_SHA)),
    );
  });

  it("never emits the letters Crockford excludes", () => {
    const ids = Array.from({ length: 256 }, (_, i) => derivedWireCommandId(`seed-${String(i)}`));
    expect(ids.filter((id) => /[ILOU]/.test(id))).toEqual([]);
    expect(ids.every((id) => ULID_SHAPE.test(id))).toBe(true);
  });

  it("accepts a seed of any shape, including the raw literal that used to be sent", () => {
    expect(derivedWireCommandId(seedFor(TASK_ID, HEAD_SHA))).toMatch(ULID_SHAPE);
    expect(derivedWireCommandId("")).toMatch(ULID_SHAPE);
  });
});

describe("code-target checkout and push contracts", () => {
  const sha = "a".repeat(40);
  const base = { parentBranch: "release", branch: "feature/pr" };
  // gitConfig is shared by wire and persisted launches, preserving identical field validation.
  function parseWorktree(fields: object) {
    return runtimeCommandBodySchema.safeParse({
      type: "SpawnAgent",
      agentId: "42",
      taskId: "1",
      executionGeneration: 0,
      adapterType: "codex",
      config: {
        model: "test",
        extraArgs: [],
        env: {},
        sealedEnv: {},
        guardrailPolicy: { commandPrefixes: [] },
        inactivityIdleSecs: 30,
        autoCompactTokens: 300_000,
      },
      mcpConfig: { mcpConfigRevision: 1, servers: {} },
      projectSlug: "project",
      files: [],
      spawnIncarnationId: "00000000-0000-4000-8000-000000000004",
      gitConfig: {
        repoUrl: "https://example.com/repo.git",
        verifiedOwner: exampleOwner,
        authScheme: null,
        worktree: { type: "Branch", ...base, ...fields },
      },
    });
  }

  it.each([
    { expectedRemoteHeadSha: sha },
    { startPointSha: sha },
    { adoptRemoteHead: true, adoptLocalExpectedSha: sha },
    { preserveExistingBranch: true, refuseEviction: true },
    { branch: "-valid-name", expectedRemoteHeadSha: sha },
    { expectedRemoteHeadSha: "A".repeat(64) },
    { reviewHeadSha: sha },
    { reviewHeadSha: sha, localStartPoint: true },
  ])("accepts a valid checkout policy %j", (fields) => {
    expect(parseWorktree(fields).success).toBe(true);
  });

  it.each([
    { startPointSha: "a".repeat(39) },
    { startPointSha: "0".repeat(40) },
    { startPointSha: sha, localStartPoint: true },
    { startPointSha: sha, expectedParentSha: sha },
    { startPointSha: sha, preserveExistingBranch: true },
    { startPointSha: sha, adoptRemoteHead: true, adoptLocalExpectedSha: sha },
    { startPointSha: sha, expectedRemoteHeadSha: sha },
    { expectedRemoteHeadSha: "a".repeat(39) },
    { expectedRemoteHeadSha: "0".repeat(40) },
    { expectedRemoteHeadSha: sha + "\n" },
    { expectedRemoteHeadSha: sha, preserveExistingBranch: true },
    { expectedRemoteHeadSha: sha, localStartPoint: true },
    { expectedRemoteHeadSha: sha, expectedParentSha: sha },
    { expectedRemoteHeadSha: sha, adoptRemoteHead: true, adoptLocalExpectedSha: sha },
    { adoptRemoteHead: true },
    { adoptLocalExpectedSha: sha },
    { adoptRemoteHead: false },
    { refuseEviction: false },
    { branch: "bad..branch", expectedRemoteHeadSha: sha },
    { reviewHeadSha: "0".repeat(40) },
    { reviewHeadSha: "abc" },
    { reviewHeadSha: sha, preserveExistingBranch: true },
    { reviewHeadSha: sha, expectedRemoteHeadSha: sha },
    { reviewHeadSha: sha, adoptRemoteHead: true, adoptLocalExpectedSha: sha },
  ])("refuses an invalid checkout policy %j", (fields) => {
    expect(parseWorktree(fields).success).toBe(false);
  });

  it("refuses a fork combined with a review checkout", () => {
    const parsed = parseWorktree({ reviewHeadSha: sha });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(
      runtimeCommandBodySchema.safeParse({
        ...parsed.data,
        forkFrom: {
          agentId: "1",
          sessionId: "session",
          attemptId: "00000000-0000-4000-8000-000000000005",
        },
      }).success,
    ).toBe(false);
  });

  it("carries the reviewed commit on SendInput and CheckoutReviewHead", () => {
    const exact = {
      agentId: "7",
      expectedExecutionGeneration: 3,
      expectedSpawnIncarnationId: "00000000-0000-4000-8000-000000000007",
    };
    expect(
      runtimeCommandBodySchema.safeParse({
        type: "SendInput",
        text: "review",
        reviewHeadSha: sha,
        ...exact,
      }).success,
    ).toBe(true);
    expect(
      runtimeCommandBodySchema.safeParse({ type: "CheckoutReviewHead", sha, ...exact }).success,
    ).toBe(true);
    for (const invalid of ["0".repeat(40), "abc"]) {
      expect(
        runtimeCommandBodySchema.safeParse({ type: "CheckoutReviewHead", sha: invalid, ...exact })
          .success,
      ).toBe(false);
      expect(
        runtimeCommandBodySchema.safeParse({
          type: "SendInput",
          text: "review",
          reviewHeadSha: invalid,
          ...exact,
        }).success,
      ).toBe(false);
    }
    expect(checkoutReviewHeadResultSchema.safeParse({ headSha: sha }).success).toBe(true);
    expect(checkoutReviewHeadResultSchema.safeParse({ headSha: sha, extra: 1 }).success).toBe(
      false,
    );
  });

  it("refuses a fork combined with remote checkout", () => {
    const parsed = parseWorktree({ expectedRemoteHeadSha: sha });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(
      runtimeCommandBodySchema.safeParse({
        ...parsed.data,
        forkFrom: {
          agentId: "1",
          sessionId: "session",
          attemptId: "00000000-0000-4000-8000-000000000005",
        },
      }).success,
    ).toBe(false);
  });

  it("requires a UUID nonce and an explicit boolean for the final SSH permission", () => {
    const request = {
      type: "GitPushSshPermissionRequested",
      pushId: "push:1",
      permissionId: "00000000-0000-4000-8000-000000000001",
    };
    expect(runtimeSignalSchema.safeParse(request).success).toBe(true);
    expect(runtimeSignalSchema.safeParse({ ...request, permissionId: "bad" }).success).toBe(false);
    const reply = { ...request, type: "SetGitPushSshPermission", allowed: false };
    expect(runtimeCommandBodySchema.safeParse(reply).success).toBe(true);
    expect(runtimeCommandBodySchema.safeParse({ ...reply, allowed: "false" }).success).toBe(false);
    expect(
      runtimeCommandBodySchema.safeParse({ ...reply, repoUrl: "https://example.com/o/r" }).success,
    ).toBe(false);
  });

  it.each(["GitPush", "GitPushSsh"] as const)("preserves explicit %s remote leases", (type) => {
    const credential =
      type === "GitPush"
        ? { gitToken: null, authScheme: null, credentialExpiresAt: null }
        : {
            ...exact,
            taskId: "task-1",
            worktreePath: "/repos/worktrees/repo/42",
            sshPrivateKey: TEST_SEALED_ENVELOPE,
          };
    const command = {
      type,
      agentId: "42",
      repoUrl: "https://example.com/repo.git",
      verifiedOwner: exampleOwner,
      branch: "feature/pr",
      pushId: "push:1",
      prePushHookTimeoutSecs: 60,
      expectedRemoteHeadSha: sha,
      ...credential,
    };
    if (type === "GitPush") {
      const pinned = {
        ...exact,
        taskId: "task-1",
        worktreePath: "/repos/worktrees/repo/42",
        sourceSha: "c".repeat(40),
      };
      expect(runtimeCommandBodySchema.parse({ ...command, pinned })).toMatchObject({
        pinned,
        expectedRemoteHeadSha: sha,
      });
      expect(
        runtimeCommandBodySchema.safeParse({ ...command, pinned: { ...pinned, sourceSha: "abc" } })
          .success,
      ).toBe(false);
    }
    expect(runtimeCommandBodySchema.parse(command)).toMatchObject({ expectedRemoteHeadSha: sha });
    expect(
      runtimeCommandBodySchema.parse({ ...command, alreadyLandedProofSha: sha }),
    ).toMatchObject({
      alreadyLandedProofSha: sha,
    });
    for (const invalid of ["abc1234", "0".repeat(40), "a".repeat(64), sha + "\n"])
      expect(
        runtimeCommandBodySchema.safeParse({ ...command, alreadyLandedProofSha: invalid }).success,
      ).toBe(false);
    expect(runtimeCommandBodySchema.safeParse({ ...command, branch: "bad..branch" }).success).toBe(
      false,
    );
    expect(
      runtimeCommandBodySchema.safeParse({ ...command, expectedRemoteHeadSha: "0".repeat(40) })
        .success,
    ).toBe(false);
    expect(
      runtimeCommandBodySchema.safeParse({ ...command, expectedRemoteHeadSha: "abc1234" }).success,
    ).toBe(false);
  });

  it("validates negotiated push evidence on failure signals", () => {
    const signal = {
      type: "GitPushFinished",
      pushId: "push:1",
      branch: "feature/pr",
      error: "Unconfirmed send",
      attemptedHeadSha: sha,
    };
    expect(runtimeSignalSchema.parse(signal)).toMatchObject({ attemptedHeadSha: sha });
    for (const invalid of ["abc1234", "0".repeat(40), "a".repeat(64), sha + "\n"])
      expect(runtimeSignalSchema.safeParse({ ...signal, attemptedHeadSha: invalid }).success).toBe(
        false,
      );
  });

  it("accepts checked-out SHA evidence and typed refusal signals", () => {
    const signal = { type: "AgentSpawned", agentId: "42", pid: 7, checkedOutHeadSha: sha };
    expect(runtimeSignalSchema.parse(signal)).toMatchObject({ checkedOutHeadSha: sha });
    expect(runtimeSignalSchema.safeParse({ ...signal, checkedOutHeadSha: "abc1234" }).success).toBe(
      false,
    );
    expect(
      runtimeSignalSchema.parse({
        type: "GitPushFinished",
        pushId: "push:1",
        branch: "feature/pr",
        errorClass: "remote_head_moved",
        error: "ExpectedRemoteRefMoved: feature/pr",
      }),
    ).toHaveProperty("errorClass", "remote_head_moved");
  });

  it("validates immutable launch modes and preserves them in saved launches", () => {
    const identity = {
      branch: base.branch,
      repositoryUrl: "https://example.com/repo.git",
      epoch: 2,
    };
    for (const mode of [
      { mode: "initial", expectedRemoteHeadSha: sha },
      { mode: "adopt", adoptLocalExpectedSha: sha },
      { mode: "preserve" },
    ]) {
      const codeTargetLaunch = codeTargetLaunchSchema.parse({ ...identity, ...mode });
      expect(
        durableSpawnLaunchSchema.parse({
          initialPrompt: "prompt",
          adapterType: "codex",
          model: "test",
          jwtRole: "coordinator",
          gitConfig: null,
          linkedRepos: [],
          codeTargetLaunch,
        }).codeTargetLaunch,
      ).toEqual(codeTargetLaunch);
    }
    expect(codeTargetLaunchSchema.safeParse({ ...identity, mode: "adopt" }).success).toBe(false);
    expect(
      codeTargetLaunchSchema.safeParse({
        ...identity,
        mode: "preserve",
        expectedRemoteHeadSha: sha,
      }).success,
    ).toBe(false);
  });

  it("blocks target pushes until a lease is confirmed and recovery has cleared", () => {
    const codeTarget = taskCodeTargetSchema.parse({
      kind: "trigger_pr_head",
      repository: {
        provider: "github",
        repoUrl: "https://example.com/repo.git",
        forgeRepoId: null,
      },
      branch: base.branch,
      baseBranch: base.parentBranch,
      initialHeadSha: sha,
    });
    const task = {
      codeTarget,
      codeTargetRemoteHeadSha: sha,
      codeTargetAdoptFromSha: null,
      codeTargetPushRefusedAt: null,
    };
    expect(isCodeTargetTask(task)).toBe(true);
    expect(codeTargetPushBlockedReason(task)).toBeNull();
    for (const state of [
      { codeTargetRemoteHeadSha: null },
      { codeTargetAdoptFromSha: sha },
      { codeTargetPushRefusedAt: new Date() },
    ])
      expect(codeTargetPushBlockedReason({ ...task, ...state })).toBe("code_target_push_blocked");
    expect(
      codeTargetPushBlockedReason({ ...task, codeTarget: null, codeTargetRemoteHeadSha: null }),
    ).toBeNull();
  });
});

describe("WriteAgentFiles conflict protocol", () => {
  const command = () => ({
    type: "WriteAgentFiles" as const,
    agentId: "7",
    projectSlug: "unc",
    expectedExecutionGeneration: 2,
    expectedSpawnIncarnationId: crypto.randomUUID(),
    files: [
      { relativePath: "unc/mem/42.md", content: "Body" },
      { relativePath: "unc/mem/.42.md.version", content: "sAb.7" },
    ],
  });
  it("accepts exact body/sidecar pairs in either order", () => {
    const value = command();
    expect(writeAgentFilesCommandSchema.parse(value)).toEqual(value);
    expect(
      writeAgentFilesCommandSchema.parse({ ...value, files: [...value.files].reverse() }).files,
    ).toHaveLength(2);
  });
  it("rejects mismatched paths, duplicate paths, unsafe tokens and UTF-8/envelope limits", () => {
    const value = command();
    for (const files of [
      [],
      [value.files[0]],
      [value.files[0], value.files[0]],
      [{ relativePath: "../mem/42.md", content: "x" }, value.files[1]],
      [value.files[0], { relativePath: "unc/mem/.42.md.version", content: "sunsafe/id.1" }],
      [{ relativePath: "unc/mem/42.md", content: "💥".repeat(262145) }, value.files[1]],
    ])
      expect(writeAgentFilesCommandSchema.safeParse({ ...value, files }).success).toBe(false);
    expect(
      writeAgentFilesCommandSchema.safeParse({
        ...value,
        files: Array.from({ length: 33 }, (_, index) => [
          { relativePath: `unc/mem/${String(index + 1)}.md`, content: "body" },
          { relativePath: `unc/mem/.${String(index + 1)}.md.version`, content: "1" },
        ]).flat(),
      }).success,
    ).toBe(false);
  });
  it("requires strict ACK entries and absolute normalized paths", () => {
    expect(
      writeAgentFilesResultSchema.safeParse({
        files: [{ relativePath: "unc/mem/42.md", path: "/repos/agents/7/unc/mem/42.md" }],
      }).success,
    ).toBe(true);
    expect(
      writeAgentFilesResultSchema.safeParse({
        files: [{ relativePath: "unc/mem/42.md", path: "relative" }],
      }).success,
    ).toBe(false);
    expect(
      writeAgentFilesResultSchema.safeParse({
        files: [{ relativePath: "unc/mem/42.md", path: "/repos/../42", extra: true }],
      }).success,
    ).toBe(false);
  });
});

describe("mergeability verification protocol", () => {
  it("accepts old responses and explicit computation state without treating absent evidence as checking", () => {
    const base = {
      id: "1",
      number: 1,
      state: "open",
      webUrl: "https://github.com/o/r/pull/1",
      mergeable: false,
      targetBranch: "main",
      headBranch: "feature",
      headSha: "a".repeat(40),
      mergeCommitSha: null,
      mergedAt: null,
    };
    expect(pullRequestStatusSchema.parse(base).mergeabilityState).toBeUndefined();
    for (const mergeabilityState of ["checking", "settled", "unknown"])
      expect(pullRequestStatusSchema.parse({ ...base, mergeabilityState }).mergeabilityState).toBe(
        mergeabilityState,
      );
  });
  it("requires full head identity and exact inspection evidence", () => {
    const command = {
      type: "InspectGitMergeability",
      agentId: "1",
      repoUrl: "https://github.com/o/r",
      verifiedOwner: { ...exampleOwner, forgeOrigin: "https://github.com" },
      branch: "feature",
      baseBranch: "main",
      expectedHeadSha: "a".repeat(40),
    };
    expect(runtimeCommandBodySchema.parse(command)).toEqual(command);
    expect(
      runtimeCommandBodySchema.safeParse({ ...command, expectedHeadSha: "abcdef0" }).success,
    ).toBe(false);
    const verdict = { headSha: "a".repeat(40), baseSha: "b".repeat(40), mergeable: false };
    expect(gitMergeabilityResultSchema.parse(verdict)).toEqual(verdict);
    expect(gitMergeabilityResultSchema.safeParse({ ...verdict, baseSha: null }).success).toBe(
      false,
    );
  });
});

describe("McpStdioExited strict signal schema", () => {
  const signal = {
    type: "McpStdioExited",
    agentId: "7",
    executionGeneration: 0,
    spawnIncarnationId: "incarnation",
    alias: "fetch",
    integrationId: "integration",
    launchId: "00000000-0000-4000-8000-000000000007",
    command: "uvx",
    package: "mcp-server-fetch==1.2.0",
    exitCode: null,
    signal: null,
    error: null,
    stderrTail: "",
  };
  it("requires explicit nullable diagnostics and permits only fixed runtime errors", () => {
    for (const error of [
      null,
      "launcher not found",
      "spawn failed",
      "initialize timed out",
      "stdout message exceeded limit",
      "malformed stdout",
    ]) {
      expect(runtimeSignalSchema.safeParse({ ...signal, error }).success).toBe(true);
    }
    for (const field of Object.keys(signal)) {
      const missing = { ...signal };
      Reflect.deleteProperty(missing, field);
      expect(runtimeSignalSchema.safeParse(missing).success, field).toBe(false);
    }
  });
  it.each([
    { extra: true },
    { error: "secret arbitrary exception" },
    { error: "x".repeat(257) },
    { command: "sh" },
    { launchId: "not-a-uuid" },
    { executionGeneration: -1 },
    { exitCode: 1.5 },
    { signal: "SIGTERM" },
    { stderrTail: null },
    { stderrTail: "a".repeat(4097) },
    { stderrTail: "😀".repeat(1025) },
  ])("rejects invalid signal patch %#", (patch) => {
    expect(runtimeSignalSchema.safeParse({ ...signal, ...patch }).success).toBe(false);
  });
  it.each(["a".repeat(4096), "😀".repeat(1024), "é".repeat(2048)])(
    "accepts exact UTF-8 byte boundary %#",
    (stderrTail) => {
      expect(
        runtimeSignalSchema.safeParse({
          ...signal,
          command: "npx",
          exitCode: 0,
          signal: 15,
          stderrTail,
        }).success,
      ).toBe(true);
    },
  );
});

describe("agent data commands", () => {
  const maxAgentId = 2_147_483_647;

  it.each([
    ["RemoveCheckout", removeCheckoutCommand],
    ["RemoveAgent", removeAgentCommand],
  ] as const)("%s carries only a numeric agent ID", (type, buildCommand) => {
    for (const agentId of [1, maxAgentId]) {
      expect(runtimeCommandBodySchema.parse(buildCommand(agentId))).toEqual({ type, agentId });
    }
    for (const agentId of [undefined, null, "1", -1, 0, 1.5, maxAgentId + 1]) {
      expect(runtimeCommandBodySchema.safeParse({ type, agentId }).success).toBe(false);
    }
    expect(runtimeCommandBodySchema.safeParse({ ...buildCommand(1), ...exact }).success).toBe(
      false,
    );
  });

  it("requires a nullable numeric listing cursor", () => {
    for (const after of [null, 1, maxAgentId]) {
      expect(runtimeCommandBodySchema.parse(listAgentIdsCommand(after))).toEqual({
        type: "ListAgentIds",
        after,
      });
    }
    for (const after of [undefined, "1", -1, 0, 1.5, maxAgentId + 1]) {
      expect(runtimeCommandBodySchema.safeParse({ type: "ListAgentIds", after }).success).toBe(
        false,
      );
    }
  });

  it("requires both listing fields and a bounded, strictly ascending page", () => {
    for (const page of [
      { ids: [], next: null },
      { ids: [1, maxAgentId], next: null },
      { ids: Array.from({ length: 10_000 }, (_, i) => i + 1), next: 10_000 },
    ]) {
      expect(listAgentIdsResultSchema.parse(page)).toEqual(page);
    }
    for (const page of [
      { ids: [], next: "1" },
      { ids: [] },
      { next: null },
      { ids: null, next: null },
      { ids: [2, 1], next: null },
      { ids: [1, 1], next: null },
      { ids: Array.from({ length: 10_001 }, (_, i) => i + 1), next: null },
    ]) {
      expect(listAgentIdsResultSchema.safeParse(page).success).toBe(false);
    }
    for (const id of ["1", null, -1, 0, 1.5, maxAgentId + 1]) {
      expect(listAgentIdsResultSchema.safeParse({ ids: [id], next: null }).success).toBe(false);
    }
    for (const next of [-1, 0, 1.5, maxAgentId + 1]) {
      expect(listAgentIdsResultSchema.safeParse({ ids: [1], next }).success).toBe(false);
    }
  });

  it("requires done and omits unavailable removal result fields rather than sending null", () => {
    for (const schema of [removeAgentResultSchema, removeCheckoutResultSchema]) {
      expect(schema.parse({ done: true })).toEqual({ done: true });
      const unfinished = { done: false, retrySoon: true, error: "busy" };
      expect(schema.parse(unfinished)).toEqual(unfinished);
      expect(schema.safeParse({}).success).toBe(false);
      for (const key of ["done", "retrySoon", "error"]) {
        const result = { done: true, [key]: null };
        expect(schema.safeParse(result).success).toBe(false);
      }
    }
  });

  it("allows a kept session only for RemoveCheckout", () => {
    const session = { id: "session", resumable: true };
    for (const result of [
      { done: true, session },
      { done: true, session: { ...session, replaces: "previous" } },
    ]) {
      expect(removeCheckoutResultSchema.parse(result)).toEqual(result);
      expect(removeAgentResultSchema.safeParse(result).success).toBe(false);
    }
    for (const invalid of [null, { id: "session" }, { ...session, replaces: null }]) {
      expect(removeCheckoutResultSchema.safeParse({ done: true, session: invalid }).success).toBe(
        false,
      );
    }
  });
});

describe("ConfigureToolchains", () => {
  const tool = { tool: "node", version: "22.11.0" };
  const retention = {
    repoUrl: "https://github.com/org/repo",
    verifiedOwner: { provider: "github", forgeOrigin: "https://github.com", repositoryId: "42" },
    days: null,
  };
  const command = {
    type: "ConfigureToolchains",
    toolchains: [tool],
    repoRetentionDays: [retention],
    retentionComplete: true,
  };

  it("requires a retention completeness boolean", () => {
    const incomplete = { ...command, retentionComplete: false };
    expect(runtimeCommandBodySchema.parse(incomplete)).toEqual(incomplete);
    for (const retentionComplete of [undefined, null, "true"]) {
      expect(runtimeCommandBodySchema.safeParse({ ...command, retentionComplete }).success).toBe(
        false,
      );
    }
  });

  it.each([
    "22.11.0",
    "v1.2.3",
    "3.13.0rc1",
    "1.0.0-beta.1",
    "1.2.3-rc.1+build.5",
    "nightly-2026-08-13",
    "pypy3.10-7.3.17",
    "temurin-21.0.5+11.0.LTS",
    "jruby-9.4.9.0",
    "r27c",
    "extended_0.140.0",
    "20240101",
    "12345",
    "22.11",
    "1." + "0".repeat(62),
  ])("accepts version %s and preserves null days", (version) => {
    const input = { ...command, toolchains: [{ ...tool, version }] };
    expect(runtimeCommandBodySchema.parse(input)).toEqual(input);
  });

  it.each([
    "",
    "1." + "0".repeat(63),
    "é".repeat(33),
    "latest",
    "LTS",
    "lts-iron",
    "stable",
    "beta",
    "nightly",
    "master",
    "main",
    "system",
    "22",
    "v22",
    "2024",
    "v2024",
    "sub-1:20",
    "SuB-python-2.1",
    "prefix:22",
    "ref:main",
    "path:/x",
    "-1.0",
    ".1",
    "1.0/2",
    "1 0",
    "lts/*",
    "1." + "a".repeat(61) + "!",
  ])("rejects version %j", (version) => {
    expect(
      runtimeCommandBodySchema.safeParse({ ...command, toolchains: [{ ...tool, version }] })
        .success,
    ).toBe(false);
  });

  it("rejects a 100,000-character version", () => {
    const version = "1." + "0".repeat(99_998);
    expect(
      runtimeCommandBodySchema.safeParse({ ...command, toolchains: [{ ...tool, version }] })
        .success,
    ).toBe(false);
  });

  it.each(["Node", "asdf:node", "github:org/../repo", "pipx:@org/pkg", "jq; echo"])(
    "rejects malformed tool %j",
    (name) => {
      expect(
        runtimeCommandBodySchema.safeParse({ ...command, toolchains: [{ ...tool, tool: name }] })
          .success,
      ).toBe(false);
    },
  );

  it("bounds both collections and keeps the command and rows strict", () => {
    const atLimit = {
      ...command,
      toolchains: Array.from({ length: 50 }, (_, i) => ({ ...tool, version: `22.0.${String(i)}` })),
      repoRetentionDays: Array.from({ length: 16_384 }, (_, i) => ({
        ...retention,
        repoUrl: `https://github.com/org/repo-${String(i)}`,
      })),
    };
    expect(runtimeCommandBodySchema.safeParse(atLimit).success).toBe(true);
    for (const invalid of [
      { ...atLimit, toolchains: [...atLimit.toolchains, tool] },
      { ...atLimit, repoRetentionDays: [...atLimit.repoRetentionDays, retention] },
      { ...command, extra: true },
      { ...command, toolchains: [{ ...tool, extra: true }] },
      { ...command, repoRetentionDays: [{ ...retention, extra: true }] },
      { ...command, repoRetentionDays: [{ ...retention, days: undefined }] },
      { ...command, repoRetentionDays: [{ ...retention, verifiedOwner: undefined }] },
      {
        ...command,
        repoRetentionDays: [
          { ...retention, verifiedOwner: { ...retention.verifiedOwner, extra: true } },
        ],
      },
      ...[0, 3651, 1.5, "7"].map((days) => ({
        ...command,
        repoRetentionDays: [{ ...retention, days }],
      })),
    ]) {
      expect(runtimeCommandBodySchema.safeParse(invalid).success).toBe(false);
    }
  });

  it.each([
    { outcome: "unknown" },
    { outcome: "applied" },
    { outcome: "applied", installRunId: "not-a-ulid" },
    { outcome: "applied", installRunId: "01ARZ3NDEKTSV4RRFFQ69G5FAW", extra: true },
    { outcome: "alreadyApplied", installRunId: "01ARZ3NDEKTSV4RRFFQ69G5FAW" },
    { outcome: "ignored", extra: true },
    { outcome: "late", extra: true },
  ])("rejects malformed ack result %j", (result) => {
    expect(configureToolchainsAckResultSchema.safeParse(result).success).toBe(false);
  });
});

describe("toolchain install status signals", () => {
  const run = {
    installRunId: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
    instanceId: "898e0dae-a920-4836-9929-11bc2460b9e7",
  };
  const start = { type: "ToolchainsInstallStarted", ...run };
  const waited = {
    agentId: "42",
    executionGeneration: 3,
    spawnIncarnationId: "2bf144ba-45a8-4356-b2bd-0925547aa930",
  };
  const finish = {
    type: "ToolchainsInstallFinished",
    ...run,
    outcome: "failed",
    waitedAgents: [waited],
  };

  it("accepts both strict runtime-scoped shapes, with an optional capped tail", () => {
    for (const signal of [
      start,
      finish,
      {
        ...finish,
        outcome: "timedOut",
        error: "timed out",
        errorTail: "é".repeat(1024),
      },
      { ...finish, outcome: "ok", waitedAgents: [] },
    ]) {
      expect(runtimeSignalSchema.parse(signal)).toEqual(signal);
    }
  });

  it.each([
    { ...start, agentId: waited.agentId },
    { ...start, installRunId: "not-a-ulid" },
    { ...finish, instanceId: "not-a-uuid" },
    { ...finish, outcome: "timed_out" },
    { ...finish, errorTail: "é".repeat(1025) },
    { ...finish, errorTail: Array(21).fill("line").join("\n") },
    { ...finish, waitedAgents: undefined },
    { ...finish, waitedAgents: Array.from({ length: 4097 }, () => waited) },
    { ...finish, waitedAgents: [{ ...waited, extra: true }] },
    { ...finish, waitedAgents: [{ ...waited, spawnIncarnationId: undefined }] },
  ])("rejects malformed status signal %#", (signal) => {
    expect(runtimeSignalSchema.safeParse(signal).success).toBe(false);
  });
});

describe("runtime manifest changed files", () => {
  it.each([
    { type: "WorktreeChanged", agentId: "1", dirty: true, uncommittedOnly: true },
    {
      type: "CommitDetected",
      agentId: "1",
      sha: "a".repeat(40),
      branch: "main",
      message: "commit",
    },
  ])("$type requires both line counts", (signal) => {
    const file = { path: "a.ts", kind: "modified", additions: 0, deletions: 0 };
    expect(runtimeSignalSchema.safeParse({ ...signal, changedFiles: [file] }).success).toBe(true);
    for (const field of ["additions", "deletions"]) {
      expect(
        runtimeSignalSchema.safeParse({
          ...signal,
          changedFiles: [{ ...file, [field]: undefined }],
        }).success,
      ).toBe(false);
    }
  });
});
