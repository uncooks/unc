import { expect, vi, type Mock } from "vitest";
import {
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
  serializeControlPlaneMessage,
  type ControlPlaneToRuntimeMessage,
} from "@/server/runtime/protocol";
import type { sendCommandWithAck } from "@/server/runtime/connection";
import type { sendRuntimeCommand } from "@/server/runtime/commands";
import type { CommandAckMessage } from "@/server/runtime/protocol";
import type { PreparedAgentLaunch } from "@/server/engine/agent-launch";
import type { CoverageFence } from "@/lib/connection-label";

type SendRuntimeCommand = typeof sendRuntimeCommand;
type SendCommandWithAck = typeof sendCommandWithAck;
type RuntimeCommandArgs = Parameters<SendRuntimeCommand>;
type CommandWithAckArgs = Parameters<SendCommandWithAck>;

/**
 * Stands in for the `ulid()` the real `sendRuntimeCommand` draws when the
 * caller passes no id. Any valid id would do: only the caller's own id can be
 * malformed.
 */
const GENERATED_COMMAND_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

/** The envelope the real send path would put on the wire for either function's arguments. */
export function wireEnvelopeOf(
  args: RuntimeCommandArgs | CommandWithAckArgs,
): ControlPlaneToRuntimeMessage {
  const second = args[1];
  if ("kind" in second) return second;
  const commandId = (args as RuntimeCommandArgs)[4];
  return {
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "command",
    commandId: commandId ?? GENERATED_COMMAND_ID,
    command: second,
  };
}

/**
 * Run the real wire serialization over a faked send. Throws the same ZodError
 * the real `sendCommandWithAck` throws before it touches the socket.
 */
export function assertWireEnvelope(args: RuntimeCommandArgs | CommandWithAckArgs): void {
  serializeControlPlaneMessage(wireEnvelopeOf(args));
}

type RuntimeCommandImpl = (...args: RuntimeCommandArgs) => ReturnType<SendRuntimeCommand>;
type CommandWithAckImpl = (...args: CommandWithAckArgs) => ReturnType<SendCommandWithAck>;

