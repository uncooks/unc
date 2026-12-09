import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { flushBackgroundWork } from "@/server/engine/background";
/**
 * Ingesting an errored `AgentStateChanged` that carries provider detail.
 *
 * Two halves, and they prove different things.
 *
 * **The parse bound.** The runtime caps `errorMessage` at 400 and `providerCode`
 * at 64 Unicode SCALAR values; the app bounds them at 4096 and 512 UTF-16 CODE
 * UNITS. The gap is deliberate — an astral payload is up to twice as long here
 * as it is there, so matching the numbers would make a legal runtime frame fail
 * this schema, and a non-version parse failure is logged and dropped, which
 * silently loses the errored transition. An all-emoji 400-scalar message is the
 * worst legal case (800 units) and it has to parse with room to spare.
 *
 * **The truncation.** Storage width is enforced on ingestion, not by the parser,
 * and it is enforced by CODE POINT. The string that proves it is 399 ASCII plus
 * one emoji, NOT an all-emoji string: every astral scalar is exactly two UTF-16
 * units, so a buggy `slice(0, 400)` always lands on a boundary there and can
 * never leave a lone surrogate, however wrong its count. The mixed string is the
 * one that splits the pair.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, runtimes } from "@/server/db/schema";
import {
  parseInboundFromRuntime,
  wireAgentStatePayloadSchema,
  RUNTIME_PROTOCOL_VERSION,
} from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createTestRuntime, seedWorkflowWithTwoAgents } from "../helpers/runtime-fixtures";
import {
  TEST_STREAM_EPOCH,
  identifiedRuntimeSignal,
  testSignalContext,
  testSignalId,
} from "../helpers/runtime-signal";
import type { PGlite } from "@electric-sql/pglite";

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    authorityForRuntime: vi.fn(
      (runtimeId: string) => testSignalContext({ runtimeId }).sessionAuthority,
    ),
    runtimeHasCapability: vi.fn(() => true),
  };
});

import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { handleRuntimeSignal } from "@/server/runtime/signals";

let pglite: PGlite | undefined;

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
});

afterEach(async () => {
  await destroyTestDatabase(pglite);
  pglite = undefined;
});

/** 400 scalars, 800 UTF-16 units — the runtime's cap in its most expensive shape. */
const MAX_EMOJI_MESSAGE = "🙂".repeat(400);
/** 64 scalars, 128 UTF-16 units — the same for `providerCode`. */
const MAX_EMOJI_CODE = "🛑".repeat(64);
/**
 * Over the storage width, and mixed on purpose: the 400th code point is the
 * emoji, so cutting at UTF-16 index 400 splits it.
 */
const OVERLONG_MIXED_MESSAGE = `${"a".repeat(399)}🙂${"b".repeat(120)}`;

