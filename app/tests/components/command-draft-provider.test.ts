import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EffectCallback, ReactElement } from "react";
import type { CommandRow } from "@/lib/command-contract";
import type { CommandDraftStore } from "@/lib/command-drafts";

const mocks = vi.hoisted(() => ({
  effects: [] as EffectCallback[],
  refused: null as ((row: CommandRow, error: string) => void) | null,
  invalidate: {
    actions: vi.fn(() => Promise.resolve()),
    planSlice: vi.fn(() => Promise.resolve()),
    todoSlice: vi.fn(() => Promise.resolve()),
    resultSlice: vi.fn(() => Promise.resolve()),
    validationSlice: vi.fn(() => Promise.resolve()),
    queue: vi.fn(() => Promise.resolve()),
    resultView: vi.fn(() => Promise.resolve()),
  },
  open: vi.fn(),
  openUncRef: vi.fn(),
  success: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: () => CommandDraftStore) => [initial(), vi.fn()],
  useEffect: (effect: EffectCallback) => {
    mocks.effects.push(effect);
  },
}));
vi.mock("@/components/command-outbox-provider", () => ({
  useCommandOutbox: () => ({
    onRefused: (listener: (row: CommandRow, error: string) => void) => {
      mocks.refused = listener;
      return () => {
        mocks.refused = null;
      };
    },
  }),
}));
vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({
      task: Object.fromEntries(
        Object.entries(mocks.invalidate)
          .filter(([name]) => name !== "queue" && name !== "resultView")
          .map(([name, invalidate]) => [name, { invalidate }]),
      ),
      queue: { list: { invalidate: mocks.invalidate.queue } },
      project: { getResultView: { invalidate: mocks.invalidate.resultView } },
    }),
  },
}));
vi.mock("@/contexts/unc-link", () => ({
  useUncLink: () => ({ open: mocks.open, openUncRef: mocks.openUncRef, stack: [] }),
}));
vi.mock("sonner", () => ({ toast: { success: mocks.success } }));

import { CommandDraftProvider } from "@/components/command-draft-provider";
import { commandOverlay } from "@/lib/command-overlay";
import { CommandOutbox, commandFailure } from "@/lib/command-outbox";
import { commandStorage, entry, outcome } from "../helpers/client-commands";
import { must } from "../helpers/assert";

let store: CommandDraftStore;
const cleanups: (() => void)[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  commandOverlay.reset();
  mocks.effects = [];
  const tree = CommandDraftProvider({ children: null }) as ReactElement<{
    value: CommandDraftStore;
  }>;
  store = tree.props.value;
  for (const effect of mocks.effects) {
    const cleanup = effect();
    if (typeof cleanup === "function") cleanups.push(cleanup);
  }
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  commandOverlay.reset();
});

