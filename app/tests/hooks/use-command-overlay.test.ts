import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandOverlayEntry } from "@/lib/command-contract";

const hooks = vi.hoisted(() => ({
  external: vi.fn<
    (
      subscribe: (listener: () => void) => () => void,
      snapshot: () => readonly CommandOverlayEntry[],
      serverSnapshot: () => readonly CommandOverlayEntry[],
    ) => readonly CommandOverlayEntry[]
  >((_subscribe, snapshot) => snapshot()),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useSyncExternalStore: hooks.external,
  useMemo: <T>(read: () => T) => read(),
  useEffect: () => {
    /* The store contract does not mount reconciliation. */
  },
}));

import {
  useCommandOverlay,
  useChatCommandOverlay,
  useQuestionCommandOverlay,
  usePlanCommandOverlay,
  useResultCommandOverlay,
  useAgentCommandOverlay,
} from "@/hooks/use-command-overlay";
import { commandOverlay } from "@/lib/command-overlay";
import { CommandOutbox, commandFailure } from "@/lib/command-outbox";
import { command, commandStorage, deferred, outcome } from "../helpers/client-commands";
import { must } from "../helpers/assert";

let box: CommandOutbox;
beforeEach(() => {
  commandOverlay.reset();
  hooks.external.mockClear();
  box = new CommandOutbox({
    userId: "user-1",
    storage: commandStorage().storage,
    transport: {
      send: vi.fn(() => Promise.resolve(outcome())),
      lookup: vi.fn(() => Promise.resolve(null)),
      failure: commandFailure,
    },
  });
});
afterEach(() => {
  box.stop();
  commandOverlay.reset();
});

// This exercises the hook's external-store contract. Browser coverage measures React commits.
describe("command surface hook snapshots", () => {
  it.each([
    ["chat", useChatCommandOverlay],
    ["question", useQuestionCommandOverlay],
    ["plan", usePlanCommandOverlay],
    ["result", useResultCommandOverlay],
    ["agent", useAgentCommandOverlay],
  ] as const)(
    "exposes saved %s commands through the subscribed snapshot",
    async (surface, useOverlay) => {
      expect(useOverlay("owner")).toEqual([]);
      const [subscribe, snapshot, serverSnapshot] = must(
        hooks.external.mock.calls[0],
        "external-store hook missing",
      );
      expect(snapshot).toBe(commandOverlay.getSnapshot);
      expect(serverSnapshot()).toEqual([]);
      const observed: (readonly CommandOverlayEntry[])[] = [];
      const unsubscribe = subscribe(() => {
        observed.push(snapshot());
      });
      const hash = deferred<string>();
      const saved = box.enqueue(command({ surface, ownerRef: "owner", requestHash: hash.promise }));
      expect(observed).toHaveLength(0);
      expect(snapshot()).toEqual([]);
      hash.resolve("hash-1");
      expect(await saved).toEqual({ ok: true, id: "command-1" });
      expect(observed[0]).toEqual([
        expect.objectContaining({
          commandId: "command-1",
          surface,
          state: "queued",
          requestHash: "hash-1",
        }),
      ]);
      expect(useOverlay("owner")).toEqual(snapshot());
      expect(useOverlay("other-owner")).toEqual([]);
      expect(useCommandOverlay(surface === "chat" ? "plan" : "chat", "owner")).toEqual([]);
      unsubscribe();
      hash.resolve("hash-1");
    },
  );
});
