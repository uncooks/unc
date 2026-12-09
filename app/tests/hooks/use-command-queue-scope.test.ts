import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context, EffectCallback, Provider, ReactElement } from "react";
import type { CommandOutbox } from "@/lib/command-outbox";

const hooks = vi.hoisted(() => ({
  contexts: new Map<object, CommandOutbox | string>(),
  enqueue: vi.fn<CommandOutbox["enqueue"]>(() => Promise.resolve({ ok: true, id: "command-1" })),
  effects: [] as EffectCallback[],
  forget: vi.fn(),
  toast: { loading: vi.fn(), dismiss: vi.fn() },
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useContext: <T>(context: Context<T>) => hooks.contexts.get(context),
  useCallback: <T>(callback: T) => callback,
  useState: <T>(initial: T) => [
    initial,
    () => {
      /* State changes are outside queue stamping. */
    },
  ],
  // Effects are collected; scope tests leave outbox startup to its own tests.
  useEffect: (effect: EffectCallback) => {
    hooks.effects.push(effect);
  },
  useSyncExternalStore: <T>(_subscribe: () => void, getSnapshot: () => T) => getSnapshot(),
}));
vi.mock("sonner", () => ({ toast: hooks.toast }));
vi.mock("@/components/command-draft-provider", () => ({
  useCommandDraftStore: () => ({
    capture: () => ({}),
    forget: hooks.forget,
  }),
  commandDraftOwner: (surface: string, owner: string) => `${surface}:${owner}`,
}));
vi.mock("@/components/providers", () => ({ trpc: {} }));
vi.mock("@/hooks/use-task-command-reconciliation", () => ({
  useTaskCommandReconciliation: () => ({}),
}));
vi.mock("@/hooks/use-command-overlay", () => ({ useCommandOverlay: () => [] }));
vi.mock("@/lib/browser-command", async (original) => ({
  ...(await original<typeof import("@/lib/browser-command")>()),
  browserCommandRequestHash: () => Promise.resolve("hash-1"),
}));

import {
  COMMAND_LOCK_WAIT_NOTICE_MS,
  CommandLockWaitNotice,
  CommandOutboxProvider,
  CommandQueueScope,
} from "@/components/command-outbox-provider";
import { commandOverlay } from "@/lib/command-overlay";
import { entry } from "../helpers/client-commands";
import { useSubmitCommand } from "@/hooks/use-submit-command";
import { useTaskCommand } from "@/hooks/use-task-command";

// Use the providers' real context identities without mounting their effects.
function enterScope(queueKey: string) {
  const provider = CommandQueueScope({ queueKey, children: null }) as ReactElement<
    { value: string },
    Provider<string | undefined>
  >;
  hooks.contexts.set(provider.type, provider.props.value);
}

beforeEach(() => {
  hooks.contexts.clear();
  hooks.effects.length = 0;
  hooks.enqueue.mockClear();
  hooks.forget.mockClear();
  hooks.toast.loading.mockClear();
  hooks.toast.dismiss.mockClear();
  const outbox = { enqueue: hooks.enqueue } as never as CommandOutbox;
  const provider = CommandOutboxProvider({ outbox, children: null }) as ReactElement<
    { value: CommandOutbox },
    Provider<CommandOutbox | null>
  >;
  hooks.contexts.set(provider.type, outbox);
});
afterEach(() => {
  hooks.contexts.clear();
});

