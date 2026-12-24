import { z } from "zod";
import { WebSocket } from "ws";
import JSZip from "jszip";
import type { SnapshotManifest } from "@/lib/diff-snapshot";
import { createPrivateKey, createPublicKey, createHash, randomUUID } from "node:crypto";
import { generateAccountKeyPair } from "@/server/kbs/hpke-node";
import {
  ACCOUNT_KEY_RELEASE_INFO,
  base64UrlSchema,
  publicKeySchema,
  ADMISSION_POP_INFO,
  createHpkeSuite,
  decodeBase64Url,
  encodeBase64Url,
  utf8,
} from "@/lib/sealed-secret";
import {
  controlPlaneToRuntimeMessageSchema,
  handshakeAckSchema,
  admissionProofSchema,
  RUNTIME_PROTOCOL_VERSION,
  runtimeSignalSchema,
  isEphemeralRuntimeTelemetrySignal,
  signalAckSchema,
  signalEnvelopeSchema,
  providerOpResultSchemas,
  mcpOAuthRefreshResultSchema,
  type ProviderOpResult,
  type ProviderOperation,
  type ProviderOperationType,
  type McpOAuthRefreshResult,
  type ControlPlaneToRuntimeMessage,
  type RuntimeCommandBody,
  type ListWorktreesResult,
  type PruneBranchesResult,
  type RuntimeHandshakeAdapter,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import type { JsonValue } from "@/lib/json-value";
import {
  activeAgentsSnapshotDigest,
  type ActiveAgentSnapshotDigestInput,
} from "@/server/runtime/snapshot-digest";

/**
 * Connects a genuinely-live runtime to the e2e server for the duration of a
 * spec, so UI that gates on a connected runtime is actually operable.
 *
 * `socketConnected` (`runtime.listForProject`) is `isRuntimeConnected(id)` — an
 * in-process map of OPEN WebSockets in `server/runtime/connection.ts`, not a DB
 * column. No fixture or DB injection can fake it; the only way to flip it is to
 * hold a real socket open against `/ws/runtime` and complete the handshake. This
 * is the same client-side handshake the vitest suite uses
 * (`tests/runtime/ws-protocol.test.ts`), pointed at the running e2e server
 * instead of an in-process one.
 *
 * The socket is inert by default: it sends the handshake and its empty
 * active-agent snapshot, then nothing else, and never acks a command. That is
 * enough for the control plane to treat the runtime
 * as live. Specs that start tasks must supply the command/agent behavior they
 * need explicitly.
 *
 * `{ ackCommands: true }` makes it answer every command with an accepting
 * `commandAck`. Needed by any spec that drives a control-plane path which AWAITS
 * a command: `sendRuntimeCommand` waits on the ack with a 30s timeout, so against
 * the inert default a single `SendInput` or `StopAgent` stalls the whole request
 * past any Playwright timeout. Acking does not make the runtime do anything — it
 * only stops the control plane blocking on a reply that will never come.
 * (Same client-side behaviour as the vitest runtime-WS harness.) The
 * exceptions are the worktree sweep's commands, whose acks must carry a
 * result: `ListWorktrees` gets an empty final page, and `PruneBranches` (sent
 * only to a fake advertising `prune_branches_v1`) reports nothing pruned.
 *
 * `{ results }` supplies typed command results; missing or invalid
 * ProviderOp/McpOAuthRefresh results fail assertNoErrors/close.
 * Retired ReadDiff/ReadBlob commands always fail the fake, including messages
 * that the current protocol schema cannot parse.
 */
/**
 * The subset of the runtime→control-plane signal envelope a spec has any reason
 * to synthesise. Narrow on purpose: everything else a real runtime emits either
 * needs a real agent process behind it or is already reachable through an e2e
 * procedure. Widen it deliberately, per signal, rather than opening it up.
 */
export type FakeRuntimeSignal =
  | { type: "RepoFetchDue"; agentId: string }
  | Omit<
      Extract<RuntimeSignal, { type: "BranchStatus" }>,
      "executionGeneration" | "spawnIncarnationId"
    >
  | Extract<
      RuntimeSignal,
      {
        type:
          | "ClaudeUsageReport"
          | "CodexUsageReport"
          | "SessionStarted"
          | "AdapterCatalogUpdated"
          | "AgentInactivityObserved";
      }
    >
  | {
      type: "AgentStateChanged";
      agentId: string;
      /**
       * Discriminated the way the protocol is, so `errored` cannot be sent
       * without the `errorType` the transcript's error rail reads, and
       * `working` can carry the activity the status line's detail row and its
       * elapsed counter are drawn from. Both were unreachable from here while
       * this was a bare `newState` union.
       */
      state:
        | { newState: "idle" | "unknown" }
        | {
            newState: "working";
            activity?:
              | { type: "tool_call" | "subagent" | "mcp_tool_call"; detail: string }
              | { type: "compacting" };
          }
        | { newState: "errored"; errorType: string; quotaResetTime?: string };
      startedDeliveryId?: string;
    }
  | {
      type: "InputSent";
      agentId: string;
      text: string;
      timestamp: string;
      triggeringEventId?: string;
    }
  | {
      type: "AgentSpawned";
      agentId: string;
      pid: number;
      worktreePath?: string | null;
      executionGeneration?: number;
      spawnIncarnationId?: string;
      turnEpoch?: number;
    }
  | {
      type: "AgentExited";
      agentId: string;
      exitCode: number | null;
      signal: string | null;
      exitReason: "clean" | "stopped" | "error";
    }
  | {
      type: "CommitDetected";
      agentId: string;
      branch: string;
      sha: string;
      message: string;
      changedFiles: [];
    }
  | {
      type: "WorktreeChanged";
      agentId: string;
      dirty: boolean;
      /**
       * A manifest, not patches. The real runtime stopped sending bodies on this
       * signal — the Changes list renders path/kind/binary and the review drawer
       * reads the diff live off the worktree — so `diff` is optional here and
       * omitting it is the faithful shape.
       */
      changedFiles: {
        path: string;
        kind: "added" | "modified" | "deleted" | "renamed" | "copied" | "type_changed";
        diff?: string;
        oldPath?: string;
        binary?: boolean;
        additions: number;
        deletions: number;
      }[];
      uncommittedOnly?: boolean;
      /**
       * Where the agent's assigned branch ref points, as the runtime saw it —
       * the only field on this signal that can contradict a submitted
       * repository Result. `dirty` cannot: uncommitted work does not move the
       * sha an attempt froze. `null` is a named ref that no longer resolves.
       */
      assignedBranch?: string;
      assignedBranchHead?: string | null;
    }
  | {
      type: "SubagentMessage";
      agentId: string;
      subagentId: string;
      agentType: string;
      description: string;
      prompt?: string;
      response?: string;
      tokenUsage?: {
        inputTokens: number;
        outputTokens: number;
        cacheReadInputTokens: number;
        cacheCreationInputTokens: number;
      };
    };

/** `WorktreeChanged` is ordered like the real runtime orders it: the branch
 *  fact a submitted Result froze is compared against this stream position, so
 *  an unordered copy is one no invalidation can ever admit. */
type OrderedFakeRuntimeSignal = Extract<
  FakeRuntimeSignal,
  {
    type:
      | "AgentStateChanged"
      | "AgentSpawned"
      | "AgentExited"
      | "WorktreeChanged"
      | "CommitDetected";
  }
>;

interface FakeRuntimeAgentIdentity {
  executionGeneration: number;
  spawnIncarnationId: string;
  turnEpoch: number;
}

type RuntimeCommandType = RuntimeCommandBody["type"];
type CommandOfType<T extends RuntimeCommandType> = Extract<RuntimeCommandBody, { type: T }>;

export interface FakeRuntime {
  runtimeId: string;
  uploadDiffSnapshot: (input: {
    agentId: string;
    generation: number;
    incarnation: string;
    seq: number;
    manifest: SnapshotManifest;
    members: Record<string, string | Uint8Array>;
  }) => Promise<void>;
  /** Throws when a command lacks a required result builder or returns an invalid result. */
  assertNoErrors: () => void;
  /** Immutable snapshot of commands captured before their acks. */
  commands: () => readonly ControlPlaneToRuntimeMessage[];
  /** Wait for the next (or already captured) command matching a predicate. */
  waitForCommand: <T extends RuntimeCommandBody>(
    predicate: (command: RuntimeCommandBody) => command is T,
    opts?: { after?: number; timeoutMs?: number },
  ) => Promise<T>;
  /**
   * Push a raw runtime signal over the live socket, exactly as a real runtime
   * would. Lets a spec drive control-plane transitions that are otherwise only
   * reachable from a real agent process — e.g. emitting `AgentStateChanged → idle`
   * to complete a memory-review dream the dormancy sweep just started.
   */
  sendSignal: (signal: FakeRuntimeSignal) => Promise<void>;
  /** Mirror an agent identity seeded directly through an E2E database fixture. */
  rememberAgentIdentity: (agentId: string, identity: FakeRuntimeAgentIdentity) => void;
  /** Emit the delivery receipt corresponding exactly to a captured SendInput. */
  emitInputSentFor: (
    command: CommandOfType<"SendInput">,
    opts?: { timestamp?: Date },
  ) => Promise<void>;
  /** Give a captured spawn its real runtime-side pid before lifecycle testing. */
  emitAgentSpawned: (
    command: Pick<
      CommandOfType<"SpawnAgent">,
      "type" | "agentId" | "executionGeneration" | "spawnIncarnationId"
    >,
    spawn: { pid: number; worktreePath?: string | null },
  ) => Promise<void>;
  /** Closes the socket; the control plane drops the runtime back to disconnected. */
  close: () => Promise<void>;
}

interface FakeRuntimeControlClient {
  account: { get: { query(): Promise<{ id: string }> } };
  runtime: {
    create: {
      mutate(input: { name: string; accountId: string }): Promise<{ id: string; apiKey: string }>;
    };
    list: {
      query(): Promise<{ id: string; socketConnected: boolean }[]>;
    };
    repositoryStatus: {
      query(input: { accountId: string }): Promise<{ connected: boolean }>;
    };
  };
}

/**
 * `availableAdapters` advertised by the fake. The FIRST handshake of an account
 * that has never had a runtime connect runs `reconcileRoleAdapters`, which
 * rewrites every role in that account's projects whose adapter+model is not
 * available. Advertising the configs the e2e specs actually seed — `claude` with
 * `claude` (spec-created roles), `opus` (the Manager role seeded by
 * `project.create`) and `sonnet` (fixture roles) — makes that reconciliation a
 * no-op instead of silently rewriting fixtures out from under the test.
 */
const E2E_ADAPTERS = [
  {
    id: "claude",
    name: "Claude",
    models: [
      { efforts: [], id: "claude" },
      { efforts: [], id: "opus" },
      { efforts: [], id: "sonnet" },
    ],
  },
] as const;

function signalEnvelope(signal: object, signalId: string = randomUUID()) {
  return { v: RUNTIME_PROTOCOL_VERSION, kind: "signal" as const, signalId, signal };
}

type ProviderCommandFor<T extends ProviderOperationType> = Omit<
  CommandOfType<"ProviderOp">,
  "op"
> & {
  op: Extract<ProviderOperation, { type: T }>;
};

/** Each forge operation has its own command and result type. */
export type FakeProviderOpResults = {
  [T in ProviderOperationType]?: (
    command: ProviderCommandFor<T>,
  ) => ProviderOpResult<T> | undefined | Promise<ProviderOpResult<T> | undefined>;
};

type FakeRuntimeResult<T extends RuntimeCommandType> = T extends "McpOAuthRefresh"
  ? McpOAuthRefreshResult
  : T extends "UpdateMcpServers"
    ? null
    : JsonValue;

/** ProviderOp and McpOAuthRefresh require an explicit, schema-checked result. */
export type FakeRuntimeResults = {
  [T in RuntimeCommandType]?: T extends "ProviderOp"
    ? FakeProviderOpResults
    : (command: CommandOfType<T>) => FakeRuntimeResult<T> | undefined;
};

type BuiltResult = JsonValue | ProviderOpResult | McpOAuthRefreshResult | undefined;

/** Run the operation-specific decoder before the fake sends an accepting ACK. */
export function buildFakeRuntimeResult(
  command: RuntimeCommandBody,
  results?: FakeRuntimeResults,
): BuiltResult | Promise<BuiltResult> {
  if (command.type === "ProviderOp") {
    const build = results?.ProviderOp?.[command.op.type] as
      | ((
          input: CommandOfType<"ProviderOp">,
        ) => ProviderOpResult | undefined | Promise<ProviderOpResult | undefined>)
      | undefined;
    const result = build?.(command);
    const parse = (value: ProviderOpResult | undefined) => {
      if (value === undefined)
        throw new Error(`Fake runtime requires a ProviderOp.${command.op.type} result builder`);
      return providerOpResultSchemas[command.op.type].parse(value);
    };
    return result instanceof Promise ? result.then(parse) : parse(result);
  }
  if (command.type === "McpOAuthRefresh") {
    const result = results?.McpOAuthRefresh?.(command);
    if (result === undefined)
      throw new Error("Fake runtime requires a McpOAuthRefresh result builder");
    return mcpOAuthRefreshResultSchema.parse(result);
  }
  const build = results?.[command.type] as ((input: RuntimeCommandBody) => BuiltResult) | undefined;
  return build?.(command);
}

/** An acking fake runtime has no worktrees: one empty, final page. */
const EMPTY_WORKTREE_PAGE = {
  entries: [],
  unparsed: [],
  nextCursor: null,
} satisfies ListWorktreesResult;

/** An acking fake runtime has no on-disk agent data. */
const EMPTY_AGENT_ID_PAGE = { ids: [], next: null };

/** An acking fake runtime has no bare clones: nothing to prune. */
const NOTHING_PRUNED = {
  deleted: 0,
  failed: 0,
  reposSkipped: 0,
} satisfies PruneBranchesResult;

const fakeKbsAuthSchema = z
  .object({ nonce: base64UrlSchema(32), "extra-params": z.literal("") })
  .strict();
const fakeKbsAdmissionSchema = z
  .object({
    token: z.string().min(1),
    accountId: z.string().min(1),
  })
  .strict();
const fakeKbsResourceSchema = z
  .object({
    accountId: z.string(),
    keys: z.array(
      z
        .object({
          kid: z.string(),
          status: z.enum(["active", "retiring"]),
          publicKey: publicKeySchema,
          enc: base64UrlSchema(32),
          ct: base64UrlSchema(48),
        })
        .strict(),
    ),
  })
  .strict();

async function fetchFakeKbs(url: string, init: RequestInit): Promise<Response> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    if ((response.status === 429 || response.status === 503) && Date.now() < deadline) {
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, 200));
      continue;
    }
    if (!response.ok)
      throw new Error("Fake runtime KBS request failed: " + String(response.status));
    return response;
  }
}

