import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";
import { describe, expect, it } from "vitest";
import { type JsonObject } from "@/lib/json-value";
import {
  CommandAckRejectedError,
  authenticateCliCommand,
  cancelQueuedInputCommand,
  exportAgentSessionCommand,
  interruptAgentCommand,
  presentFileCommand,
  prepareRepoCommand,
  runDevServerCommand,
  spawnAgentCommand,
  stopAgentCommand,
  stopDevServerCommand,
} from "@/server/runtime/commands";
import {
  commandAckSchema,
  controlPlaneToRuntimeMessageSchema,
  interruptAgentOutcomeSchema,
  runtimeSignalSchema,
  runtimeCommandBodySchema,
  RUNTIME_PROTOCOL_VERSION,
  DIAL_OUT_OFF_PREFIX,
  serializeControlPlaneMessage,
  type ControlPlaneToRuntimeMessage,
} from "@/server/runtime/protocol";

describe("commands", () => {
  it("prepares a repository with sealed credentials and no agent identity", () => {
    const command = prepareRepoCommand(
      "https://github.com/o/r",
      {
        envelope: TEST_SEALED_ENVELOPE,
        authScheme: "github_token",
        principal: "pat",
        expiresAt: null,
        coverageFence: null,
        authority: null,
      },
      {
        provider: "github",
        forgeOrigin: "https://github.com",
        repositoryId: "123",
      },
    );
    expect(runtimeCommandBodySchema.parse(command)).toEqual(command);
    expect(command).not.toHaveProperty("agentId");
    expect(runtimeCommandBodySchema.safeParse({ ...command, authScheme: null }).success).toBe(
      false,
    );
    expect(runtimeCommandBodySchema.safeParse({ ...command, agentId: "1" }).success).toBe(false);
  });
  function baseSpawnOpts() {
    return {
      agentId: "1",
      taskId: "7",
      adapterType: "claude" as const,
      config: {
        model: "sonnet",
        extraArgs: [],
        env: {},
        sealedEnv: {},
        inactivityIdleSecs: 120,
        autoCompactTokens: 300_000,
      },
      mcpConfig: { mcpConfigRevision: 1, servers: {} },
      projectSlug: "project",
      files: [],
    };
  }

  it("keeps classified redaction admission failure permanent and bounded", () => {
    const error = new CommandAckRejectedError(
      "push",
      "untrusted detail",
      "redaction_capacity_exceeded",
    );
    expect(error).toMatchObject({
      message: "runtime redaction registry is full",
      ackError: "runtime redaction registry is full",
      errorCode: "redaction_capacity_exceeded",
    });
  });

  it("keeps a permanent cleanup denial's runtime diagnostic", () => {
    const detail = 'rmdir "data" denied: containing directory is uid 999 gid 999 mode 0700';
    const ack = commandAckSchema.parse({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: "01JEFFECT0000000000000000A",
      accepted: false,
      errorCode: "cleanup_permission_denied",
      error: detail,
    });
    expect(new CommandAckRejectedError("remove", detail, ack.errorCode)).toMatchObject({
      message: `Command rejected: ${detail}`,
      ackError: detail,
      errorCode: "cleanup_permission_denied",
    });
  });

  describe("spawnAgentCommand", () => {
    it("emits protocol launch identity, project, files, and command guardrails", () => {
      const incarnation = crypto.randomUUID();
      const command = spawnAgentCommand({
        ...baseSpawnOpts(),
        config: {
          ...baseSpawnOpts().config,
          guardrailPolicy: { commandPrefixes: [["git", "push"], ["rm"]] },
        },
        files: [{ path: "host/wireframe/schema.json", content: "{}" }],
        spawnIncarnationId: incarnation,
      });
      expect(RUNTIME_PROTOCOL_VERSION).toBe(37);
      expect(command).toMatchObject({
        type: "SpawnAgent",
        taskId: "7",
        projectSlug: "project",
        files: [{ path: "host/wireframe/schema.json", content: "{}" }],
        spawnIncarnationId: incarnation,
        config: { guardrailPolicy: { commandPrefixes: [["git", "push"], ["rm"]] } },
      });
      expect(runtimeCommandBodySchema.safeParse(command).success).toBe(true);
    });

    it("emits strict and provisional resume policy explicitly", () => {
      expect(spawnAgentCommand({ ...baseSpawnOpts(), sessionId: "strict-session" })).toMatchObject({
        sessionId: "strict-session",
        sessionResumePolicy: "required",
      });
      expect(
        spawnAgentCommand({
          ...baseSpawnOpts(),
          sessionId: "candidate-session",
          sessionResumePolicy: "provisional",
        }),
      ).toMatchObject({
        sessionId: "candidate-session",
        sessionResumePolicy: "provisional",
      });
    });

    it("round-trips through the wire schema", () => {
      const cmd = spawnAgentCommand(baseSpawnOpts());
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "command" as const,
        commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        command: cmd,
      });
      expect(parsed.success).toBe(true);
    });
  });

  describe("runtime I/O command execution authority", () => {
    const expected = {
      devServerId: "dev-1",
      executionGeneration: 7,
      spawnIncarnationId: "00000000-0000-4000-8000-000000000007",
    };

    it("builds RunDevServer with exact generation and incarnation", () => {
      const command = runDevServerCommand("42", "dev-1", "pnpm dev", "app", expected);
      expect(command).toEqual({
        type: "RunDevServer",
        agentId: "42",
        devServerId: "dev-1",
        command: "export UNC_CLOUD_ACCESS=none DO_NOT_TRACK=1\npnpm dev",
        cwd: "app",
        expectedExecutionGeneration: 7,
        expectedSpawnIncarnationId: expected.spawnIncarnationId,
      });
      expect(runtimeCommandBodySchema.safeParse(command).success).toBe(true);
    });

    it("disables unc cloud dial-out in the preview shell and preserves the tool's command length budget", () => {
      const command = 'printf "%s %s" "$UNC_CLOUD_ACCESS" "$DO_NOT_TRACK" #'.padEnd(65_535, "x");
      const wrapped = runDevServerCommand("42", "dev-1", command, "app", expected);
      expect(runtimeCommandBodySchema.parse(wrapped)).toEqual(wrapped);
      if (wrapped.type !== "RunDevServer") throw new Error("Expected a RunDevServer command");
      expect(wrapped.command).toBe(DIAL_OUT_OFF_PREFIX + command);
      expect(
        execFileSync("sh", ["-c", wrapped.command], {
          env: { ...process.env, UNC_CLOUD_ACCESS: "all", DO_NOT_TRACK: "0" },
          encoding: "utf8",
        }),
      ).toBe("none 1");
      expect(
        runtimeCommandBodySchema.safeParse({ ...wrapped, command: wrapped.command + "x" }).success,
      ).toBe(false);
    });

    it("denies all dial-out in a production child launched by RunDevServer", async () => {
      let connections = 0;
      const server = createServer((socket) => {
        connections++;
        socket.destroy();
      });
      server.listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing TCP listener");
        const command =
          'exec "$PREVIEW_NODE" node_modules/tsx/dist/cli.mjs --eval "$PREVIEW_CHILD"';
        const wrapped = runDevServerCommand("42", "dev-1", command, "app", expected);
        if (wrapped.type !== "RunDevServer") throw new Error("Expected a RunDevServer command");
        const child = `
          import assert from "node:assert/strict";
          import { dialOutDecision } from "./src/server/unc-cloud/access";
          import { uncCloudFetch, DialOutDeniedError } from "./src/server/unc-cloud/fetch";
          void (async () => {
            assert.equal(process.env.NODE_ENV, "production");
            assert.equal(process.env.E2E_DB, undefined);
            const isControl = process.env.PREVIEW_MODE === "control";
            assert.equal(process.env.DO_NOT_TRACK, isControl ? undefined : "1");
            for (const gate of ["telemetry", "runtimes", "uncover", "account", "any"]) {
              const decision = dialOutDecision(gate);
              if (isControl) {
                assert.deepEqual(decision, { allowed: true, seamOrigin: null });
              } else {
                const reason = "UNC_CLOUD_ACCESS excludes " + gate;
                assert.deepEqual(decision, { allowed: false, reason });
                await assert.rejects(uncCloudFetch(gate, process.env.PREVIEW_TARGET), (error) => {
                  assert.ok(error instanceof DialOutDeniedError);
                  assert.equal(error.gate, gate);
                  assert.equal(error.reason, reason);
                  return true;
                });
              }
            }
            console.log("checked every gate");
          })().catch((error) => { console.error(error); process.exitCode = 1; });
        `;
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          NODE_ENV: "production",
          UNC_PUBLIC_URL: "https://example.test",
          UNC_CLOUD_ACCESS: "all",
          PREVIEW_NODE: process.execPath,
          PREVIEW_CHILD: child,
          PREVIEW_TARGET: `https://127.0.0.1:${address.port}`,
        };
        delete env.E2E_DB;
        delete env.DO_NOT_TRACK;
        delete env.UNC_CLOUD_URL;
        for (const [payload, mode, overrides] of [
          [command, "control", {}],
          [wrapped.command, "preview", {}],
          [wrapped.command, "preview", { DO_NOT_TRACK: "0" }],
        ] as const) {
          const { stdout } = await promisify(execFile)("sh", ["-c", payload], {
            env: { ...env, ...overrides, PREVIEW_MODE: mode },
            timeout: 15_000,
          });
          expect(stdout.trim()).toBe("checked every gate");
        }
        expect(connections).toBe(0);
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      }
    });

    it("builds StopDevServer with the exact handle owner", () => {
      const command = stopDevServerCommand("42", expected);
      expect(command).toEqual({
        type: "StopDevServer",
        agentId: "42",
        expectedDevServerId: "dev-1",
        expectedExecutionGeneration: 7,
        expectedSpawnIncarnationId: expected.spawnIncarnationId,
      });
      expect(runtimeCommandBodySchema.safeParse(command).success).toBe(true);
    });

    it("builds PresentFile with execution and observed path authority", () => {
      const command = presentFileCommand("42", "report.html", "Report", "present-1", {
        ...expected,
        uploadUrl: "https://cp.example/upload",
        maxBytes: 1073741824,
      });
      expect(command).toEqual({
        type: "PresentFile",
        agentId: "42",
        path: "report.html",
        title: "Report",
        presentId: "present-1",
        uploadUrl: "https://cp.example/upload",
        maxBytes: 1073741824,
        expectedExecutionGeneration: 7,
        expectedSpawnIncarnationId: expected.spawnIncarnationId,
      });
      expect(runtimeCommandBodySchema.safeParse(command).success).toBe(true);
    });

    it.each([
      ["RunDevServer", runDevServerCommand("42", "dev-1", "pnpm dev", "app", expected)],
      ["StopDevServer", stopDevServerCommand("42", expected)],
    ] as const)("strictly requires both authority fields on %s", (_type, command) => {
      for (const field of ["expectedExecutionGeneration", "expectedSpawnIncarnationId"] as const) {
        const missing = { ...command };
        Reflect.deleteProperty(missing, field);
        expect(runtimeCommandBodySchema.safeParse(missing).success, field).toBe(false);
      }
      expect(
        runtimeCommandBodySchema.safeParse({ ...command, unexpectedFence: true }).success,
      ).toBe(false);
    });

    it("strictly requires the exact dev-server identity on StopDevServer", () => {
      const command = stopDevServerCommand("42", expected);
      const missing = { ...command };
      Reflect.deleteProperty(missing, "expectedDevServerId");
      expect(runtimeCommandBodySchema.safeParse(missing).success).toBe(false);
    });
  });

  describe("stopAgentCommand", () => {
    it("requires and serializes the exact generation and spawn incarnation", () => {
      const incarnation = crypto.randomUUID();
      expect(stopAgentCommand("42", "replace", true, 7, incarnation)).toEqual({
        type: "StopAgent",
        agentId: "42",
        reason: "replace",
        keepWorktree: true,
        expectedExecutionGeneration: 7,
        expectedSpawnIncarnationId: incarnation,
      });
      expect(
        runtimeCommandBodySchema.safeParse(stopAgentCommand("42", undefined, true, 7, incarnation))
          .success,
      ).toBe(true);
    });

    it("rejects a stop without exact spawn identity", () => {
      expect(
        runtimeCommandBodySchema.safeParse({
          type: "StopAgent",
          agentId: "42",
          expectedExecutionGeneration: 0,
        }).success,
      ).toBe(false);
    });
  });

  describe("interruptAgentCommand", () => {
    it("requires the conditional incarnation and epoch as a pair", () => {
      const spawnIncarnationId = crypto.randomUUID();
      expect(interruptAgentCommand("42", 0, { spawnIncarnationId, turnEpoch: 7 })).toEqual({
        type: "InterruptAgent",
        agentId: "42",
        expectedExecutionGeneration: 0,
        expectedSpawnIncarnationId: spawnIncarnationId,
        expectedTurnEpoch: 7,
      });
      // The execution-generation fence travels on every interrupt, including the
      // unconditional one — the two fences are independent.
      expect(interruptAgentCommand("42", 3)).toEqual({
        type: "InterruptAgent",
        agentId: "42",
        expectedExecutionGeneration: 3,
      });
      expect(
        runtimeCommandBodySchema.safeParse({
          type: "InterruptAgent",
          agentId: "42",
          expectedTurnEpoch: 7,
        }).success,
      ).toBe(false);
    });

    it("validates conditional outcomes and incarnation-bearing signals", () => {
      const spawnIncarnationId = crypto.randomUUID();
      for (const status of ["applied", "no_active_turn", "incarnation_mismatch", "turn_mismatch"]) {
        expect(interruptAgentOutcomeSchema.parse({ status })).toEqual({ status });
      }
      expect(
        runtimeSignalSchema.safeParse({
          type: "AgentSpawned",
          agentId: "42",
          spawnIncarnationId,
          turnEpoch: 9,
          pid: 123,
        }).success,
      ).toBe(true);
      expect(
        runtimeSignalSchema.safeParse({
          type: "AgentSpawned",
          agentId: "42",
          spawnIncarnationId: "stale-not-a-uuid",
          turnEpoch: 9,
          pid: 123,
        }).success,
      ).toBe(false);
    });

    it("rejects oversized and non-portable spawn policies", () => {
      const base = spawnAgentCommand(baseSpawnOpts());
      if (base.type !== "SpawnAgent") throw new Error("expected SpawnAgent");
      expect(
        runtimeCommandBodySchema.safeParse({
          ...base,
          config: {
            ...base.config,
            guardrailPolicy: { commandPrefixes: Array.from({ length: 65 }, () => ["git"]) },
          },
        }).success,
      ).toBe(false);
      expect(
        runtimeCommandBodySchema.safeParse({
          ...base,
          config: { ...base.config, guardrailPolicy: { commandPrefixes: [["bad token"]] } },
        }).success,
      ).toBe(false);
    });

    it("carries guardrail labels index-aligned and omits an empty list", () => {
      const labelled = spawnAgentCommand({
        ...baseSpawnOpts(),
        config: {
          ...baseSpawnOpts().config,
          guardrailPolicy: {
            commandPrefixes: [["git", "push"], ["rm"]],
            commandLabels: [
              { name: "No push", reason: "The control plane pushes." },
              { name: "No rm", reason: "Use git clean." },
            ],
          },
        },
      });
      expect(labelled).toMatchObject({
        config: {
          guardrailPolicy: {
            commandLabels: [
              { name: "No push", reason: "The control plane pushes." },
              { name: "No rm", reason: "Use git clean." },
            ],
          },
        },
      });
      expect(runtimeCommandBodySchema.safeParse(labelled).success).toBe(true);

      const empty = spawnAgentCommand({
        ...baseSpawnOpts(),
        config: {
          ...baseSpawnOpts().config,
          guardrailPolicy: { commandPrefixes: [["rm"]], commandLabels: [] },
        },
      });
      if (empty.type !== "SpawnAgent") throw new Error("expected SpawnAgent");
      expect(JSON.stringify(empty.config.guardrailPolicy)).toBe('{"commandPrefixes":[["rm"]]}');

      if (labelled.type !== "SpawnAgent") throw new Error("expected SpawnAgent");
      const withPolicy = (guardrailPolicy: JsonObject) =>
        runtimeCommandBodySchema.safeParse({
          ...labelled,
          config: { ...labelled.config, guardrailPolicy },
        }).success;
      expect(
        withPolicy({
          commandPrefixes: [["git", "push"], ["rm"]],
          commandLabels: [{ name: "No push", reason: "x" }],
        }),
      ).toBe(false);
      expect(
        withPolicy({ commandPrefixes: [["rm"]], commandLabels: [{ name: " \n ", reason: "x" }] }),
      ).toBe(false);
      expect(
        withPolicy({ commandPrefixes: [["rm"]], commandLabels: [{ name: "x", reason: "\t" }] }),
      ).toBe(false);
      expect(withPolicy({ commandPrefixes: [["rm"]], commandLabels: [] })).toBe(true);
    });
  });

  describe("cancelQueuedInputCommand", () => {
    it("round-trips the correlation id through the wire schema", () => {
      const incarnation = crypto.randomUUID();
      const deliveryAttemptId = crypto.randomUUID();
      const command = cancelQueuedInputCommand("42", deliveryAttemptId, incarnation);
      expect(command).toEqual({
        type: "CancelQueuedInput",
        agentId: "42",
        deliveryAttemptId,
        spawnIncarnationId: incarnation,
      });
      expect(
        controlPlaneToRuntimeMessageSchema.safeParse({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "command",
          commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          command,
        }).success,
      ).toBe(true);
    });
  });

  describe("exportAgentSessionCommand", () => {
    it("builds the runtime request with both capability URLs", () => {
      expect(
        exportAgentSessionCommand({
          agentId: "42",
          adapter: "codex",
          sessionId: "session-id",
          repoUrl: "git@example.com:acme/app.git",
          exportId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
          eventsUrl:
            "http://127.0.0.1:3000/api/session-export/01ARZ3NDEKTSV4RRFFQ69G5FAV/events?token=t",
          uploadUrl: "http://127.0.0.1:3000/api/session-export/01ARZ3NDEKTSV4RRFFQ69G5FAV?token=t",
          manifest: '{"exportId":"01ARZ3NDEKTSV4RRFFQ69G5FAV"}',
        }),
      ).toEqual({
        type: "ExportAgentSession",
        agentId: "42",
        adapter: "codex",
        sessionId: "session-id",
        repoUrl: "git@example.com:acme/app.git",
        exportId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        eventsUrl:
          "http://127.0.0.1:3000/api/session-export/01ARZ3NDEKTSV4RRFFQ69G5FAV/events?token=t",
        uploadUrl: "http://127.0.0.1:3000/api/session-export/01ARZ3NDEKTSV4RRFFQ69G5FAV?token=t",
        manifest: '{"exportId":"01ARZ3NDEKTSV4RRFFQ69G5FAV"}',
      });
    });
  });

  describe("authenticateCliCommand", () => {
    it("carries sealed Codex credentials through the wire schema", () => {
      const command = authenticateCliCommand("codex", {
        method: {
          ...TEST_SEALED_ENVELOPE,
          bind: { purpose: "cli-auth", target: "codex", label: "credentials.method" },
        },
      });
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "command",
        commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        command,
      });

      expect(parsed.success).toBe(true);
      if (parsed.success && parsed.data.command.type === "AuthenticateCLI") {
        expect(parsed.data.command.credentials).toEqual({
          method: {
            ...TEST_SEALED_ENVELOPE,
            bind: { purpose: "cli-auth", target: "codex", label: "credentials.method" },
          },
        });
      }
    });
  });

  describe("sealed command credentials", () => {
    it("requires sealedEnv and rejects plaintext credential values", () => {
      const command = spawnAgentCommand(baseSpawnOpts());
      if (command.type !== "SpawnAgent") throw new Error("Expected SpawnAgent");
      expect(command.config.sealedEnv).toEqual({});
      expect(command.config.env).toEqual({});
      expect(
        runtimeCommandBodySchema.safeParse({
          ...command,
          config: { ...command.config, sealedEnv: undefined },
        }).success,
      ).toBe(false);
      expect(
        runtimeCommandBodySchema.safeParse({
          ...command,
          config: { ...command.config, sealedEnv: { API_KEY: "synthetic-plaintext" } },
        }).success,
      ).toBe(false);
    });
  });
});

