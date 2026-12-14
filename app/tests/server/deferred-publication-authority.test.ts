/**
 * A deferred task-event publication runs after the outer commit, so it drops
 * the runtime session authority: a takeover between commit and drain must not
 * hide a row that already committed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDb } from "@/server/db/client";
import type { events } from "@/server/db/schema";
import { publishInsertedTaskEvent, publishInsertedTaskEventToUi } from "@/server/engine/events";
import { withDeferredSpawnDispatch } from "@/server/engine/spawn-repair";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { publishUiTaskEvent, publishUiTaskEventInTransaction } from "@/server/ui/hub";

vi.mock("@/server/ui/hub", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/ui/hub")>()),
  publishUiTaskEvent: vi.fn(() => Promise.resolve()),
  publishUiTaskEventInTransaction: vi.fn(() => Promise.resolve()),
}));

vi.mock("@/server/engine/user-signals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/user-signals")>()),
  publishCommittedTaskMutationWithoutPreImage: vi.fn(() => Promise.resolve()),
}));

// Distinct stub handles: the tests compare them by identity only.
const root = {} as AppDb;
const tx = {} as AppDb;

/** An authority whose session was superseded: every fenced run refuses. */
function supersededAuthority() {
  const authority = sessionAuthority("runtime-1", "connection-1", 1);
  const runFenced = vi.spyOn(authority, "runFenced").mockResolvedValue(undefined);
  return { authority, runFenced };
}

const row: typeof events.$inferSelect = {
  id: "01JZZZZZZZZZZZZZZZZZZZZZZZ",
  taskId: "task-1",
  agentId: null,
  channelId: null,
  eventType: "SystemInput",
  source: "system",
  payload: { type: "SystemInput", kind: "review_notice", text: "hello" },
  dedupeKey: null,
  followupInputEnqueuedAt: null,
  followupRepairAt: null,
  followupRepairClaimToken: null,
  followupRepairClaimUntil: null,
  followupRetryAttempts: 0,
  followupRetryFirstFailedAt: null,
  followupRetryNotBefore: null,
  followupRetryGaveUpAt: null,
  followupRetryLastError: null,
  lifecycleSubjectKind: null,
  lifecycleTaskId: null,
  lifecycleAgentId: null,
  previousLifecycleEventId: null,
  createdAt: new Date(0),
};

describe("deferred task-event publication authority", () => {
  beforeEach(() => {
    vi.mocked(publishUiTaskEvent).mockClear();
    vi.mocked(publishUiTaskEventInTransaction).mockClear();
    vi.mocked(publishCommittedTaskMutationWithoutPreImage).mockClear();
  });

  it.each([
    ["publishInsertedTaskEvent", publishInsertedTaskEvent, 1],
    ["publishInsertedTaskEventToUi", publishInsertedTaskEventToUi, 0],
  ] as const)("%s publishes from the drain after a takeover", async (_name, publish, tails) => {
    const { authority, runFenced } = supersededAuthority();
    await withDeferredSpawnDispatch(root, async () => {
      expect(await publish(tx, row, authority)).toBe(true);
      expect(publishUiTaskEvent).not.toHaveBeenCalled();
    });
    expect(runFenced).not.toHaveBeenCalled();
    expect(publishUiTaskEventInTransaction).not.toHaveBeenCalled();
    expect(publishUiTaskEvent).toHaveBeenCalledExactlyOnceWith(root, row);
    const tailCalls = vi.mocked(publishCommittedTaskMutationWithoutPreImage).mock.calls;
    expect(tailCalls).toHaveLength(tails);
    for (const call of tailCalls) {
      expect(call[0]).toBe(root);
      expect(call[2]).toBeUndefined();
    }
  });

  it("keeps the authority outside a deferred scope", async () => {
    const { authority, runFenced } = supersededAuthority();
    expect(await publishInsertedTaskEvent(root, row, authority)).toBe(false);
    expect(runFenced).toHaveBeenCalledOnce();
    expect(publishUiTaskEvent).not.toHaveBeenCalled();
  });
});

describe("committed wire event publication", () => {
  it("publishes after takeover without consulting the old session", async () => {
    vi.mocked(publishUiTaskEvent).mockClear();
    const { authority, runFenced } = supersededAuthority();
    expect(await publishInsertedTaskEventToUi(root, row, authority)).toBe(true);
    expect(runFenced).not.toHaveBeenCalled();
    expect(publishUiTaskEvent).toHaveBeenCalledExactlyOnceWith(root, row);
  });
});