describe("command draft provider settlement", () => {
  it.each(["sendCoordinatorInput"] as const)(
    "keeps a refused stored %s in the transcript instead of restoring the composer",
    async (kind) => {
      const ownerRef = "task-1";
      const stored = entry({
        kind,
        surface: "chat",
        ownerRef,
        payload: {
          text: "@validator Review this document",
          documentRefs: ["unc://unc/document/12"],
        },
      });
      const { storage, rows } = commandStorage([stored]);
      const send = vi.fn(() =>
        Promise.reject(
          Object.assign(new Error("No validation target"), {
            data: { commandOutcome: "refused" },
          }),
        ),
      );
      const outbox = new CommandOutbox({
        userId: "user-1",
        storage,
        transport: { send, lookup: () => Promise.resolve(null), failure: commandFailure },
        lock: async (_name, work) => work(),
      });
      const refused = vi.fn(must(mocks.refused, "refusal listener missing"));
      outbox.onRefused(refused);
      try {
        outbox.start();
        await vi.waitFor(() => {
          expect(rows.get(stored.commandId)).toMatchObject({
            state: "refused",
            error: "No validation target",
          });
        });
        expect(send).toHaveBeenCalledOnce();
        expect(refused).not.toHaveBeenCalled();
      } finally {
        outbox.stop();
      }
    },
  );

  it.each([
    ["plan", "approvePlan"],
    ["question", "answerUserQuestion"],
    ["result", "reviewResult"],
  ] as const)(
    "refreshes the %s source once per settled command in either RPC ordering",
    (surface, kind) => {
      for (const ordering of ["before", "after"]) {
        vi.clearAllMocks();
        const commandId = `${surface}-${ordering}`;
        commandOverlay.put(entry({ commandId, surface, kind }));
        if (ordering === "after")
          commandOverlay.accept(
            commandId,
            outcome({ commandId, kind, settleBy: "event" }),
            Date.now(),
          );
        const evidence = {
          taskId: "task-1",
          eventIds: [`event-${commandId}`],
          commandIds: [commandId],
        };
        commandOverlay.observeChat(evidence);
        commandOverlay.observeChat(evidence);
        // A Result decision also waits for its outcome and the Result slice.
        if (surface === "result") {
          if (ordering === "before")
            commandOverlay.accept(
              commandId,
              outcome({ commandId, kind, settleBy: "event" }),
              Date.now(),
            );
          commandOverlay.observeSlice({ taskId: "task-1", surface, viewVersion: 5 });
        }
        expect(commandOverlay.getSnapshot()).toEqual([]);
        const refreshed = ["actions", "todoSlice"];
        if (surface === "plan") refreshed.push("planSlice", "validationSlice");
        if (surface === "result") refreshed.push("resultSlice", "validationSlice", "resultView");
        for (const [name, invalidate] of Object.entries(mocks.invalidate)) {
          if (!refreshed.includes(name)) expect(invalidate).not.toHaveBeenCalled();
          else if (name === "resultView") expect(invalidate).toHaveBeenCalledExactlyOnceWith();
          else
            expect(invalidate).toHaveBeenCalledExactlyOnceWith({
              projectId: "project-1",
              taskId: "task-1",
            });
        }
        expect(mocks.success).not.toHaveBeenCalled();
      }
    },
  );

  it("reopens a refused legacy feedback rejection in its inline dialog, comments intact", () => {
    const reopen = vi.fn();
    store.mountHost("plan:plan-1", reopen);
    const anchored = { id: "anchor", quote: "Plan paragraph", body: "Anchor feedback" };
    const refused = entry({
      kind: "rejectPlan",
      draft: {
        ownerRef: "plan:plan-1",
        values: { rejectFeedback: "  Legacy feedback  ", rejectOpen: true, comments: [anchored] },
      },
    });
    must(mocks.refused, "refusal listener missing")(refused, "refused");
    expect(store.get("plan:plan-1")).toEqual({
      rejectFeedback: "  Legacy feedback  ",
      comments: [anchored],
      rejectDialog: "inline",
    });
    expect(reopen).toHaveBeenCalledOnce();
  });

  it("reopens a refused legacy drawer rejection in the drawer's dialog", () => {
    const draft = {
      ownerRef: "plan:plan-1",
      values: { rejectFeedback: "Legacy feedback", rejectOpen: true },
      reopen: { kind: "plan", taskId: "task-1", planId: "plan-1" },
    };
    must(mocks.refused, "refusal listener missing")(
      entry({ kind: "rejectPlan", draft }),
      "refused",
    );
    expect(store.get("plan:plan-1")).toEqual({
      rejectFeedback: "Legacy feedback",
      rejectDialog: "drawer",
    });
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith(draft.reopen, { projectId: "project-1" });
  });

  it("reopens a refused feedback rejection whose dialog was dismissed while it was pending", () => {
    store.set("plan:plan-1", "rejectDialog", "drawer");
    store.set("plan:plan-1", "rejectFeedback", "Split the rollout");
    const draft = {
      ...store.capture("plan:plan-1", "command-1"),
      reopen: { kind: "plan", taskId: "task-1", planId: "plan-1" },
    };
    // Cancel while the command is in flight writes the closed state.
    store.set("plan:plan-1", "rejectDialog", "");
    must(mocks.refused, "refusal listener missing")(
      entry({ kind: "rejectPlan", draft }),
      "refused",
    );
    expect(store.get("plan:plan-1")).toEqual({
      rejectDialog: "drawer",
      rejectFeedback: "Split the rollout",
    });
  });

  it("reopens only the originating drawer on refusal and refreshes a successful retry", () => {
    const inlineReopen = vi.fn();
    store.mountHost("plan:plan-1", inlineReopen);
    const comments = [{ id: "anchor", quote: "Plan paragraph", body: "Preserved comment" }];
    store.set("plan:plan-1", "comments", comments);
    const draft = {
      ...store.capture("plan:plan-1", "command-1"),
      reopen: { kind: "plan", taskId: "task-1", planId: "plan-1" },
    };
    expect(draft).toMatchObject({ ownerRef: "plan:plan-1", values: { comments } });
    // A persisted rejection can be refused after the source draft is gone.
    store.reset();
    const otherComments = [{ id: "other", quote: "Another plan", body: "Independent draft" }];
    store.set("plan:plan-2", "comments", otherComments);
    const first = entry({ kind: "rejectPlan", draft });
    must(mocks.refused, "refusal listener missing")(first, "refused");
    expect(inlineReopen).not.toHaveBeenCalled();
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith(draft.reopen, {
      projectId: "project-1",
    });
    expect(store.get("plan:plan-1")).toEqual({ comments });
    expect(store.get("plan:plan-2")).toEqual({ comments: otherComments });
    for (const invalidate of [mocks.invalidate.actions, mocks.invalidate.validationSlice]) {
      expect(invalidate).toHaveBeenCalledExactlyOnceWith({
        projectId: "project-1",
        taskId: "task-1",
      });
    }
    vi.clearAllMocks();

    const retry = entry({ kind: "rejectPlan", commandId: "command-2", draft });
    commandOverlay.put(retry);
    commandOverlay.accept(
      retry.commandId,
      outcome({ kind: "rejectPlan", commandId: retry.commandId, settleBy: "event" }),
      Date.now(),
    );
    commandOverlay.observeChat({
      taskId: "task-1",
      eventIds: ["rejected-event"],
      commandIds: [retry.commandId],
    });
    expect(mocks.invalidate.planSlice).toHaveBeenCalledOnce();
    expect(store.get("plan:plan-1")).toEqual({});
    expect(store.get("plan:plan-2")).toEqual({ comments: otherComments });
    expect(mocks.open).not.toHaveBeenCalled();
  });
});