describe("commands.effort", () => {
  /**
   * `spawnAgentCommand` effort plumbing.
   *
   * No default effort: when `agentConfig.effort` is absent, the wire payload
   * must have NO `effort` key at all — not `effort: ""` or `effort: null` — so
   * the CLI adapter's own default wins. `spawnAgentCommand` builds a plain
   * object literal with `effort: opts.config.effort`, so the *JS* object always
   * has the key present (possibly `undefined`); what actually reaches the
   * runtime is what survives `JSON.stringify` via `serializeControlPlaneMessage`,
   * which drops `undefined`-valued keys. Assert absence at that wire level, not
   * just `.toBeUndefined()` on the in-memory object.
   */

  function baseSpawnOpts(effort?: string) {
    return {
      agentId: "1",
      taskId: "7",
      adapterType: "claude" as const,
      config: {
        model: "sonnet",
        ...(effort !== undefined ? { effort } : {}),
        extraArgs: [],
        env: {},
        sealedEnv: {},
        inactivityIdleSecs: 120,
        autoCompactTokens: 300_000,
      },
      mcpConfig: { mcpConfigRevision: 1, servers: {} },
      projectSlug: "project",
      files: [],
    };
  }

  function wireEnvelope(
    command: ReturnType<typeof spawnAgentCommand>,
  ): ControlPlaneToRuntimeMessage {
    return {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "command",
      commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      command,
    };
  }

  describe("spawnAgentCommand: effort plumbing", () => {
    it("carries effort in config when agentConfig.effort is set", () => {
      const cmd = spawnAgentCommand(baseSpawnOpts("high"));
      expect(cmd).toMatchObject({ type: "SpawnAgent", config: { effort: "high" } });
    });

    it("serialized wire payload includes the effort key and value when set", () => {
      const cmd = spawnAgentCommand(baseSpawnOpts("high"));
      const json = serializeControlPlaneMessage(wireEnvelope(cmd));
      const parsed = JSON.parse(json) as { command: { config: Record<string, string> } };
      expect(parsed.command.config.effort).toBe("high");
    });

    it("has NO effort key at all on the wire when agentConfig.effort is absent", () => {
      const cmd = spawnAgentCommand(baseSpawnOpts());
      const json = serializeControlPlaneMessage(wireEnvelope(cmd));
      const parsed = JSON.parse(json) as { command: { config: Record<string, string> } };
      expect("effort" in parsed.command.config).toBe(false);
      // Also assert the raw JSON text has no dangling `"effort"` fragment, in
      // case a future refactor emits `effort: null` instead of omitting it.
      expect(json.includes('"effort"')).toBe(false);
    });

    it("round-trips through the wire schema with effort set", () => {
      const cmd = spawnAgentCommand(baseSpawnOpts("medium"));
      const json = serializeControlPlaneMessage(wireEnvelope(cmd));
      const reParsed = JSON.parse(json) as ControlPlaneToRuntimeMessage;
      expect(reParsed.command.type).toBe("SpawnAgent");
      if (reParsed.command.type === "SpawnAgent") {
        expect(reParsed.command.config.effort).toBe("medium");
      }
    });
  });
});