function wireRejection(args: RuntimeCommandArgs | CommandWithAckArgs): Promise<never> | null {
  try {
    assertWireEnvelope(args);
    return null;
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

// Without an implementation a guarded mock returns `undefined`, as `vi.fn()` does.
function guardRuntimeCommand(implementation?: RuntimeCommandImpl): RuntimeCommandImpl {
  return (...args) => wireRejection(args) ?? implementation?.(...args) ?? (undefined as never);
}

function guardCommandWithAck(implementation?: CommandWithAckImpl): CommandWithAckImpl {
  return (...args) => wireRejection(args) ?? implementation?.(...args) ?? (undefined as never);
}

/*
 * Put the wire check in front of every implementation the mock will ever run.
 *
 * Vitest's `mockResolvedValue`, `mockRejectedValue`, `mockReturnValue`,
 * `mockThrow` and their `Once` forms all install their value through
 * `mock.mockImplementation` / `mock.mockImplementationOnce`, so guarding those
 * two plus `withImplementation` covers every later override a test makes.
 * `mockReset` and `vi.resetAllMocks` fall back to the implementation the mock
 * was created with, which is already guarded; a spy's falls back to the real
 * function, which checks the envelope itself.
 */
function guardRuntimeCommandOverrides(mock: Mock<SendRuntimeCommand>): Mock<SendRuntimeCommand> {
  const mockImplementation = mock.mockImplementation.bind(mock);
  const mockImplementationOnce = mock.mockImplementationOnce.bind(mock);
  const withImplementation = mock.withImplementation.bind(mock);
  mock.mockImplementation = (fn) => mockImplementation(guardRuntimeCommand(fn));
  mock.mockImplementationOnce = (fn) => mockImplementationOnce(guardRuntimeCommand(fn));
  mock.withImplementation = ((fn: RuntimeCommandImpl, callback: () => void) =>
    withImplementation(guardRuntimeCommand(fn), callback)) as typeof mock.withImplementation;
  return mock;
}

function guardCommandWithAckOverrides(mock: Mock<SendCommandWithAck>): Mock<SendCommandWithAck> {
  const mockImplementation = mock.mockImplementation.bind(mock);
  const mockImplementationOnce = mock.mockImplementationOnce.bind(mock);
  const withImplementation = mock.withImplementation.bind(mock);
  mock.mockImplementation = (fn) => mockImplementation(guardCommandWithAck(fn));
  mock.mockImplementationOnce = (fn) => mockImplementationOnce(guardCommandWithAck(fn));
  mock.withImplementation = ((fn: CommandWithAckImpl, callback: () => void) =>
    withImplementation(guardCommandWithAck(fn), callback)) as typeof mock.withImplementation;
  return mock;
}

/**
 * The only sanctioned stand-in for `sendRuntimeCommand` in a `vi.mock` factory
 * (`unc/checked-runtime-command-mock`). Every call runs the real wire
 * serialization first, whatever implementation the test installs later.
 */
export function checkedRuntimeCommandMock(
  implementation?: RuntimeCommandImpl,
): Mock<SendRuntimeCommand> {
  return guardRuntimeCommandOverrides(
    vi.fn<SendRuntimeCommand>(guardRuntimeCommand(implementation)),
  );
}

/** {@link checkedRuntimeCommandMock} for `sendCommandWithAck`. */
export function checkedCommandWithAckMock(
  implementation?: CommandWithAckImpl,
): Mock<SendCommandWithAck> {
  return guardCommandWithAckOverrides(
    vi.fn<SendCommandWithAck>(guardCommandWithAck(implementation)),
  );
}

/**
 * `vi.spyOn` for either send function. The spy calls through to the real
 * function, which checks the envelope itself; implementations installed later
 * are checked like {@link checkedRuntimeCommandMock}'s.
 */
export function checkedSpyOn(
  module: { sendRuntimeCommand: SendRuntimeCommand },
  name: "sendRuntimeCommand",
): Mock<SendRuntimeCommand>;
export function checkedSpyOn(
  module: { sendCommandWithAck: SendCommandWithAck },
  name: "sendCommandWithAck",
): Mock<SendCommandWithAck>;
export function checkedSpyOn(
  module: { sendRuntimeCommand: SendRuntimeCommand } | { sendCommandWithAck: SendCommandWithAck },
  name: "sendRuntimeCommand" | "sendCommandWithAck",
): Mock<SendRuntimeCommand> | Mock<SendCommandWithAck> {
  // oxlint-disable unc/checked-runtime-command-mock -- this helper is the sanctioned spy
  return name === "sendRuntimeCommand"
    ? guardRuntimeCommandOverrides(
        vi.spyOn(module as { sendRuntimeCommand: SendRuntimeCommand }, "sendRuntimeCommand"),
      )
    : guardCommandWithAckOverrides(
        vi.spyOn(module as { sendCommandWithAck: SendCommandWithAck }, "sendCommandWithAck"),
      );
  // oxlint-enable unc/checked-runtime-command-mock
}

const ACCEPTED_ACK: CommandAckMessage = {
  v: RUNTIME_PROTOCOL_VERSION,
  kind: "commandAck",
  commandId: "test",
  accepted: true,
};

/**
 * Run a fake's send boundary the way `sendCommandWithAck` runs the real one:
 * the durable pre-send callback (`args[5]`) first, then the send itself inside
 * the dispatch fence (`args[6]`) when the caller supplied one.
 *
 * The fence is where a spawn is refused for an archived failure or a moved
 * execution generation, and it holds the task and agent row locks across the
 * send. A fake that skips it dispatches commands production would never put on
 * the wire, so whatever stands in for `ws.send` belongs inside it, and a fence
 * rejection propagates out of the fake exactly as it does out of the real
 * function.
 */
export async function runSendBoundary(
  args: Parameters<typeof sendRuntimeCommand> | Parameters<typeof sendCommandWithAck>,
  send: () => void | Promise<void> = () => {
    /* stands in for ws.send */
  },
): Promise<void> {
  assertWireEnvelope(args);
  await args[5]?.();
  const fence = args[6];
  // `dispatch` is synchronous by contract, so anything a fake awaits at the
  // send point settles after the fence transaction commits, exactly as it does
  // behind the real `ws.send`.
  let sent: void | Promise<void> = undefined;
  if (fence) await fence(() => void (sent = send()));
  else sent = send();
  await sent;
}

/** Run the callbacks passed to `respawnAgent` at the actual SpawnAgent send. */
export async function runSpawnDispatchBoundary(
  opts: {
    beforeSpawnDispatch?: () => Promise<void>;
    spawnDispatchFence?: (
      dispatch: () => void,
      coverageFences: readonly CoverageFence[],
    ) => Promise<void>;
    spawnDispatchFenceForLaunch?: (
      dispatch: () => void,
      launch: PreparedAgentLaunch,
    ) => Promise<void>;
  },
  send: () => void = () => {
    /* stands in for ws.send */
  },
  repoExpiries?: PreparedAgentLaunch["repoExpiries"],
): Promise<void> {
  await opts.beforeSpawnDispatch?.();
  if (opts.spawnDispatchFenceForLaunch) {
    await opts.spawnDispatchFenceForLaunch(send, {
      repoExpiries,
      initialPrompt: "test",
      sessionId: undefined,
      sessionProvisional: false,
      sessionResumePolicy: "required",
      fingerprint: {
        version: 1,
        audience: "coordinator",
        agentConfig: { type: "claude", model: "opus", effort: null },
      },
      guardrailPolicy: { commandPrefixes: [], commandLabels: [] },
      spawnIncarnationId: "00000000-0000-4000-8000-000000000004",
    });
  } else if (opts.spawnDispatchFence) await opts.spawnDispatchFence(send, []);
  else send();
}

/** What the fake runtime reports for a started push: its `GitPushFinished`. */
export type MockGitPushOutcome =
  | { headSha: string }
  | { error: string; errorClass?: "transient" | "permanent" | "conflict" | "auth_rejected" }
  | "no-report";

const DEFAULT_GIT_PUSH_OUTCOME: MockGitPushOutcome = { headSha: "a".repeat(40) };
let mockGitPushOutcome: (command: { pushId: string; branch: string }) => MockGitPushOutcome = () =>
  DEFAULT_GIT_PUSH_OUTCOME;

/**
 * Choose what the fake runtime reports for each started push. `null` restores
 * the default: the push succeeds at `"a".repeat(40)`.
 */
export function setMockGitPushOutcome(
  outcome: ((command: { pushId: string; branch: string }) => MockGitPushOutcome) | null,
): void {
  mockGitPushOutcome = outcome ?? (() => DEFAULT_GIT_PUSH_OUTCOME);
}

/**
 * The fake runtime's `GitPushFinished`, settled before the start ACK returns.
 * A real report arrives later; settling first exercises the caller's path for
 * a row that is already terminal when its ACK is classified.
 */
async function reportMockGitPush(
  runtimeId: string,
  command: { pushId: string; branch: string },
): Promise<void> {
  const outcome = mockGitPushOutcome(command);
  if (outcome === "no-report") return;
  const [{ getDb }, { settleGitPush }] = await Promise.all([
    import("@/server/db/client"),
    import("@/server/engine/git-push-requests"),
  ]);
  await settleGitPush(getDb(), {
    pushId: command.pushId,
    runtimeId,
    authenticatedReport: { branch: command.branch },
    outcome:
      "headSha" in outcome
        ? { state: "succeeded", headSha: outcome.headSha }
        : { state: "failed", error: outcome.error, errorClass: outcome.errorClass ?? null },
  });
}

/**
 * Accepts a runtime command after running the same send boundary as the real
 * connection. Tests may add send-side effects after awaiting this fake.
 * A started push reports its outcome (see {@link setMockGitPushOutcome}).
 */
export async function acceptRuntimeCommand(
  ...args: Parameters<typeof sendRuntimeCommand>
): Promise<CommandAckMessage> {
  await runSendBoundary(args);
  const command = args[1];
  if (command.type === "GitPush" || command.type === "GitPushSsh") {
    await reportMockGitPush(args[0], command);
    return { ...ACCEPTED_ACK, result: { pushId: command.pushId, started: true } };
  }
  if (command.type === "CheckoutReviewHead") {
    return { ...ACCEPTED_ACK, result: { headSha: command.sha.toLowerCase() } };
  }
  if (command.type === "AttachUploads") {
    return {
      ...ACCEPTED_ACK,
      result: {
        files: command.files.map((file) => ({
          uploadId: file.uploadId,
          path: `/repos/agents/${command.agentId}/${command.projectSlug}/upload/${String(command.taskNumber)}/${file.uploadId}/${file.filename}`,
        })),
      },
    };
  }
  if (command.type === "AttachTaskRef") {
    const match = /^unc:\/\/([^/]+)\/artifact\/(\d+)$/.exec(command.source.ref);
    if (!match) throw new Error(`invalid artifact ref in test command: ${command.source.ref}`);
    const [, projectSlug, sequence] = match;
    return {
      ...ACCEPTED_ACK,
      result: {
        path: `/repos/agents/${command.agentId}/${projectSlug}/artifact/${sequence}/${command.source.filename}`,
      },
    };
  }
  return ACCEPTED_ACK;
}

/** Connection-layer form of {@link acceptRuntimeCommand}. */
export async function acceptCommandWithAck(
  ...args: Parameters<typeof sendCommandWithAck>
): Promise<CommandAckMessage> {
  await runSendBoundary(args);
  return ACCEPTED_ACK;
}

/** Compare the wire envelope to durable request evidence, excluding the server-only probe. */
export function expectFrozenPush(
  frame: ControlPlaneToRuntimeMessage | undefined,
  row: Pick<import("@/server/engine/git-push-requests").GitPushRequestRow, "id" | "command">,
) {
  if (!row.command) throw new Error("Missing frozen command");
  const command = { ...row.command };
  delete command.probeAuthority;
  expect(frame).toEqual({
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "command",
    commandId: row.id,
    command,
  });
}

/** Observe ws.send on the installed session and lose the ACK after the write. */
export async function capturePushWithoutAck(runtimeId: string) {
  const { stubRuntimeSocketForTests, rejectPendingCommandsForRuntime } =
    await import("@/server/runtime/connection");
  const socket = stubRuntimeSocketForTests(runtimeId);
  if (!socket) throw new Error("Missing runtime socket");
  const frames: ControlPlaneToRuntimeMessage[] = [];
  vi.spyOn(socket, "send").mockImplementation((data) => {
    if (typeof data !== "string") throw new Error("Expected text frame");
    frames.push(controlPlaneToRuntimeMessageSchema.parse(JSON.parse(data)));
    queueMicrotask(() => {
      rejectPendingCommandsForRuntime(runtimeId);
    });
  });
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return { frames, send: actual.sendRuntimeCommand };
}