function erroredState(overrides: Record<string, string | number> = {}) {
  return { newState: "errored", errorType: "overloaded", ...overrides };
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

describe("errored payload schema", () => {
  it("accepts the kind alone, and with every optional the runtime can attach", () => {
    expect(wireAgentStatePayloadSchema.safeParse(erroredState()).success).toBe(true);
    expect(
      wireAgentStatePayloadSchema.safeParse(
        erroredState({
          providerCode: "serverOverloaded",
          errorMessage: "Selected model is at capacity.",
        }),
      ).success,
    ).toBe(true);
    expect(
      wireAgentStatePayloadSchema.safeParse(
        erroredState({ errorType: "quota_exceeded", quotaResetTime: "2026-08-31T15:00:00.000Z" }),
      ).success,
    ).toBe(true);
  });

  it("rejects an unknown extra key — the payload is strict", () => {
    // `.strict()` is the only thing standing between a provider response body
    // and a column every display surface reads. A field the Rust side adds and
    // Zod misses must fail loudly here rather than arrive half-parsed.
    const result = wireAgentStatePayloadSchema.safeParse(
      erroredState({ providerCode: "serverOverloaded", retryAfterMs: 30_000 }),
    );
    expect(result.success).toBe(false);
  });

  it("rejects an unknown extra key through the real envelope parser too", () => {
    const raw = JSON.stringify({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "signal",
      signalId: testSignalId(1),
      signal: identifiedRuntimeSignal({
        type: "AgentStateChanged",
        agentId: "1",
        state: erroredState({ providerDetail: "not a field" }),
      }),
    });
    expect(() => parseInboundFromRuntime(raw)).toThrow();
  });

  it("parses the runtime's maximum output sizes, astral characters included", () => {
    // 800 and 128 UTF-16 units against bounds of 4096 and 512. If someone
    // "tidies" the bounds down to the runtime's 400/64 this goes red, which is
    // the entire point of keeping the case.
    expect(MAX_EMOJI_MESSAGE).toHaveLength(800);
    expect(MAX_EMOJI_CODE).toHaveLength(128);
    expect(Array.from(MAX_EMOJI_MESSAGE)).toHaveLength(400);
    expect(Array.from(MAX_EMOJI_CODE)).toHaveLength(64);

    const result = wireAgentStatePayloadSchema.safeParse(
      erroredState({ providerCode: MAX_EMOJI_CODE, errorMessage: MAX_EMOJI_MESSAGE }),
    );
    expect(result.success).toBe(true);
  });

  it("accepts a 400-character free-form errorType from a runtime older than the vocabulary", () => {
    // Relaxed to 512 for exactly this: the old runtime's `truncate_error_type`
    // capped at 400, and rejecting its frame would drop the errored transition —
    // the failure this feature exists to fix.
    const legacy = "x".repeat(400);
    expect(wireAgentStatePayloadSchema.safeParse(erroredState({ errorType: legacy })).success).toBe(
      true,
    );
    expect(
      wireAgentStatePayloadSchema.safeParse(erroredState({ errorType: "y".repeat(513) })).success,
    ).toBe(false);
    // Still bounded on the empty side: an errored frame must name something.
    expect(wireAgentStatePayloadSchema.safeParse(erroredState({ errorType: "" })).success).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

interface Fixture {
  db: TestDb;
  runtimeId: string;
  workerAgentId: number;
  coordinatorAgentId: number;
}

async function fixture(): Promise<Fixture> {
  const created = await createTestDatabase();
  pglite = created.pglite;
  const db = created.db;
  const ownerAccountId = crypto.randomUUID();
  const runtime = await createTestRuntime(db, {
    accountId: ownerAccountId,
  });
  await db
    .update(runtimes)
    .set({
      activeConnectionId: "00000000-0000-4000-8000-000000000002",
      activeConnectionSeq: 0,
      // Keeps the fire-and-forget Claude usage probe in cooldown so no query is
      // still in flight when PGlite closes.
      lastUsageProbeAt: new Date(),
    })
    .where(eq(runtimes.id, runtime.runtimeId));
  await setRuntimeStateStream(db, runtime.runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  const seeded = await seedWorkflowWithTwoAgents(db, {
    workerRuntimeId: runtime.runtimeId,
    coordinatorRuntimeId: runtime.runtimeId,
  });
  return {
    db,
    runtimeId: runtime.runtimeId,
    workerAgentId: seeded.workerAgentId,
    coordinatorAgentId: seeded.coordinatorAgentId,
  };
}

let nextSignalSequence = 1;

async function signalErrored(
  f: Fixture,
  agentId: number,
  state: Record<string, string | number>,
): Promise<void> {
  const signal = identifiedRuntimeSignal({
    type: "AgentStateChanged",
    agentId: String(agentId),
    state,
  });
  await handleRuntimeSignal(
    signal,
    testSignalContext({
      runtimeId: f.runtimeId,
      signalId: testSignalId(nextSignalSequence++),
      acceptHandshake: () => {
        throw new Error("acceptHandshake should not be called for AgentStateChanged");
      },
    }),
  );
  // Join registered work before the assertion or database teardown.
  await flushBackgroundWork();
}

async function agentRow(f: Fixture, agentId: number) {
  const [row] = await f.db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  if (!row) throw new Error("agent row missing");
  return row;
}

describe("errored signal persistence", () => {
  it("stores the classified kind and the provider detail beside it", async () => {
    const f = await fixture();
    await signalErrored(f, f.workerAgentId, {
      newState: "errored",
      errorType: "overloaded",
      providerCode: "serverOverloaded",
      errorMessage: "Selected model is at capacity.",
    });

    const row = await agentRow(f, f.workerAgentId);
    expect(row.state).toBe("errored");
    expect(row.lastErrorKind).toBe("overloaded");
    expect(row.lastErrorProviderCode).toBe("serverOverloaded");
    expect(row.lastErrorMessage).toBe("Selected model is at capacity.");
    // `agents.error_type` is control-plane-only and holds `nudge_loop` /
    // `execution_repo_invalidated` and nothing else. A runtime-signalled kind
    // must never land there — the Slack notice cannot be armed off the row
    // precisely because of this, and the whole three-column design rests on it.
    expect(row.errorType).toBeNull();
  });

  it("truncates an over-long message by code point, keeping the astral character whole", async () => {
    const f = await fixture();
    await signalErrored(f, f.workerAgentId, {
      newState: "errored",
      errorType: "network",
      errorMessage: OVERLONG_MIXED_MESSAGE,
    });

    const row = await agentRow(f, f.workerAgentId);
    const stored = row.lastErrorMessage;
    if (stored === null) throw new Error("expected a stored message");

    expect(stored).toBe(`${"a".repeat(399)}🙂`);
    expect(Array.from(stored)).toHaveLength(400);
    // 399 BMP units plus the emoji's two surrogates. A `slice(0, 400)` would
    // give a 400-unit string ending in a lone high surrogate instead.
    expect(stored).toHaveLength(401);
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(stored),
    ).toBe(false);
  });

  it("truncates an over-long provider code at its own narrower width", async () => {
    const f = await fixture();
    await signalErrored(f, f.workerAgentId, {
      newState: "errored",
      errorType: "unknown",
      providerCode: `${"c".repeat(63)}🛑${"d".repeat(40)}`,
    });

    const row = await agentRow(f, f.workerAgentId);
    const stored = row.lastErrorProviderCode;
    if (stored === null) throw new Error("expected a stored provider code");
    expect(stored).toBe(`${"c".repeat(63)}🛑`);
    expect(Array.from(stored)).toHaveLength(64);
  });

  it("stores a maximum-size astral message untouched — the parse bound has room", async () => {
    const f = await fixture();
    await signalErrored(f, f.workerAgentId, {
      newState: "errored",
      errorType: "rate_limited",
      providerCode: MAX_EMOJI_CODE,
      errorMessage: MAX_EMOJI_MESSAGE,
    });

    const row = await agentRow(f, f.workerAgentId);
    // At the runtime's cap, not over it, so ingestion truncation is a no-op and
    // the round trip is exact.
    expect(row.lastErrorMessage).toBe(MAX_EMOJI_MESSAGE);
    expect(row.lastErrorProviderCode).toBe(MAX_EMOJI_CODE);
  });

  it("normalizes a legacy free-form errorType to unknown and keeps it out of error_type", async () => {
    const f = await fixture();
    // Codex serialized its whole JSON-RPC
    // error object into `errorType`, then a 400-char cap shipped it verbatim.
    const head = '{"additionalDetails":null,"codexErrorInfo":"contextWindowExceeded","message":"';
    const blob = `${head}${"z".repeat(400 - head.length - 2)}"}`;
    expect(blob).toHaveLength(400);

    await signalErrored(f, f.workerAgentId, { newState: "errored", errorType: blob });

    const row = await agentRow(f, f.workerAgentId);
    expect(row.state).toBe("errored");
    expect(row.lastErrorKind).toBe("unknown");
    expect(row.errorType).toBeNull();
    // The blob is not smuggled into the detail columns either: the runtime did
    // not send one, and inventing a message from the token would put provider
    // prose back on a surface that has no allowlist.
    expect(row.lastErrorMessage).toBeNull();
    expect(row.lastErrorProviderCode).toBeNull();
  });

  it("clears the detail columns when the agent recovers to working", async () => {
    const f = await fixture();
    await signalErrored(f, f.workerAgentId, {
      newState: "errored",
      errorType: "overloaded",
      providerCode: "serverOverloaded",
      errorMessage: "at capacity",
    });
    expect((await agentRow(f, f.workerAgentId)).lastErrorKind).toBe("overloaded");

    await signalErrored(f, f.workerAgentId, { newState: "working" });

    const row = await agentRow(f, f.workerAgentId);
    expect(row.state).toBe("working");
    expect(row.lastErrorKind).toBeNull();
    expect(row.lastErrorProviderCode).toBeNull();
    expect(row.lastErrorMessage).toBeNull();
    // A stale cause on a running agent is worse than none: the sidebar would
    // caption a healthy agent with the reason it failed some turns ago.
  });

  it("reclassifies and drops stale prose when a later errored signal carries no detail", async () => {
    const f = await fixture();
    await signalErrored(f, f.workerAgentId, {
      newState: "errored",
      errorType: "auth_failure",
      providerCode: "unauthorized",
      errorMessage: "invalid api key",
    });
    // A bare errored frame — an older runtime, or a kind with nothing to add.
    // It reclassifies (the kind is authoritative) and drops the stale prose
    // rather than pairing a new kind with the previous failure's sentence.
    await signalErrored(f, f.workerAgentId, { newState: "errored", errorType: "network" });

    const row = await agentRow(f, f.workerAgentId);
    expect(row.lastErrorKind).toBe("network");
    expect(row.lastErrorProviderCode).toBeNull();
    expect(row.lastErrorMessage).toBeNull();
  });
});