export async function connectFakeRuntime(
  client: FakeRuntimeControlClient,
  origin: string,
  opts?: {
    name?: string;
    accountId?: string;
    created?: { id: string; apiKey: string };
    activeAgents?: Extract<RuntimeSignal, { type: "ActiveAgents" }>["agents"];
    ackCommands?: boolean;
    capabilities?: string[];
    availableAdapters?: readonly RuntimeHandshakeAdapter[];
    results?: FakeRuntimeResults;
    /** Host capacity sent in the handshake. Without it the runtime runs one agent at a time. */
    capacity?: { cpuCores: number; totalRamBytes: number };
  },
): Promise<FakeRuntime> {
  const created =
    opts?.created ??
    (await client.runtime.create.mutate({
      name: opts?.name ?? `e2e-fake-runtime-${crypto.randomUUID().slice(0, 8)}`,
      accountId: opts?.accountId ?? (await client.account.get.query()).id,
    }));

  const url = new URL(origin);
  const wsUrl = `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}/ws/runtime`;
  // Prepare HPKE material before the unauthenticated socket deadline starts.
  const ephemeral = await generateAccountKeyPair();
  let admission: z.infer<typeof fakeKbsAdmissionSchema>;
  const releasedKeys: z.infer<typeof fakeKbsResourceSchema>["keys"] = [];
  try {
    const base = url.origin + "/api/kbs/v0";
    const authResponse = await fetchFakeKbs(base + "/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        version: "0.1.0",
        tee: "unc-software",
        "extra-params": { runtimeId: created.id },
      }),
    });
    const auth = fakeKbsAuthSchema.parse(await authResponse.json());
    const cookie = authResponse.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("Fake runtime KBS session missing");
    const attestResponse = await fetchFakeKbs(base + "/attest", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        "tee-pubkey": { kty: "OKP", crv: "X25519", x: ephemeral.publicKey },
        "tee-evidence": { runtimeId: created.id, apiKey: created.apiKey, nonce: auth.nonce },
      }),
    });
    admission = fakeKbsAdmissionSchema.parse(await attestResponse.json());
    {
      const { accountId } = admission;
      const response = await fetchFakeKbs(
        base + "/resource/" + encodeURIComponent(accountId) + "/account-key/current",
        {
          headers: { Authorization: "Bearer " + admission.token },
        },
      );
      const resource = fakeKbsResourceSchema.parse(await response.json());
      if (resource.accountId !== accountId) throw new Error("Fake runtime KBS account mismatch");
      releasedKeys.push(...resource.keys);
    }
  } catch (error) {
    ephemeral.privateKey.fill(0);
    throw error;
  }
  const ws = new WebSocket(wsUrl);
  const commands: ControlPlaneToRuntimeMessage[] = [];
  let commandError: Error | undefined;
  const assertNoErrors = () => {
    if (commandError) throw commandError;
  };
  const commandWaiters = new Set<() => void>();
  const signalAckWaiters = new Map<
    string,
    { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const connectionId = randomUUID();
  const instanceId = randomUUID();
  const streamEpoch = randomUUID();
  let stateSequence = 0;
  const agentIdentity = new Map<string, FakeRuntimeAgentIdentity>();
  const nextOrderedSignal = <T extends OrderedFakeRuntimeSignal>(signal: T) => ({
    ...signal,
    streamEpoch,
    stateSequence: ++stateSequence,
  });

  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        resolve();
      });
      ws.once("error", reject);
    });
  } catch (error) {
    ephemeral.privateKey.fill(0);
    throw error;
  }

  let awaitingAck = true;
  let resolveAdmission!: () => void;
  let rejectAdmission!: (error: Error) => void;
  const admitted = new Promise<void>((resolve, reject) => {
    resolveAdmission = resolve;
    rejectAdmission = reject;
  });
  const admissionTimer = setTimeout(() => {
    rejectAdmission(new Error("fake runtime admission timed out"));
    ws.close();
  }, 30_000);
  const finishAdmission = async (input: JsonValue): Promise<void> => {
    const ack = handshakeAckSchema.parse(input);
    if (ack.connectionId !== connectionId)
      throw new Error("fake runtime admission connection mismatch");
    const suite = createHpkeSuite();
    const recipientKey = await suite.kem.deserializePrivateKey(ephemeral.privateKey);
    const open = async (payload: { enc: string; ct: string }, info: string, aad: string) => {
      const recipient = await suite.createRecipientContext({
        recipientKey,
        enc: decodeBase64Url(payload.enc),
        info: utf8.encode(info),
      });
      return new Uint8Array(await recipient.open(decodeBase64Url(payload.ct), utf8.encode(aad)));
    };
    for (const key of releasedKeys) {
      const privateKey = await open(key, ACCOUNT_KEY_RELEASE_INFO, key.kid);
      try {
        if (privateKey.length !== 32) throw new Error("Invalid released account key");
        const nodeKey = createPrivateKey({
          key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), privateKey]),
          format: "der",
          type: "pkcs8",
        });
        const publicKey = createPublicKey(nodeKey)
          .export({ format: "der", type: "spki" })
          .subarray(-32);
        if (encodeBase64Url(publicKey) !== key.publicKey)
          throw new Error("Released account key mismatch");
      } finally {
        privateKey.fill(0);
      }
    }
    if (!ack.popChallenge) throw new Error("Expected local admission challenge");
    const pop = await open(ack.popChallenge, ADMISSION_POP_INFO, connectionId);
    try {
      ws.send(
        JSON.stringify(
          admissionProofSchema.parse({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "admissionProof",
            connectionId,
            admissionToken: admission.token,
            pop: encodeBase64Url(pop),
          }),
        ),
      );
    } finally {
      pop.fill(0);
    }
  };
  ws.once("close", () => {
    if (awaitingAck) rejectAdmission(new Error("fake runtime closed before admission"));
  });
  ws.once("error", rejectAdmission);

  ws.on("message", (raw) => {
    void (async () => {
      const text =
        typeof raw === "string"
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Buffer.from(raw as ArrayBuffer).toString("utf8");
      let json: JsonValue;
      try {
        json = JSON.parse(text) as JsonValue;
      } catch {
        if (awaitingAck) {
          rejectAdmission(new Error("Invalid fake runtime admission response"));
          ws.close();
        }
        return;
      }
      if (awaitingAck) {
        void finishAdmission(json).then(
          () => {
            awaitingAck = false;
            resolveAdmission();
          },
          (error: Error) => {
            rejectAdmission(
              error instanceof Error ? error : new Error("fake runtime admission failed"),
            );
            ws.close();
          },
        );
        return;
      }
      if (/"type"\s*:\s*"(?:ReadDiff|ReadBlob)"/.test(text)) {
        commandError ??= new Error("Retired diff command received: snapshot reads must use HTTP");
        return;
      }
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(json);
      if (!parsed.success) {
        const ack = signalAckSchema.safeParse(json);
        if (!ack.success) return;
        const waiter = signalAckWaiters.get(ack.data.signalId);
        if (!waiter) return;
        clearTimeout(waiter.timer);
        signalAckWaiters.delete(ack.data.signalId);
        waiter.resolve();
        return;
      }

      // Capture and wake observers BEFORE acking. Tests can therefore assert the
      // exact typed command which unblocked their control-plane request instead
      // of merely observing that some ack happened.
      commands.push(parsed.data);
      for (const notify of commandWaiters) notify();

      const command = parsed.data.command;
      let built: BuiltResult;
      try {
        built = await buildFakeRuntimeResult(command, opts?.results);
      } catch (error) {
        commandError ??= error instanceof Error ? error : new Error(String(error));
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: parsed.data.commandId,
            accepted: false,
            error: commandError.message,
          }),
        );
        return;
      }
      if (built === undefined && !opts?.ackCommands) return;
      const result =
        built !== undefined
          ? built
          : command.type === "ListWorktrees"
            ? EMPTY_WORKTREE_PAGE
            : command.type === "ListAgentIds"
              ? EMPTY_AGENT_ID_PAGE
              : command.type === "PruneBranches"
                ? NOTHING_PRUNED
                : undefined;
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: parsed.data.commandId,
          accepted: true,
          ...(result !== undefined ? { result } : {}),
        }),
      );
    })();
  });
  // Runtime pings refresh the durable connection lease every 30 seconds.
  const keepalive = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, 30_000);
  keepalive.unref();
  ws.on("close", () => {
    clearInterval(keepalive);
    for (const [signalId, waiter] of signalAckWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`fake runtime closed before signal ${signalId} was acknowledged`));
    }
    signalAckWaiters.clear();
  });

  ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        connectionId,
        instanceId,
        runtimeId: created.id,
        admission: {
          kind: "local",
          admissionToken: admission.token,
          runtimePublicKey: ephemeral.publicKey,
        },

        version: "e2e-fake",
        availableAdapters: opts?.availableAdapters ?? E2E_ADAPTERS,
        capabilities: [...(opts?.capabilities ?? [])],
        ...(opts?.capacity ? { capacity: opts.capacity } : {}),
      }),
    ),
  );
  try {
    await admitted;
  } finally {
    clearTimeout(admissionTimer);
    ephemeral.privateKey.fill(0);
  }
  const activeAgents: ActiveAgentSnapshotDigestInput[] = opts?.activeAgents ?? [];
  const snapshotOrder = { streamEpoch, stateSequenceHighWater: stateSequence };
  ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "ActiveAgents",
        connectionId,
        ...snapshotOrder,
        snapshotDigest: activeAgentsSnapshotDigest(activeAgents, snapshotOrder),
        agents: activeAgents,
      }),
    ),
  );

  const sendDurableSignal = (signal: object): Promise<void> => {
    const signalId = randomUUID();
    const envelope = signalEnvelopeSchema.parse(signalEnvelope(signal, signalId));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signalAckWaiters.delete(signalId);
        reject(new Error(`fake runtime signal ${signalId} was not acknowledged`));
      }, 10_000);
      signalAckWaiters.set(signalId, { resolve, reject, timer });
      ws.send(JSON.stringify(envelope), (error) => {
        if (!error) return;
        clearTimeout(timer);
        signalAckWaiters.delete(signalId);
        reject(error);
      });
    });
  };

  // The handshake is processed asynchronously after the frame lands, so wait
  // until the control plane actually reports the socket — otherwise a spec can
  // drive the UI while it still renders the no-runtime disabled state.
  const deadline = Date.now() + 10_000;
  for (;;) {
    const rows = await client.runtime.list.query();
    if (rows.some((r) => r.id === created.id && r.socketConnected)) break;
    if (Date.now() > deadline) {
      throw new Error(`fake runtime ${created.id} never reported socketConnected`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  // A connected row is not yet a routable one: provider operations (and the
  // repository forms' `runtime.repositoryStatus`) also need the ready session
  // published once the ActiveAgents snapshot reconciles.
  {
    const { accountId } = admission;
    while (!(await client.runtime.repositoryStatus.query({ accountId })).connected) {
      if (Date.now() > deadline) {
        throw new Error(`fake runtime ${created.id} never became ready for ${accountId}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  return {
    runtimeId: created.id,
    uploadDiffSnapshot: async ({ agentId, generation, incarnation, seq, manifest, members }) => {
      const zip = new JSZip();
      zip.file("manifest.json", JSON.stringify(manifest));
      for (const [name, bytes] of Object.entries(members))
        zip.file(name, bytes, { createFolders: false });
      const archive = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
      const response = await fetch(new URL("/api/runtime/diff-snapshots", origin), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${created.apiKey}`,
          "X-Unc-Runtime-Id": created.id,
          "X-Unc-Agent-Id": agentId,
          "X-Unc-Execution-Generation": String(generation),
          "X-Unc-Spawn-Incarnation-Id": incarnation,
          "X-Unc-Snapshot-Seq": String(seq),
          "Content-Type": "application/zip",
          "Content-Length": String(archive.length),
        },
        body: new Uint8Array(archive),
      });
      if (response.status !== 201 && response.status !== 200)
        throw new Error(`Snapshot upload failed: ${response.status} ${await response.text()}`);
    },
    assertNoErrors,
    commands: () => {
      assertNoErrors();
      return commands.map((message) => ({
        ...message,
        command: { ...message.command },
      }));
    },
    waitForCommand: async <T extends RuntimeCommandBody>(
      predicate: (command: RuntimeCommandBody) => command is T,
      waitOpts?: { after?: number; timeoutMs?: number },
    ): Promise<T> => {
      const after = waitOpts?.after ?? 0;
      const deadline = Date.now() + (waitOpts?.timeoutMs ?? 10_000);
      for (;;) {
        assertNoErrors();
        const found = commands
          .slice(after)
          .map((message) => message.command)
          .find(predicate);
        if (found) return found;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("fake runtime did not receive matching command");
        await new Promise<void>((resolve) => {
          const notify = () => {
            clearTimeout(timer);
            commandWaiters.delete(notify);
            resolve();
          };
          const timer = setTimeout(notify, remaining);
          commandWaiters.add(notify);
        });
      }
    },
    sendSignal: (signal) => {
      // AgentSpawned establishes the incarnation. Every later per-process or
      // per-turn signal must use that exact identity; letting callers provide a
      // second copy would make stale-identity fixtures far too easy to write.
      const identity = "agentId" in signal ? agentIdentity.get(signal.agentId) : undefined;
      const identified =
        signal.type === "AgentSpawned"
          ? {
              ...signal,
              executionGeneration: signal.executionGeneration ?? 0,
              spawnIncarnationId: signal.spawnIncarnationId ?? randomUUID(),
              turnEpoch: signal.turnEpoch ?? 0,
            }
          : signal.type === "AgentExited" ||
              signal.type === "SessionStarted" ||
              signal.type === "AgentInactivityObserved"
            ? {
                ...signal,
                executionGeneration: identity?.executionGeneration,
                spawnIncarnationId: identity?.spawnIncarnationId,
              }
            : signal.type === "WorktreeChanged" ||
                signal.type === "CommitDetected" ||
                signal.type === "BranchStatus" ||
                signal.type === "RepoFetchDue"
              ? {
                  ...signal,
                  executionGeneration: identity?.executionGeneration,
                  spawnIncarnationId: identity?.spawnIncarnationId,
                }
              : { ...signal, ...identity };
      if (identified.type === "AgentSpawned") {
        agentIdentity.set(identified.agentId, {
          executionGeneration: identified.executionGeneration,
          spawnIncarnationId: identified.spawnIncarnationId,
          turnEpoch: identified.turnEpoch,
        });
      }
      const ordered =
        identified.type === "AgentStateChanged" ||
        identified.type === "AgentSpawned" ||
        identified.type === "AgentExited" ||
        identified.type === "WorktreeChanged" ||
        identified.type === "CommitDetected"
          ? nextOrderedSignal(identified)
          : identified;
      const parsed = runtimeSignalSchema.parse(ordered);
      if (isEphemeralRuntimeTelemetrySignal(parsed)) {
        return new Promise<void>((resolve, reject) => {
          ws.send(JSON.stringify(signalEnvelope(parsed)), (error) => {
            if (error) reject(error);
            else resolve();
          });
        });
      }
      return sendDurableSignal(ordered);
    },
    rememberAgentIdentity: (agentId, identity) => {
      agentIdentity.set(agentId, identity);
    },
    emitInputSentFor: (command, emitOpts) => {
      const signal = runtimeSignalSchema.parse({
        type: "InputSent",
        ...agentIdentity.get(command.agentId),
        agentId: command.agentId,
        text: command.text,
        timestamp: (emitOpts?.timestamp ?? new Date()).toISOString(),
        ...(command.triggeringEventId !== undefined
          ? { triggeringEventId: command.triggeringEventId }
          : {}),
      });
      return sendDurableSignal(signal);
    },
    emitAgentSpawned: (command, spawn) => {
      const signal = runtimeSignalSchema.parse(
        nextOrderedSignal({
          type: "AgentSpawned",
          agentId: command.agentId,
          executionGeneration: command.executionGeneration,
          spawnIncarnationId: command.spawnIncarnationId,
          pid: spawn.pid,
          ...(spawn.worktreePath !== undefined ? { worktreePath: spawn.worktreePath } : {}),
        }),
      );
      agentIdentity.set(command.agentId, {
        executionGeneration: command.executionGeneration,
        spawnIncarnationId: command.spawnIncarnationId,
        turnEpoch: 0,
      });
      return sendDurableSignal(signal);
    },
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(keepalive);
        if (ws.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        ws.once("close", () => {
          resolve();
        });
        ws.close();
      }).then(assertNoErrors),
  };
}

