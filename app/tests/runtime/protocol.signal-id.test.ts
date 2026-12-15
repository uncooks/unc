import type { RawData as WsRawData } from "ws";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { trace } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import WebSocket from "../helpers/runtime-test-websocket";
import { and, eq } from "drizzle-orm";
import { agents, runtimeSignalReceipts } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import {
  resetRuntimeConnectionsForTests,
  type RuntimeSignalContext,
} from "@/server/runtime/connection";
import {
  RUNTIME_PROTOCOL_VERSION,
  runtimeSignalSchema,
  serializeSignalReject,
  SIGNAL_REJECT_MAX_REASON_CHARS,
  signalAckSchema,
  signalEnvelopeSchema,
  signalRejectSchema,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type LoggedQuery,
} from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import { activeAgentsSnapshotDigest } from "@/server/runtime/snapshot-digest";
import { runtimeSignalReceiptIdentity } from "@/server/runtime/signal-receipt-identity";
import {
  signalEnvelope,
  activeAgentsSignal,
  TEST_CONNECTION_ID,
  TEST_EXECUTION_IDENTITY,
  TEST_SIGNAL_ID,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { socketCheckpoint, startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { waitFor } from "../helpers/assert";

const spanExporter = new InMemorySpanExporter();
beforeAll(() => {
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] }),
  );
});

beforeEach(() => {
  spanExporter.reset();
  resetRuntimeConnectionsForTests();
});

function rawDataToString(raw: WsRawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

const SECOND_SIGNAL_ID = "00000000-0000-4000-8000-0000000000aa";

function samplePtyOutput(agentId: string) {
  return { type: "PtyOutput", agentId, data: "hello" } as const;
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type JsonObject = Record<string, Json>;

function omitKey(obj: JsonObject, key: string): JsonObject {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));
}

function sampleHandshake(overrides: JsonObject = {}): JsonObject {
  return {
    type: "Handshake",
    store: { encrypted: false, tokenKid: null },
    admission: {
      kind: "local",
      admissionToken: "test-token",
      runtimePublicKey: Buffer.alloc(32, 1).toString("base64url"),
    },
    connectionId: TEST_CONNECTION_ID,
    runtimeId: "01J0000000000000000000000A",

    version: "test",
    availableAdapters: [],
    ...overrides,
  };
}

function sampleActiveAgents(overrides: JsonObject = {}): JsonObject {
  return {
    type: "ActiveAgents",
    connectionId: TEST_CONNECTION_ID,
    streamEpoch: TEST_STREAM_EPOCH,
    stateSequenceHighWater: 0,
    // Honest digest over the empty `agents` array below — the same value
    // `activeAgentsSignal` would compute. The digest-rejection cases override
    // it with deliberately malformed values.
    snapshotDigest: activeAgentsSnapshotDigest([], {
      streamEpoch: TEST_STREAM_EPOCH,
      stateSequenceHighWater: 0,
    }),
    agents: [],
    ...overrides,
  };
}