describe("command queue scope stamping", () => {
  it.each([undefined, "manager:project-1", "manager:project-2"])(
    "stamps both submission hooks with scope %s",
    (queueKey) => {
      if (queueKey) enterScope(queueKey);
      void useSubmitCommand()({
        kind: "answerUserQuestion",
        projectId: "project-1",
        taskId: "manager-task",
        ownerRef: "question-1",
        surface: "question",
        label: "Answering",
        input: {
          projectId: "project-1",
          taskId: "manager-task",
          todoSeq: 1,
          action: { kind: "answer_question", ownerKind: "todo", ownerId: "question-1" },
          answers: ["yes"],
          commandId: "command-1",
        },
      });
      void useTaskCommand("project-1", "manager-task", "agent", "agent-1").enqueue(
        "stopAgent",
        { agentId: "agent-1" },
        "Stopping",
        "command-2",
      );
      expect(hooks.enqueue.mock.calls.map(([row]) => row.queueKey)).toEqual([queueKey, queueKey]);
      expect(hooks.enqueue.mock.calls.map(([row]) => row.taskId)).toEqual([
        "manager-task",
        "manager-task",
      ]);
      expect(hooks.enqueue.mock.calls.map(([row]) => row.kind)).toEqual([
        "answerUserQuestion",
        "stopAgent",
      ]);
    },
  );

  it("keeps a submitted key when the nearest scope changes", () => {
    enterScope("manager:project-1");
    const first = useTaskCommand("project-1", "manager-task", "agent", "agent-1");
    enterScope("manager:project-2");
    const second = useTaskCommand("project-2", "other-manager", "agent", "agent-2");
    void first.enqueue("stopAgent", { agentId: "agent-1" }, "Stopping", "command-1");
    void second.enqueue("stopAgent", { agentId: "agent-2" }, "Stopping", "command-2");
    expect(hooks.enqueue.mock.calls.map(([row]) => row.queueKey)).toEqual([
      "manager:project-1",
      "manager:project-2",
    ]);
  });
});

describe("folded enqueue", () => {
  it("forgets the unused draft when an enqueue joins a live command", async () => {
    await useTaskCommand("project-1", "task-1", "agent", "agent-1").enqueue(
      "stopAgent",
      { agentId: "agent-1" },
      "Stopping",
      "command-2",
    );
    await useSubmitCommand()({
      kind: "approvePlan",
      projectId: "project-1",
      taskId: "task-1",
      ownerRef: "plan-1",
      surface: "plan",
      label: "Approving",
      input: { commandId: "command-3" } as never,
    });
    expect(hooks.forget.mock.calls).toEqual([["command-2"], ["command-3"]]);
  });

  it("waits on the live command an enqueueAndWait joined", async () => {
    commandOverlay.reset();
    commandOverlay.put(entry({ commandId: "live-1", surface: "agent", ownerRef: "agent-1" }));
    hooks.enqueue.mockResolvedValueOnce({ ok: true, id: "live-1" });
    const done = useTaskCommand("project-1", "task-1", "agent", "agent-1").enqueueAndWait(
      "stopAgent",
      { agentId: "agent-1" },
      "Stopping",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    commandOverlay.remove("live-1");
    await expect(done).rejects.toThrow("Command ended without confirmation");
    commandOverlay.reset();
  });
});

describe("command lock wait notice", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows one persistent toast after the wait passes the threshold and dismisses it", () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    const outbox = {
      subscribeLockWait: () => () => undefined,
      lockWaitSince: () => 48_000,
    } as never as CommandOutbox;
    CommandLockWaitNotice({ outbox });
    const cleanup = hooks.effects.at(-1)?.();
    vi.advanceTimersByTime(COMMAND_LOCK_WAIT_NOTICE_MS - 2_001);
    expect(hooks.toast.loading).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(hooks.toast.loading).toHaveBeenCalledExactlyOnceWith(
      "Commands waiting on another tab",
      expect.objectContaining({ id: "command-lock-wait", duration: Infinity }),
    );
    if (typeof cleanup !== "function") throw new Error("cleanup missing");
    cleanup();
    expect(hooks.toast.dismiss).toHaveBeenCalledWith("command-lock-wait");
  });

  it("arms nothing while no queue waits", () => {
    const outbox = {
      subscribeLockWait: () => () => undefined,
      lockWaitSince: () => null,
    } as never as CommandOutbox;
    CommandLockWaitNotice({ outbox });
    expect(hooks.effects.at(-1)?.()).toBeUndefined();
    expect(hooks.toast.loading).not.toHaveBeenCalled();
  });
});
