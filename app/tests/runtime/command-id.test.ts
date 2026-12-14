/**
 * `WireCommandId` makes a hand-built command id a compile error, and its
 * constructors check the wire shape in the caller's own code, before any
 * mockable send boundary.
 */
import { describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import { ZodError } from "zod";
import { newWireCommandId, wireCommandId, type WireCommandId } from "@/server/runtime/command-id";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { cancelQueuedInputCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { wireCommandIdSchema } from "@/server/runtime/protocol";

vi.mock("@/server/runtime/commands", async (original) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

const DELIVERY_ATTEMPT_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const COMMAND = cancelQueuedInputCommand(
  "7",
  DELIVERY_ATTEMPT_ID,
  "00000000-0000-4000-8000-000000000002",
);

describe("WireCommandId constructors", () => {
  it("accepts a ULID and qualified siblings", () => {
    const base = ulid();
    expect(wireCommandId(base)).toBe(base);
    expect(wireCommandId(base, "purge-session", "1845")).toBe(`${base}:purge-session:1845`);
    expect(wireCommandIdSchema.safeParse(newWireCommandId()).success).toBe(true);
    expect(wireCommandIdSchema.safeParse(derivedWireCommandId("seed")).success).toBe(true);
  });

  it.each([
    ["a UUID base", [DELIVERY_ATTEMPT_ID]],
    ["a word ahead of the base", ["input-cancel", ulid()]],
    ["an empty qualifier", [ulid(), ""]],
    ["a qualifier with a space", [ulid(), "remove worktree"]],
  ] as const)("throws on %s", (_name, parts) => {
    const [base, ...qualifiers] = parts;
    expect(() => wireCommandId(base, ...qualifiers)).toThrow(/Invalid wire command id/);
  });
});

describe("sendRuntimeCommand command id type", () => {
  it("does not accept a hand-built string", async () => {
    await expect(
      sendRuntimeCommand(
        "runtime-1",
        COMMAND,
        undefined,
        undefined,
        // @ts-expect-error A plain template literal is not a WireCommandId.
        `input-cancel:${DELIVERY_ATTEMPT_ID}`,
      ),
    ).rejects.toBeInstanceOf(ZodError);
  });

  it("rejects an id forced past the brand at the checked mock", async () => {
    const forced = `input-cancel:${DELIVERY_ATTEMPT_ID}` as WireCommandId;
    await expect(
      sendRuntimeCommand("runtime-1", COMMAND, undefined, undefined, forced),
    ).rejects.toBeInstanceOf(ZodError);
  });

  it("sends the derived cancellation id", async () => {
    const id = derivedWireCommandId(`input-cancel:${DELIVERY_ATTEMPT_ID}`);
    await expect(
      sendRuntimeCommand("runtime-1", COMMAND, undefined, undefined, id),
    ).resolves.toMatchObject({ accepted: true });
    expect(vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[4]).toBe(id);
  });
});