describe("signalEnvelopeSchema — receipt identity", () => {
  const signal = samplePtyOutput("1");

  it("accepts a well-formed protocol envelope and surfaces signalId", () => {
    const parsed = signalEnvelopeSchema.safeParse({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "signal",
      signalId: TEST_SIGNAL_ID,
      signal,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.signalId).toBe(TEST_SIGNAL_ID);
  });

  it("accepts a legacy generation-0 process signal without ordered identity", () => {
    expect(
      signalEnvelopeSchema.safeParse({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "signal",
        signalId: TEST_SIGNAL_ID,
        signal: {
          type: "AgentStateChanged",
          agentId: "1",
          state: { newState: "idle" },
        },
      }).success,
    ).toBe(true);
  });

  it("rejects a positive generation process signal without an incarnation", () => {
    expect(
      signalEnvelopeSchema.safeParse({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "signal",
        signalId: TEST_SIGNAL_ID,
        signal: {
          type: "AgentStateChanged",
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 1,
          agentId: "1",
          executionGeneration: 1,
          turnEpoch: 1,
          state: { newState: "idle" },
        },
      }).success,
    ).toBe(false);
  });

  it("accepts both repository signal generations without silently accepting a malformed owner", () => {
    const repositorySignal: JsonObject = {
      type: "CommitDetected",
      agentId: "1",
      sha: "a".repeat(40),
      branch: "main",
      message: "commit",
      changedFiles: [],
    };
    const envelope = (signal: JsonObject) => ({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "signal",
      signalId: TEST_SIGNAL_ID,
      signal,
    });
    expect(signalEnvelopeSchema.safeParse(envelope(repositorySignal)).success).toBe(true);
    expect(
      signalEnvelopeSchema.safeParse(
        envelope({
          ...repositorySignal,
          executionGeneration: 1,
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 1,
          observedAt: "2026-09-04T00:00:00.000Z",
        }),
      ).success,
    ).toBe(false);
    expect(
      signalEnvelopeSchema.safeParse(
        envelope({
          ...repositorySignal,
          executionGeneration: 1,
          spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          streamEpoch: TEST_STREAM_EPOCH,
          stateSequence: 1,
          observedAt: "2026-09-04T00:00:00.000Z",
        }),
      ).success,
    ).toBe(true);
  });

  it("pins the protocol version constant at 36", () => {
    expect(RUNTIME_PROTOCOL_VERSION).toBe(36);
  });

  it("validates scoped operation failures and UTF-8 byte limits", () => {
    const failed = {
      type: "RuntimeOperationFailed",
      operation: "clean_worktree",
      failureId: "00000000-0000-4000-8000-000000000025",
      scope: { kind: "cleanup", agentId: "42", commandId: "cleanup", executionGeneration: 7 },
      cause: "git_command_failed",
      error: "log diagnostic",
    } as const;
    const accepts = (value: object) => runtimeSignalSchema.safeParse(value).success;
    expect(accepts(failed)).toBe(true);
    expect(accepts({ ...failed, error: "é".repeat(1024) })).toBe(true);
    expect(accepts({ ...failed, error: "é".repeat(1025) })).toBe(false);
    expect(accepts({ ...failed, scope: { ...failed.scope, commandId: "é".repeat(129) } })).toBe(
      false,
    );
    expect(accepts({ ...failed, scope: { ...failed.scope, extra: 0 } })).toBe(false);
    expect(accepts({ ...failed, scope: { kind: "command", commandId: "cleanup" } })).toBe(false);
    const snapshot = {
      ...failed,
      failureId: `snapshot:${failed.failureId}:capture`,
      operation: "snapshot_capture",
      scope: { kind: "runtime" },
    };
    expect(accepts(snapshot)).toBe(true);
    expect(
      accepts({
        ...snapshot,
        failureId: `snapshot:${failed.failureId}:upload`,
        operation: "snapshot_upload",
        cause: "runtime_auth_rejected",
      }),
    ).toBe(true);
    expect(accepts({ ...failed, failureId: snapshot.failureId })).toBe(false);
    expect(accepts({ ...snapshot, failureId: `${snapshot.failureId}:extra` })).toBe(false);
  });

  it("accepts terminal git probe failures only with WorktreeStatus execution scope", () => {
    const failed = {
      type: "RuntimeOperationFailed",
      operation: "worktree_status",
      failureId: "00000000-0000-4000-8000-000000000025",
      scope: {
        kind: "execution",
        agentId: "42",
        executionGeneration: 7,
        spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      },
      cause: "timeout",
      error: "git status probe timed out",
    };
    expect(runtimeSignalSchema.parse(failed)).toEqual(failed);
    expect(runtimeSignalSchema.safeParse({ ...failed, cause: "git_command_failed" }).success).toBe(
      true,
    );
    expect(
      runtimeSignalSchema.safeParse({ ...failed, cause: "provider_unavailable" }).success,
    ).toBe(false);
    expect(
      runtimeSignalSchema.safeParse({
        ...failed,
        scope: { kind: "cleanup", agentId: "42", executionGeneration: 7, commandId: "probe" },
      }).success,
    ).toBe(false);
  });

  it("accepts optional v22 metadata without changing the signal payload", () => {
    const envelope = signalEnvelope(signal);
    const parsed = signalEnvelopeSchema.parse({ ...envelope, emittedAt: 1234, ordinal: 0 });
    expect(parsed.signal).toEqual(envelope.signal);
    expect(parsed).toMatchObject({ emittedAt: 1234, ordinal: 0 });
    for (const metadata of [
      { emittedAt: -1 },
      { emittedAt: 1.5 },
      { emittedAt: "1234" },
      { ordinal: -1 },
      { ordinal: 1.5 },
      { ordinal: "1" },
    ]) {
      expect(signalEnvelopeSchema.safeParse({ ...envelope, ...metadata }).success).toBe(false);
    }
  });

  it("rejects an envelope with no signalId", () => {
    expect(
      signalEnvelopeSchema.safeParse({ v: RUNTIME_PROTOCOL_VERSION, kind: "signal", signal })
        .success,
    ).toBe(false);
  });

  it("rejects an empty-string signalId", () => {
    expect(
      signalEnvelopeSchema.safeParse({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "signal",
        signalId: "",
        signal,
      }).success,
    ).toBe(false);
  });

  it.each([
    ["not-a-uuid", "not-a-uuid"],
    ["missing a group", "00000000-0000-4000-8000-00000000000"],
    ["non-hex character", "0000000g-0000-4000-8000-000000000001"],
    ["braced uuid", "{00000000-0000-4000-8000-000000000001}"],
    ["uuid with trailing whitespace", "00000000-0000-4000-8000-000000000001 "],
  ])("rejects a non-UUID signalId (%s)", (_label, signalId) => {
    expect(
      signalEnvelopeSchema.safeParse({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "signal",
        signalId,
        signal,
      }).success,
    ).toBe(false);
  });

  it("rejects a non-string signalId", () => {
    expect(
      signalEnvelopeSchema.safeParse({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "signal",
        signalId: 1,
        signal,
      }).success,
    ).toBe(false);
  });

  it("rejects the previous protocol version (v: 12) even when otherwise well formed", () => {
    expect(
      signalEnvelopeSchema.safeParse({ v: 12, kind: "signal", signalId: TEST_SIGNAL_ID, signal })
        .success,
    ).toBe(false);
  });

  it("rejects unknown envelope keys (strict)", () => {
    expect(
      signalEnvelopeSchema.safeParse({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "signal",
        signalId: TEST_SIGNAL_ID,
        receiptId: TEST_SIGNAL_ID,
        signal,
      }).success,
    ).toBe(false);
  });

  it("the shared fixture helper produces an envelope the schema accepts", () => {
    expect(signalEnvelopeSchema.safeParse(signalEnvelope(signal)).success).toBe(true);
    expect(signalEnvelopeSchema.safeParse(signalEnvelope(signal, TEST_SIGNAL_ID)).success).toBe(
      true,
    );
  });
});

describe("signalAckSchema", () => {
  it("accepts only a strict signal receipt acknowledgement", () => {
    expect(
      signalAckSchema.parse({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "signalAck",
        signalId: TEST_SIGNAL_ID,
      }),
    ).toEqual({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "signalAck",
      signalId: TEST_SIGNAL_ID,
    });
    expect(
      signalAckSchema.safeParse({ v: 12, kind: "signalAck", signalId: TEST_SIGNAL_ID }).success,
    ).toBe(false);
  });
});

describe("signalRejectSchema", () => {
  const reject = {
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "signalReject" as const,
    signalId: TEST_SIGNAL_ID,
    code: "receipt_identity_conflict" as const,
    reason: "r".repeat(SIGNAL_REJECT_MAX_REASON_CHARS),
  };

  it("accepts a bounded, known terminal refusal and serializes it unchanged", () => {
    expect(JSON.parse(serializeSignalReject(reject))).toEqual(reject);
    expect(signalRejectSchema.parse({ ...reject, code: "lifecycle_duplicate" }).code).toBe(
      "lifecycle_duplicate",
    );
  });

  it("serializes a task-local processing rejection", () => {
    const local = { ...reject, code: "task_local_processing_failed" as const };
    expect(JSON.parse(serializeSignalReject(local))).toEqual(local);
    expect(
      signalRejectSchema.safeParse({ ...reject, code: "snapshot_task_group_skipped" }).success,
    ).toBe(false);
  });

  it.each([
    ["an unknown code", { code: "transient" }],
    ["an oversized reason", { reason: "r".repeat(SIGNAL_REJECT_MAX_REASON_CHARS + 1) }],
    ["a wrong protocol version", { v: RUNTIME_PROTOCOL_VERSION - 1 }],
    ["an unknown field", { ordinal: 1 }],
    ["a non-UUID signalId", { signalId: "not-a-uuid" }],
  ])("refuses %s", (_case, override) => {
    expect(signalRejectSchema.safeParse({ ...reject, ...override }).success).toBe(false);
  });
});

describe("runtimeSignalSchema — Handshake connectionId", () => {
  it("accepts a Handshake carrying a UUID connectionId", () => {
    expect(runtimeSignalSchema.safeParse(sampleHandshake()).success).toBe(true);
  });

  it("requires an ephemeral X25519 public key", () => {
    expect(
      runtimeSignalSchema.safeParse(
        sampleHandshake({ admission: { kind: "local", admissionToken: "test-token" } }),
      ).success,
    ).toBe(false);
    for (const runtimePublicKey of [
      "",
      Buffer.alloc(31).toString("base64url"),
      Buffer.alloc(33).toString("base64url"),
      `${Buffer.alloc(32).toString("base64url")}=`,
    ]) {
      expect(
        runtimeSignalSchema.safeParse(
          sampleHandshake({
            admission: { kind: "local", admissionToken: "test-token", runtimePublicKey },
          }),
        ).success,
      ).toBe(false);
    }
  });

  it("rejects a Handshake without connectionId", () => {
    expect(runtimeSignalSchema.safeParse(omitKey(sampleHandshake(), "connectionId")).success).toBe(
      false,
    );
  });

  it.each([
    ["empty string", ""],
    ["opaque token", "conn-1"],
    ["truncated uuid", "00000000-0000-4000-8000-00000000000"],
  ])("rejects a non-UUID Handshake connectionId (%s)", (_label, connectionId) => {
    expect(runtimeSignalSchema.safeParse(sampleHandshake({ connectionId })).success).toBe(false);
  });
});

describe("runtimeSignalSchema — ActiveAgents connectionId + snapshotDigest", () => {
  it("accepts a well-formed ActiveAgents", () => {
    expect(runtimeSignalSchema.safeParse(sampleActiveAgents()).success).toBe(true);
  });

  it("accepts a legacy generation-0 entry and rejects positive generation without incarnation", () => {
    const legacy = sampleActiveAgents({
      agents: [{ agentId: "1", state: "idle" }],
    });
    const malformed = sampleActiveAgents({
      agents: [{ agentId: "1", executionGeneration: 1, state: "idle" }],
    });
    const envelope = (signal: JsonObject) => ({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "signal",
      signalId: TEST_SIGNAL_ID,
      signal,
    });
    expect(signalEnvelopeSchema.safeParse(envelope(legacy)).success).toBe(true);
    expect(signalEnvelopeSchema.safeParse(envelope(malformed)).success).toBe(false);
  });

  it("rejects an ActiveAgents without connectionId", () => {
    expect(
      runtimeSignalSchema.safeParse(omitKey(sampleActiveAgents(), "connectionId")).success,
    ).toBe(false);
  });

  it("rejects a non-UUID ActiveAgents connectionId", () => {
    expect(
      runtimeSignalSchema.safeParse(sampleActiveAgents({ connectionId: "conn-1" })).success,
    ).toBe(false);
  });

  it("rejects an ActiveAgents without snapshotDigest", () => {
    expect(
      runtimeSignalSchema.safeParse(omitKey(sampleActiveAgents(), "snapshotDigest")).success,
    ).toBe(false);
  });

  it.each([
    ["uppercase hex", "A".repeat(64)],
    ["mixed-case hex", `${"a".repeat(63)}F`],
    ["63 chars (too short)", "a".repeat(63)],
    ["65 chars (too long)", "a".repeat(65)],
    ["empty string", ""],
    ["non-hex characters", "z".repeat(64)],
    ["64 chars with a leading space", ` ${"a".repeat(63)}`],
  ])("rejects a snapshotDigest that is %s", (_label, snapshotDigest) => {
    expect(runtimeSignalSchema.safeParse(sampleActiveAgents({ snapshotDigest })).success).toBe(
      false,
    );
  });

  it("accepts the full lowercase hex alphabet at exactly 64 chars", () => {
    const digest = "0123456789abcdef".repeat(4);
    expect(digest).toHaveLength(64);
    expect(
      runtimeSignalSchema.safeParse(sampleActiveAgents({ snapshotDigest: digest })).success,
    ).toBe(true);
  });
});

/**
 * The envelope's `signalId` must be threaded verbatim onto the per-signal
 * context — not regenerated per delivery, and not shared between signals that
 * happen to carry an identical payload.
 */
describe("signalId threading onto RuntimeSignalContext", () => {
  interface Seen {
    signal: RuntimeSignal;
    signalId: string;
  }

  async function withConnectedRuntime(
    run: (args: {
      ws: WebSocket;
      workerAgentId: number;
      seen: Seen[];
      db: AppDb;
      runtimeId: string;
      queries: LoggedQuery[];
    }) => Promise<void>,
    beforeDelegate?: (signal: RuntimeSignal, ctx: RuntimeSignalContext) => void | Promise<void>,
    releaseHeldWork?: () => void,
  ): Promise<void> {
    const { pglite } = await createTestDatabase();
    const { db, queries } = observeTestDatabase(pglite);
    const seen: Seen[] = [];
    const { port, close } = await startRuntimeWsTestServer({
      observeSignal: async (signal: RuntimeSignal, ctx: RuntimeSignalContext) => {
        seen.push({ signal, signalId: ctx.signalId });
        await beforeDelegate?.(signal, ctx);
      },
    });
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
      const socket = ws;
      await new Promise<void>((resolve, reject) => {
        socket.once("open", () => {
          resolve();
        });
        socket.once("error", reject);
      });
      socket.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            connectionId: TEST_CONNECTION_ID,
            runtimeId,
            apiKey,
            version: "test",
            availableAdapters: [{ id: "claude", name: "Claude", models: [] }],
          }),
        ),
      );
      await waitFor(() => seen.length >= 1, { message: "handshake never reached handler" });
      seen.length = 0;

      await run({ ws: socket, workerAgentId, seen, db, runtimeId, queries });
    } finally {
      releaseHeldWork?.();
      ws?.terminate();
      await close();
      await destroyTestDatabase(pglite);
    }
  }

  it("keeps each envelope's own signalId when two envelopes carry an identical payload", async () => {
    await withConnectedRuntime(async ({ ws, workerAgentId, seen }) => {
      const payload = samplePtyOutput(String(workerAgentId));
      ws.send(JSON.stringify(signalEnvelope(payload, TEST_SIGNAL_ID)));
      ws.send(JSON.stringify(signalEnvelope(payload, SECOND_SIGNAL_ID)));

      await waitFor(() => seen.length >= 2, { message: "both signals should reach the handler" });
      expect(seen).toHaveLength(2);
      expect(seen.map((s) => s.signalId)).toEqual([TEST_SIGNAL_ID, SECOND_SIGNAL_ID]);
      // Same payload on both — only the receipt identity differs.
      expect(seen[0]?.signal).toEqual(seen[1]?.signal);
      expect(seen[0]?.signal).toMatchObject(payload);
    });
  });

  it("keeps ephemeral PTY delivery live and coalescible rather than receipt-deduped", async () => {
    await withConnectedRuntime(async ({ ws, workerAgentId, seen }) => {
      const frame = JSON.stringify(
        signalEnvelope(samplePtyOutput(String(workerAgentId)), TEST_SIGNAL_ID),
      );
      ws.send(frame);
      ws.send(frame);

      await waitFor(() => seen.length >= 2, {
        message: "a repeated ephemeral signal should remain a live delivery",
      });
      expect(seen).toHaveLength(2);
      expect(seen[0]?.signalId).toBe(TEST_SIGNAL_ID);
      expect(seen[1]?.signalId).toBe(TEST_SIGNAL_ID);
    });
  });

  it("ACKs both a fresh durable signal and its completed replay", async () => {
    await withConnectedRuntime(async ({ ws, seen }) => {
      const acknowledgements: string[] = [];
      ws.on("message", (raw) => {
        const parsed = signalAckSchema.safeParse(JSON.parse(rawDataToString(raw)));
        if (parsed.success) acknowledgements.push(parsed.data.signalId);
      });
      const frame = JSON.stringify(
        signalEnvelope({ type: "AuthComplete", adapterType: "claude" }, TEST_SIGNAL_ID),
      );
      ws.send(frame);
      ws.send(frame);

      await waitFor(() => acknowledgements.length >= 2, {
        message: "fresh delivery and completed replay should both be ACKed",
      });
      // The server dispatch hook observes both transport deliveries. Durable
      // effects are deduplicated inside handleRuntimeSignal by the receipt
      // transaction (covered in signal-receipts.test.ts), after which both the
      // first delivery and the recognized replay are safe to acknowledge.
      expect(seen).toHaveLength(2);
      expect(seen.map(({ signalId }) => signalId)).toEqual([TEST_SIGNAL_ID, TEST_SIGNAL_ID]);
      expect(acknowledgements).toEqual([TEST_SIGNAL_ID, TEST_SIGNAL_ID]);
    });
  });

  it("traces frame queue wait, envelope metadata, ordered task lane and ACK callback", async () => {
    await withConnectedRuntime(async ({ ws, workerAgentId, db }) => {
      ws.send(JSON.stringify(signalEnvelope(activeAgentsSignal([]))));
      const signal = {
        uncommittedOnly: true as const,
        type: "WorktreeChanged",
        agentId: String(workerAgentId),
        dirty: false,
        changedFiles: [],
        streamEpoch: TEST_STREAM_EPOCH,
        stateSequence: 7,
      };
      const emittedAt = 1_798_905_600_000;
      const frame = { ...signalEnvelope(signal, TEST_SIGNAL_ID), emittedAt, ordinal: 42 };
      const spans = () =>
        spanExporter
          .getFinishedSpans()
          .filter(
            (span) =>
              span.name === "ws.runtime.signal" &&
              span.attributes["signal.type"] === "WorktreeChanged",
          );
      ws.send(JSON.stringify(frame));
      await waitFor(() => spans().length === 1);
      ws.send(JSON.stringify(frame));
      await waitFor(() => spans().length === 2);
      const [owner] = await db
        .select({ taskId: agents.taskId })
        .from(agents)
        .where(eq(agents.id, workerAgentId));
      for (const [index, span] of spans().entries()) {
        expect(span.attributes).toMatchObject({
          "signal.emitted_at": emittedAt,
          "signal.state_sequence": 7,
          "signal.outbox_ordinal": 42,
          "signal.lane": `task:${owner?.taskId}`,
          "signal.ack": index === 0 ? "completed" : "replayed",
        });
        expect(typeof span.attributes["signal.queue_wait_ms"]).toBe("number");
        expect(typeof span.attributes["signal.ack_sent_ms"]).toBe("number");
        expect(span.attributes["signal.queue_wait_ms"]).toBeGreaterThanOrEqual(0);
        expect(span.attributes["signal.ack_sent_ms"]).toBeGreaterThanOrEqual(0);
        const durationMs = span.duration[0] * 1000 + span.duration[1] / 1e6;
        expect(durationMs + 1).toBeGreaterThanOrEqual(
          Number(span.attributes["signal.queue_wait_ms"]) +
            Number(span.attributes["signal.ack_sent_ms"]),
        );
      }
    });
  });

  it("does not ACK a durable delivery until its receipt handler completes", async () => {
    let releaseHandler!: () => void;
    const handlerGate = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    let enteredHandler = false;

    await withConnectedRuntime(
      async ({ ws }) => {
        const acknowledgements: string[] = [];
        ws.on("message", (raw) => {
          const parsed = signalAckSchema.safeParse(JSON.parse(rawDataToString(raw)));
          if (parsed.success) acknowledgements.push(parsed.data.signalId);
        });
        ws.send(
          JSON.stringify(
            signalEnvelope({ type: "AuthComplete", adapterType: "claude" }, TEST_SIGNAL_ID),
          ),
        );

        await waitFor(() => enteredHandler, { message: "durable handler gate was not entered" });
        await socketCheckpoint(ws);
        expect(acknowledgements).toEqual([]);

        releaseHandler();
        await waitFor(() => acknowledgements.length === 1, {
          message: "completed durable receipt was not ACKed",
        });
        expect(acknowledgements).toEqual([TEST_SIGNAL_ID]);
      },
      async (signal) => {
        if (signal.type !== "AuthComplete") return;
        enteredHandler = true;
        await handlerGate;
      },
      releaseHandler,
    );
  });

  it("does not ACK a durable signal while its receipt is leased", async () => {
    await withConnectedRuntime(async ({ ws, seen, db, runtimeId, queries }) => {
      const acknowledgements: string[] = [];
      ws.on("message", (raw) => {
        const parsed = signalAckSchema.safeParse(JSON.parse(rawDataToString(raw)));
        if (parsed.success) acknowledgements.push(parsed.data.signalId);
      });
      const leasedSignal = { type: "AuthComplete", adapterType: "claude" } as const;
      await db.insert(runtimeSignalReceipts).values({
        runtimeId,
        signalId: TEST_SIGNAL_ID,
        ...runtimeSignalReceiptIdentity(leasedSignal),
        result: "leased",
        leaseToken: crypto.randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 3_600_000),
      });
      ws.send(JSON.stringify(signalEnvelope(leasedSignal, TEST_SIGNAL_ID)));
      await waitFor(() => seen.length >= 1, { message: "durable replay never reached handler" });
      try {
        // A second claim attempt proves the first observed the live lease.
        await waitFor(
          () =>
            queries.filter(
              ({ sql, params }) =>
                sql.startsWith('insert into "runtime_signal_receipts"') &&
                sql.includes("do update set") &&
                params.includes(TEST_SIGNAL_ID),
            ).length >= 2,
          { message: "receipt did not reach lease-wait retry" },
        );
        await socketCheckpoint(ws);
        expect(acknowledgements).toEqual([]);
      } finally {
        await db
          .update(runtimeSignalReceipts)
          .set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
          .where(
            and(
              eq(runtimeSignalReceipts.runtimeId, runtimeId),
              eq(runtimeSignalReceipts.signalId, TEST_SIGNAL_ID),
            ),
          );
      }
      await waitFor(() => acknowledgements.length === 1, {
        timeout: 5_000,
        message: "reclaimed durable receipt was not ACKed",
      });
      const [receipt] = await db
        .select()
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, runtimeId),
            eq(runtimeSignalReceipts.signalId, TEST_SIGNAL_ID),
          ),
        );
      expect(receipt?.result).toBe("completed");
    });
  });

  it("never ACKs or invokes durable effects for same-id changed payload", async () => {
    await withConnectedRuntime(async ({ ws, seen }) => {
      const acknowledgements: string[] = [];
      const rejected: string[] = [];
      ws.on("message", (raw) => {
        const parsed = signalAckSchema.safeParse(JSON.parse(rawDataToString(raw)));
        if (parsed.success) acknowledgements.push(parsed.data.signalId);
        const refusal = signalRejectSchema.safeParse(JSON.parse(rawDataToString(raw)));
        if (refusal.success) rejected.push(refusal.data.signalId);
      });
      ws.send(
        JSON.stringify(
          signalEnvelope({ type: "AuthComplete", adapterType: "claude" }, TEST_SIGNAL_ID),
        ),
      );
      await waitFor(() => acknowledgements.length === 1);
      ws.send(
        JSON.stringify(
          signalEnvelope({ type: "AuthComplete", adapterType: "codex" }, TEST_SIGNAL_ID),
        ),
      );
      await waitFor(() => rejected.length === 1, { message: "payload collision not refused" });
      expect(rejected).toEqual([TEST_SIGNAL_ID]);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      expect(acknowledgements).toEqual([TEST_SIGNAL_ID]);
      expect(seen).toHaveLength(2);
    });
  });
});
