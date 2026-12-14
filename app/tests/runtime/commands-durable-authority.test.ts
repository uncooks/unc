import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAuthority } from "@/server/runtime/session-authority";

const transport = vi.hoisted(() => ({ sends: 0 }));

vi.mock("@/server/db/client", () => ({ getDb: () => ({}), closeProdPool: vi.fn() }));

vi.mock("@/server/runtime/connection", async () => {
  const { checkedCommandWithAckMock } = await import("../helpers/runtime-command-mocks");
  return {
    DEFAULT_COMMAND_TIMEOUT_MS: 30_000,
    isRuntimeConnected: vi.fn(() => false),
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
        if (dispatchFence) await dispatchFence(() => transport.sends++);
        else transport.sends++;
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck" as const,
          commandId: envelope.commandId,
          accepted: true,
        };
      },
    ),
  };
});

import { interruptAgentCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { SessionSupersededError } from "@/server/runtime/session-authority";

function authority(runFenced: SessionAuthority["runFenced"]): SessionAuthority {
  return {
    runtimeId: "runtime-1",
    connectionId: "connection-1",
    activeConnectionSeq: 1,
    assertHeld: () => Promise.resolve(),
    runFenced,
  };
}

describe("runtime command durable dispatch authority", () => {
  beforeEach(() => {
    transport.sends = 0;
  });

  it("does not send when durable authority moved before the socket boundary", async () => {
    const stale = authority(() => Promise.resolve(undefined));

    await expect(
      sendRuntimeCommand("runtime-1", interruptAgentCommand("7", 0), 1_000, stale),
    ).rejects.toBeInstanceOf(SessionSupersededError);
    expect(transport.sends).toBe(0);
  });

  it("holds the durable fence through the synchronous socket send", async () => {
    const held = authority(async (_db, callback) => callback({} as never));

    await sendRuntimeCommand("runtime-1", interruptAgentCommand("7", 0), 1_000, held);
    expect(transport.sends).toBe(1);
  });
});
