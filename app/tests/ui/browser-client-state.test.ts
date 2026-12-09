import { describe, expect, it } from "vitest";
import { settleOpen } from "@/hooks/use-edge-drawer-gesture";
import { isTaskChatCaughtUp, taskSyncParts, taskSyncShownParts } from "@/lib/task-catchup";

/**
 * Unit tests for the pure `settleOpen` release-decision helper used by
 * `useEdgeDrawerGesture`. The Vitest environment is "node" (no jsdom), so we
 * only test the deterministic, side-effect-free helper — not the touch hook.
 */

describe("settleOpen", () => {
  describe("distance threshold (no velocity)", () => {
    it("settles open past the halfway point", () => {
      expect(settleOpen({ progress: 0.6, velocity: 0, side: "left" })).toBe(true);
      expect(settleOpen({ progress: 0.6, velocity: 0, side: "right" })).toBe(true);
    });

    it("settles closed before the halfway point", () => {
      expect(settleOpen({ progress: 0.4, velocity: 0, side: "left" })).toBe(false);
      expect(settleOpen({ progress: 0.4, velocity: 0, side: "right" })).toBe(false);
    });

    it("treats exactly half as closed (must exceed 0.5)", () => {
      expect(settleOpen({ progress: 0.5, velocity: 0, side: "left" })).toBe(false);
    });
  });

  describe("velocity fling overrides distance", () => {
    it("left: a strong rightward fling opens even from a tiny drag", () => {
      expect(settleOpen({ progress: 0.1, velocity: 0.5, side: "left" })).toBe(true);
    });

    it("left: a strong leftward fling closes even from a near-open drag", () => {
      expect(settleOpen({ progress: 0.9, velocity: -0.5, side: "left" })).toBe(false);
    });

    it("right: a strong leftward fling opens (right drawer opens moving left)", () => {
      expect(settleOpen({ progress: 0.1, velocity: -0.5, side: "right" })).toBe(true);
    });

    it("right: a strong rightward fling closes", () => {
      expect(settleOpen({ progress: 0.9, velocity: 0.5, side: "right" })).toBe(false);
    });

    it("a gentle flick below the fling threshold falls back to distance", () => {
      // |0.2| < 0.35 fling threshold → distance decides.
      expect(settleOpen({ progress: 0.7, velocity: 0.2, side: "left" })).toBe(true);
      expect(settleOpen({ progress: 0.3, velocity: 0.2, side: "left" })).toBe(false);
    });
  });
});

const E100 = "01AAAAAAAAAAAAAAAAAAAAA100";
const E200 = "01AAAAAAAAAAAAAAAAAAAAA200";

describe("isTaskChatCaughtUp", () => {
  it("is NOT caught up while the initial snapshot is still loading", () => {
    expect(
      isTaskChatCaughtUp({
        snapshotPending: true,
        latestEventId: undefined,
        latestReceivedEventId: null,
        wsConnectionState: "open",
      }),
    ).toBe(false);
  });

  it("is caught up when the settled snapshot reports no target (empty task or errored snapshot)", () => {
    // Snapshot settled (not pending) with no latestEventId — nothing to wait for.
    expect(
      isTaskChatCaughtUp({
        snapshotPending: false,
        latestEventId: null,
        latestReceivedEventId: null,
        wsConnectionState: "open",
      }),
    ).toBe(true);
    // undefined (e.g. snapshot query errored, no data) behaves the same.
    expect(
      isTaskChatCaughtUp({
        snapshotPending: false,
        latestEventId: undefined,
        latestReceivedEventId: null,
        wsConnectionState: "open",
      }),
    ).toBe(true);
  });

  it("is caught up once the latest received event reaches the target", () => {
    expect(
      isTaskChatCaughtUp({
        snapshotPending: false,
        latestEventId: E100,
        latestReceivedEventId: E100,
        wsConnectionState: "open",
      }),
    ).toBe(true);
    // Live events beyond the target keep it caught up (lexicographic compare).
    expect(
      isTaskChatCaughtUp({
        snapshotPending: false,
        latestEventId: E100,
        latestReceivedEventId: E200,
        wsConnectionState: "open",
      }),
    ).toBe(true);
  });

  it("is NOT caught up while the backlog is still streaming on a live socket", () => {
    expect(
      isTaskChatCaughtUp({
        snapshotPending: false,
        latestEventId: E200,
        latestReceivedEventId: E100,
        wsConnectionState: "open",
      }),
    ).toBe(false);
    expect(
      isTaskChatCaughtUp({
        snapshotPending: false,
        latestEventId: E200,
        latestReceivedEventId: null,
        wsConnectionState: "reconnecting",
      }),
    ).toBe(false);
  });

  it("degrades to caught up (no permanent Syncing) when the socket is dead/idle before reaching the target", () => {
    // Regression guard: dead /ws/ui socket (idle after a 1008 policy close) must
    // NOT hang the chat's status line on "Syncing".
    expect(
      isTaskChatCaughtUp({
        snapshotPending: false,
        latestEventId: E200,
        latestReceivedEventId: E100,
        wsConnectionState: "idle",
      }),
    ).toBe(true);
    expect(
      isTaskChatCaughtUp({
        snapshotPending: false,
        latestEventId: E200,
        latestReceivedEventId: null,
        wsConnectionState: "idle",
      }),
    ).toBe(true);
  });
});

describe("task sync parts", () => {
  it("names the conversation first, then each pending path's part once in a fixed order", () => {
    expect(
      taskSyncParts({
        conversationPending: true,
        pendingPaths: [
          "task.snapshot",
          "task.actions",
          "task.planSlice",
          "task.documentsSlice",
          "task.joinableRolesSlice",
        ],
      }),
    ).toEqual(["conversation", "task", "plan", "documents", "roles"]);
    expect(
      taskSyncParts({
        conversationPending: false,
        pendingPaths: ["task.taskMetaSlice", "task.agentSlice", "task.findingDecisionCards"],
      }),
    ).toEqual(["agents", "decisions", "settings"]);
    expect(taskSyncParts({ conversationPending: false, pendingPaths: [] })).toEqual([]);
  });

  it("names only the conversation once the visit has synced", () => {
    const syncParts = taskSyncParts({
      conversationPending: true,
      pendingPaths: ["task.artifactSlice"],
    });
    expect(taskSyncShownParts({ synced: true, syncParts })).toEqual(["conversation"]);
    expect(taskSyncShownParts({ synced: false, syncParts })).toEqual(["conversation", "artifacts"]);
  });
});