/** Build explicit snapshot members separately from the transcript manifest. */
export function diffSnapshotFixture(
  scope: SnapshotManifest["scope"],
  files: {
    path: string;
    kind: SnapshotManifest["files"][number]["kind"];
    additions?: number;
    deletions?: number;
    diff?: string;
    old?: string | Uint8Array;
    new?: string | Uint8Array;
    binary?: boolean;
    mimeType?: string;
    omitted?: SnapshotManifest["files"][number]["omitted"];
  }[],
  commitSha: string | null = null,
) {
  const members: Record<string, string | Uint8Array> = {};
  const manifest: SnapshotManifest = {
    version: 1,
    scope,
    commitSha,
    base: "a".repeat(40),
    head: commitSha ?? "b".repeat(40),
    baseRef: "master",
    uncommittedIncluded: scope !== "commit",
    capturedAt: new Date().toISOString(),
    contentHash: "c".repeat(64),
    filesOmitted: 0,
    files: files.map((file, index) => {
      const member = (side: "diff" | "old" | "new") => {
        const bytes = file[side];
        if (bytes === undefined) return null;
        const name = `f/${index}.${side}`;
        members[name] = bytes;
        return name;
      };
      return {
        path: file.path,
        oldPath: null,
        kind: file.kind,
        binary: file.binary ?? false,
        additions: file.additions ?? null,
        deletions: file.deletions ?? null,
        size: null,
        mimeType: file.mimeType ?? null,
        diff: member("diff"),
        old: member("old"),
        new: member("new"),
        omitted: file.omitted ?? [],
      };
    }),
  };
  manifest.contentHash = createHash("sha256")
    .update(JSON.stringify({ scope, commitSha, files }))
    .digest("hex");
  return { manifest, members };
}
