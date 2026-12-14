import { formatSettledOperation } from "./assert";
/**
 * The checked runtime-command mocks keep the real wire check in front of every
 * implementation a test can install. Each override path below is one a test in
 * this suite uses (or could) to replace a send after the factory built it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { ulid } from "ulid";
import { RUNTIME_PROTOCOL_VERSION, type CommandAckMessage } from "@/server/runtime/protocol";
import type { WireCommandId } from "@/server/runtime/command-id";
import { cancelQueuedInputCommand, type sendRuntimeCommand } from "@/server/runtime/commands";
import {
  checkedCommandWithAckMock,
  checkedRuntimeCommandMock,
  checkedSpyOn,
} from "./runtime-command-mocks";

const ACK: CommandAckMessage = {
  v: RUNTIME_PROTOCOL_VERSION,
  kind: "commandAck",
  commandId: ulid(),
  accepted: true,
};
const COMMAND = cancelQueuedInputCommand(
  "7",
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
);
const VALID_ID = ulid() as WireCommandId;
/** A word ahead of the ULID base. Cast past the brand on purpose. */
const BAD_ID = "input-cancel:00000000-0000-4000-8000-000000000001" as WireCommandId;

type Mocked = ReturnType<typeof checkedRuntimeCommandMock>;

const send = (mock: Mocked, id: WireCommandId) =>
  mock("runtime-1", COMMAND, undefined, undefined, id);

type Call = () => ReturnType<Mocked>;

/** Each entry installs one override, then makes the call. */
const overrides: [string, (mock: Mocked, call: Call) => ReturnType<Mocked>][] = [
  [
    "mockImplementation",
    (m, call) => {
      m.mockImplementation(() => Promise.resolve(ACK));
      return call();
    },
  ],
  [
    "mockImplementationOnce",
    (m, call) => {
      m.mockImplementationOnce(() => Promise.resolve(ACK));
      return call();
    },
  ],
  [
    "mockResolvedValue",
    (m, call) => {
      m.mockResolvedValue(ACK);
      return call();
    },
  ],
  [
    "mockResolvedValueOnce",
    (m, call) => {
      m.mockResolvedValueOnce(ACK);
      return call();
    },
  ],
  [
    "mockReturnValue",
    (m, call) => {
      m.mockReturnValue(Promise.resolve(ACK));
      return call();
    },
  ],
  [
    "mockReturnValueOnce",
    (m, call) => {
      m.mockReturnValueOnce(Promise.resolve(ACK));
      return call();
    },
  ],
  [
    "withImplementation",
    (m, call) => {
      let result: ReturnType<Mocked> = Promise.resolve(ACK);
      m.withImplementation(
        () => Promise.resolve(ACK),
        () => {
          result = call();
        },
      );
      return result;
    },
  ],
  [
    "mockReset",
    (m, call) => {
      m.mockResolvedValue(ACK);
      m.mockReset();
      return call();
    },
  ],
  [
    "vi.resetAllMocks",
    (m, call) => {
      m.mockResolvedValue(ACK);
      vi.resetAllMocks();
      return call();
    },
  ],
];

