import { beforeEach, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import { newWireCommandId } from "@/server/runtime/command-id";
import {
  authorityForRuntime,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { CommandAckTimeoutError } from "@/server/runtime/command-errors";
import { ptyInputCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";

/** Both sends refuse before any ACK wait, so the deadline only has to outlast admission on a loaded CI host. */
const UNHURRIED_DEADLINE_MS = 30_000;

describe("execution-generation runtime rollout gate", () => {
  beforeEach(() => {
    resetRuntimeConnectionsForTests();
  });

  it("returns and replaces one coherent synthetic session authority", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      await createTestRuntime(db, {
        id: "stub-runtime",
        accountId: crypto.randomUUID(),
      });
      const commandId = newWireCommandId();
      const first = registerStubRuntimeSocket("stub-runtime");
      expect(authorityForRuntime("stub-runtime")).toBe(first);

      const replacement = registerStubRuntimeSocket("stub-runtime");
      expect(replacement.connectionId).not.toBe(first.connectionId);
      expect(replacement.activeConnectionSeq).toBe(first.activeConnectionSeq + 1);
      expect(authorityForRuntime("stub-runtime")).toBe(replacement);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: replacement.connectionId,
          activeConnectionSeq: replacement.activeConnectionSeq,
        })
        .where(eq(runtimes.id, "stub-runtime"));

      await expect(
        sendRuntimeCommand(
          "stub-runtime",
          ptyInputCommand("1", "x", {
            expectedExecutionGeneration: 1,
            expectedSpawnIncarnationId: "00000000-0000-4000-8000-000000000001",
          }),
          UNHURRIED_DEADLINE_MS,
          first,
          commandId,
        ),
      ).rejects.toBeInstanceOf(SessionSupersededError);
      await expect(
        sendRuntimeCommand(
          "stub-runtime",
          ptyInputCommand("1", "x", {
            expectedExecutionGeneration: 1,
            expectedSpawnIncarnationId: "00000000-0000-4000-8000-000000000001",
          }),
          UNHURRIED_DEADLINE_MS,
          replacement,
          commandId,
        ),
      ).rejects.toThrow(/Stub runtime stub-runtime cannot dispatch commands/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("carries typed lost-ACK dispatch metadata on timeouts", () => {
    const dispatchedAt = new Date();
    const error = new CommandAckTimeoutError({
      runtimeId: "runtime-1",
      commandId: ulid(),
      commandType: "SpawnAgent",
      dispatchedAt,
      timeoutMs: 30_000,
    });
    expect(error).toMatchObject({
      name: "CommandAckTimeoutError",
      runtimeId: "runtime-1",
      commandType: "SpawnAgent",
      dispatchedAt,
      timeoutMs: 30_000,
    });
  });
});
