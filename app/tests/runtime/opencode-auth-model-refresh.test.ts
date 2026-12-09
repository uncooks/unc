import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/** Auth ACKs return model data without mutating the session-owned catalog. */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { JsonObject } from "@/lib/json-value";
import type { SessionAuthority } from "@/server/runtime/session-authority";

const harness = vi.hoisted(() => ({
  /** What the fake runtime answers with. */
  result: {} as JsonObject,
  /** null models a runtime whose socket has already gone. */
  authority: null as SessionAuthority | null,
  fenced: 0,
  beforeAck: null as (() => Promise<void>) | null,
}));

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { checkedCommandWithAckMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
    DEFAULT_COMMAND_TIMEOUT_MS: 30_000,
    isRuntimeConnected: () => true,
    runtimeHasCapability: () => true,
    authorityForRuntime: () => harness.authority,
    sendCommandWithAck: checkedCommandWithAckMock(
      async (
        _runtimeId,
        envelope,
        _timeoutMs,
        _capabilities,
        _authority,
        beforeDispatch,
        dispatchFence,
      ) => {
        await beforeDispatch?.();
        if (dispatchFence) await dispatchFence(() => undefined);
        await harness.beforeAck?.();
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck" as const,
          commandId: envelope.commandId,
          accepted: true,
          result: harness.result,
        };
      },
    ),
  };
});

const published = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("@/server/engine/user-signals", () => ({
  // Second argument only: the db handle is passed through and never read
  // here, and the point of the spy is WHICH runtime was published and
  // whether it happened at all.
  publishForRuntime: (...args: [never, string]) => {
    published.calls.push(args[1]);
    return Promise.resolve();
  },
}));

import { runtimes } from "@/server/db/schema";
import { dispatchOpencodeAuth } from "@/server/runtime/opencode-auth";
import { opencodeAuthMutationResultSchema } from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";

const GLM = { id: "zai-coding-plan/glm-4.7", contextLength: 204_800, efforts: [] };

/** The answer a stored api key produces. */
function credentialStored() {
  return {
    status: "ok",
    provider: "zai-coding-plan",
    credentialType: "api",
    models: { entries: [GLM], count: 1, truncated: false, dropped: 0 },
  };
}

/** Count the authority transactions around command dispatch. */
function liveAuthority(): SessionAuthority {
  return {
    runtimeId: "unused",
    connectionId: "connection-1",
    activeConnectionSeq: 1,
    assertHeld: () => Promise.resolve(),
    runFenced: async (db, fn) => {
      harness.fenced += 1;
      return await fn(db);
    },
  };
}

beforeEach(() => {
  harness.result = {};
  harness.authority = null;
  harness.fenced = 0;
  harness.beforeAck = null;
  published.calls = [];
});

async function storedAdapters(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  id: string,
) {
  const rows = await db
    .select({ availableAdapters: runtimes.availableAdapters })
    .from(runtimes)
    .where(eq(runtimes.id, id))
    .limit(1);
  return rows[0]?.availableAdapters ?? [];
}

describe("credential ACK catalog isolation", () => {
  it("returns discovered models without replacing the stored adapters", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
          { id: "codex", name: "Codex", models: [{ efforts: [], id: "gpt-5.5" }] },
          {
            id: "opencode",
            name: "OpenCode",
            models: [{ efforts: [], id: "openrouter/some-model" }],
          },
        ],
      });
      harness.authority = liveAuthority();
      harness.result = credentialStored();

      const result = await dispatchOpencodeAuth(
        db,
        runtimeId,
        {
          op: "SetApiKey",
          provider: "zai-coding-plan",
          key: {
            ...TEST_SEALED_ENVELOPE,
            bind: { purpose: "opencode-auth", target: "zai-coding-plan", label: "key" },
          },
          metadata: {},
        },
        {},
        opencodeAuthMutationResultSchema,
      );
      expect(result.status).toBe("ok");

      const adapters = await storedAdapters(db, runtimeId);
      expect(adapters.map((a) => a.id)).toEqual(["claude", "codex", "opencode"]);
      expect(adapters.find((a) => a.id === "claude")?.models).toEqual([
        { id: "opus", efforts: [] },
      ]);
      expect(adapters.find((a) => a.id === "codex")?.models).toEqual([
        { id: "gpt-5.5", efforts: [] },
      ]);
      expect(adapters.find((a) => a.id === "opencode")?.models).toEqual([
        { id: "openrouter/some-model", efforts: [] },
      ]);
      expect(result).toMatchObject({ models: { entries: [GLM] } });
      expect(published.calls).toEqual([]);
      expect(harness.fenced).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps an absent opencode entry absent after RefreshModels ACK", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
        ],
      });
      harness.authority = liveAuthority();
      harness.result = credentialStored();

      const result = await dispatchOpencodeAuth(
        db,
        runtimeId,
        { op: "RefreshModels", changedProvider: "zai-coding-plan" },
        {},
        opencodeAuthMutationResultSchema,
      );

      const adapters = await storedAdapters(db, runtimeId);
      expect(adapters).toEqual([
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
      ]);
      expect(result).toMatchObject({ models: { entries: [GLM] } });
      expect(published.calls).toEqual([]);
      expect(harness.fenced).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves a catalog installed between dispatch and ACK", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: [
          { id: "opencode", name: "OpenCode", models: [{ efforts: [], id: "initial/model" }] },
        ],
      });
      harness.authority = liveAuthority();
      harness.beforeAck = async () => {
        await db
          .update(runtimes)
          .set({
            availableAdapters: [
              {
                id: "opencode",
                name: "OpenCode",
                models: [{ efforts: [], id: "newer/handshake-model" }],
              },
            ],
          })
          .where(eq(runtimes.id, runtimeId));
      };
      harness.result = credentialStored();

      const result = await dispatchOpencodeAuth(
        db,
        runtimeId,
        {
          op: "SetApiKey",
          provider: "zai-coding-plan",
          key: {
            ...TEST_SEALED_ENVELOPE,
            bind: { purpose: "opencode-auth", target: "zai-coding-plan", label: "key" },
          },
          metadata: {},
        },
        {},
        opencodeAuthMutationResultSchema,
      );
      expect(result.status).toBe("ok");

      const adapters = await storedAdapters(db, runtimeId);
      expect(adapters[0]?.models).toEqual([{ id: "newer/handshake-model", efforts: [] }]);
      expect(harness.fenced).toBe(1);
      expect(published.calls).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stores nothing when the answer carries no models", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
        availableAdapters: [
          {
            id: "opencode",
            name: "OpenCode",
            models: [{ efforts: [], id: "openrouter/some-model" }],
          },
        ],
      });
      harness.authority = liveAuthority();
      // A blocked mutation is an accepted ack with no models. Clearing the
      // catalog here would empty the picker because an agent happened to be
      // running.
      harness.result = {
        status: "blockedByOauthRefresh",
        oauthProviders: ["github-copilot"],
        writers: [],
        foreignProcesses: 1,
      };

      const result = await dispatchOpencodeAuth(
        db,
        runtimeId,
        { op: "Logout", provider: "github-copilot" },
        {},
        opencodeAuthMutationResultSchema,
      );
      expect(result.status).toBe("blockedByOauthRefresh");
      // The dispatch fence, and no catalog transaction after it.
      expect(harness.fenced).toBe(1);

      const adapters = await storedAdapters(db, runtimeId);
      expect(adapters[0]?.models).toEqual([{ id: "openrouter/some-model", efforts: [] }]);
      expect(published.calls).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