describe("checkedRuntimeCommandMock", () => {
  it.each(overrides)("checks the envelope after %s", async (_name, install) => {
    const good = checkedRuntimeCommandMock(() => Promise.resolve(ACK));
    await expect(install(good, () => send(good, VALID_ID))).resolves.toEqual(
      expect.objectContaining({ accepted: true }),
    );
    const bad = checkedRuntimeCommandMock(() => Promise.resolve(ACK));
    await expect(install(bad, () => send(bad, BAD_ID))).rejects.toBeInstanceOf(ZodError);
  });

  it("checks after mockRejectedValue and keeps the override's own rejection", async () => {
    const mock = checkedRuntimeCommandMock();
    const gone = new Error("runtime gone");
    mock.mockRejectedValue(gone);
    await expect(send(mock, VALID_ID)).rejects.toBe(gone);
    await expect(send(mock, BAD_ID)).rejects.toBeInstanceOf(ZodError);
    mock.mockRejectedValueOnce(gone);
    await expect(send(mock, BAD_ID)).rejects.toBeInstanceOf(ZodError);
  });

  it("checks the command body, not only the id", async () => {
    const mock = checkedRuntimeCommandMock(() => Promise.resolve(ACK));
    const malformed = cancelQueuedInputCommand("7", "not-a-uuid", "also-not-a-uuid");
    await expect(mock("runtime-1", malformed)).rejects.toBeInstanceOf(ZodError);
  });

  it("returns undefined without an implementation, like vi.fn()", async () => {
    const mock = checkedRuntimeCommandMock();
    expect(send(mock, VALID_ID)).toBeUndefined();
    await expect(send(mock, BAD_ID)).rejects.toBeInstanceOf(ZodError);
    expect(mock.mock.calls).toHaveLength(2);
  });
});

describe("checkedCommandWithAckMock", () => {
  it("checks the envelope it is handed, including after mockResolvedValue", async () => {
    const mock = checkedCommandWithAckMock();
    mock.mockResolvedValue(ACK);
    const envelope = {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "command" as const,
      commandId: VALID_ID as string,
      command: COMMAND,
    };
    await expect(mock("runtime-1", envelope)).resolves.toEqual(ACK);
    await expect(mock("runtime-1", { ...envelope, commandId: BAD_ID })).rejects.toBeInstanceOf(
      ZodError,
    );
  });
});

describe("checkedSpyOn", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("checks implementations installed on the spy", async () => {
    const target: { sendRuntimeCommand: typeof sendRuntimeCommand } = {
      // oxlint-disable-next-line unc/checked-runtime-command-mock -- the spy's target, not a mock
      sendRuntimeCommand: () => Promise.resolve(ACK),
    };
    const spy = checkedSpyOn(target, "sendRuntimeCommand");
    spy.mockResolvedValue(ACK);
    await expect(
      target.sendRuntimeCommand("runtime-1", COMMAND, undefined, undefined, VALID_ID),
    ).resolves.toEqual(ACK);
    await expect(
      target.sendRuntimeCommand("runtime-1", COMMAND, undefined, undefined, BAD_ID),
    ).rejects.toBeInstanceOf(ZodError);
  });
});

it("keeps bounded settled-writer rejection causes in assertion text without payload or output dependencies", () => {
  const inner = Object.assign(new Error("row lock failed"), {
    code: "40P01",
    sqlState: "40P01",
    schema: "public",
    table: "tasks",
    constraint: "owned",
    payload: "must-not-appear",
  });
  const outer = new Error("writer failed", { cause: inner });
  const text = formatSettledOperation("first create", { status: "rejected", reason: outer });
  expect(text).toContain('"operation":"first create"');
  expect(text).toContain('"cause":');
  expect(text).toContain('"code":"40P01"');
  expect(text).toContain('"message":"writer failed"');
  expect(text).not.toContain("must-not-appear");
  expect(formatSettledOperation("second pause", { status: "fulfilled", value: undefined })).toBe(
    "second pause: fulfilled",
  );
  const cycle: { message: string; cause?: object } = { message: "cycle" };
  cycle.cause = cycle;
  expect(formatSettledOperation("pause", { status: "rejected", reason: cycle })).toContain(
    "cyclic cause",
  );
  let deep: object = { message: "leaf" };
  for (let i = 0; i < 10; i += 1) deep = { cause: deep };
  expect(formatSettledOperation("pause", { status: "rejected", reason: deep })).toContain(
    "cause depth limit",
  );
  const hostile = {
    get message(): string {
      throw new Error("getter failure");
    },
  };
  expect(formatSettledOperation("create", { status: "rejected", reason: hostile })).toBe(
    "create: rejected (error details unavailable)",
  );
});
