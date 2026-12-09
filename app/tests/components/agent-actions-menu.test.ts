import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentMenuGates, type AgentMenuGateInput } from "@/components/agent-actions-menu";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildAgentStatusLine,
  displayedWorkingActivity,
  formatActivityElapsed,
  type HoldTracker,
  nextHoldTracker,
  formatSpawnRetry,
  formatStartingElapsed,
  stubWorkingLabel,
  STUB_WORKING_WORDS,
  buildTaskSyncStatusLine,
  visibleElapsed,
} from "@/components/agent-status-line";
import {
  startingDetail,
  reconcileSpawnProgress,
  parseSpawnProgress,
  type SpawnProgress,
} from "@/lib/spawn-progress";
import { activityItemSummary } from "@/components/chat/activity-cluster";

describe("agent-actions-menu", () => {
  /**
   * `agentMenuGates` — which actions the per-agent `⋯` menu offers.
   *
   * The case that motivated pulling this out: a row left at `working` with no
   * process after its process was stopped. It matched neither the old `live` gate nor
   * `canStart`, so the menu showed only Interrupt — which the runtime rejects
   * with `unknown agent`, leaving no way to clear the row from the UI at all.
   */

  const row = (overrides: Partial<AgentMenuGateInput> = {}): AgentMenuGateInput => ({
    state: "working",
    hasProcess: true,
    runtimeId: "runtime-1",
    runtimeConnected: true,
    ...overrides,
  });

  describe("agentMenuGates", () => {
    it.each(["unknown", "errored", "idle", "working", "dreaming"])(
      "offers no execution actions for paused %s, even with physical process evidence",
      (state) => {
        const agent = row({ state, hasProcess: true, executionPaused: true });
        const gates = agentMenuGates(agent);
        expect(gates).toMatchObject({
          canStart: false,
          canStop: false,
          canInterrupt: false,
          live: false,
        });
        expect(gates.hasLiveProcess).toBe(
          agentMenuGates({ ...agent, executionPaused: false }).hasLiveProcess,
        );
        expect(agent.hasProcess).toBe(true);
      },
    );

    it("keeps a paused stopped agent from bypassing task-level resume", () => {
      const stopped = row({ state: "unknown", hasProcess: false, executionPaused: true });
      expect(agentMenuGates(stopped)).toEqual({
        hasLiveProcess: false,
        live: false,
        canStart: false,
        canStop: false,
        canInterrupt: false,
      });
      expect(agentMenuGates({ ...stopped, executionPaused: false }).canStart).toBe(true);
    });

    it("offers Stop and hides Interrupt for a working row with no process", () => {
      expect(agentMenuGates(row({ hasProcess: false }))).toMatchObject({
        canStop: true,
        canInterrupt: false,
        canStart: false,
        live: false,
      });
    });

    it("still offers Stop when the runtime is not connected", () => {
      expect(agentMenuGates(row({ hasProcess: false, runtimeConnected: false }))).toMatchObject({
        canStop: true,
        live: false,
      });
    });

    it("offers both Stop and Interrupt for a healthy working agent", () => {
      expect(agentMenuGates(row())).toMatchObject({
        canStop: true,
        canInterrupt: true,
        live: true,
        canStart: false,
      });
    });

    it("offers Start, and nothing to stop, for a terminal row", () => {
      for (const state of ["unknown", "errored"]) {
        expect(agentMenuGates(row({ state, hasProcess: false }))).toMatchObject({
          canStart: true,
          canStop: false,
          canInterrupt: false,
        });
      }
    });

    it("reads the displayed state for Interrupt, so a starting agent can be interrupted", () => {
      expect(agentMenuGates(row({ state: "idle", displayState: "starting" }))).toMatchObject({
        canInterrupt: true,
      });
    });
  });
});

describe("agent-status-line", () => {
  describe("buildTaskSyncStatusLine", () => {
    it("keeps the agent controls beside Syncing and folds the third part on into N more", () => {
      const parts = ["conversation", "task", "plan", "todos", "results", "artifacts", "agents"];
      const html = renderToStaticMarkup(
        buildTaskSyncStatusLine({
          actions: createElement("button", { "data-testid": "agent-menu" }),
          parts,
          pendingPaths: "task.snapshot",
          conversationPending: true,
        }),
      );
      expect(html).toMatch(/role="status"[^>]*>Syncing<\/span><button data-testid="agent-menu">/);
      expect(html).toContain("conversation · task · 5 more");
      expect(html).not.toContain("plan");
      expect(html).not.toContain("truncate");
    });

    it.each([
      [["conversation", "task", "plan"], "conversation · task · 1 more"],
      [["conversation", "task"], "conversation · task"],
      [["plan"], "plan"],
    ])("names %j as %s", (parts, text) => {
      const html = renderToStaticMarkup(
        buildTaskSyncStatusLine({ parts, pendingPaths: "", conversationPending: false }),
      );
      expect(html).toContain(`>${text}</p>`);
    });

    it("puts the actions where the agent line does, so a swap keeps them mounted", () => {
      interface Props {
        children?: ReactNode;
      }
      /** Element type, key and child index along the path to `target`, as React reconciles it. */
      const pathTo = (node: ReactNode, target: ReactElement): string[] | null => {
        if (node === target) return [];
        if (!isValidElement<Props>(node)) return null;
        const children = ([] as ReactNode[]).concat(node.props.children);
        for (const [index, child] of children.entries()) {
          const rest = pathTo(child, target);
          if (rest) return [`${String(node.type)}#${node.key ?? ""}@${index}`, ...rest];
        }
        return null;
      };
      const actions = createElement("button", { "data-testid": "agent-menu" });
      const sync = buildTaskSyncStatusLine({
        actions,
        parts: ["plan"],
        pendingPaths: "task.planSlice",
        conversationPending: false,
      });
      const lines = [
        buildAgentStatusLine("working", "Tool · Read", actions),
        buildAgentStatusLine("idle", null, actions, undefined, undefined, "Stopping…"),
        buildAgentStatusLine("starting", null, actions, undefined, undefined, null, {
          text: "Cloning 40%",
          since: null,
        }),
      ];
      const expected = pathTo(sync, actions);
      expect(expected).toEqual(["div#@0", "span#@2"]);
      for (const line of lines) expect(pathTo(line, actions)).toEqual(expected);
    });
  });

  describe("buildAgentStatusLine", () => {
    it("keeps a working command on one truncatable line and exposes the full detail", () => {
      const detail = "Testing · pnpm test tests/engine/a-very-long-test-name.test.ts";
      const html = renderToStaticMarkup(
        createElement("div", null, buildAgentStatusLine("working", detail)),
      );

      expect(html).toContain("min-w-0");
      expect(html).toContain("truncate whitespace-nowrap");
      expect(html).toContain(`title="${detail}"`);
      expect(html).toContain(detail);
    });

    // The provider goes quiet for most of a turn, so a detail row that renders
    // only when there is a detail spends the turn appearing and disappearing.
    // Same height either way, and the counter always has somewhere to sit.
    it("keeps a second row while working, with or without something to name", () => {
      const since = "2026-05-04T10:00:00.000Z";
      const withDetail = renderToStaticMarkup(
        createElement(
          "div",
          null,
          buildAgentStatusLine("working", "Tool · Read", undefined, null, since),
        ),
      );
      const withoutDetail = renderToStaticMarkup(
        createElement("div", null, buildAgentStatusLine("working", null, undefined, null, since)),
      );

      expect(withDetail).toContain("Tool · Read");
      expect(STUB_WORKING_WORDS.some((w) => withoutDetail.includes(w))).toBe(true);
      for (const html of [withDetail, withoutDetail]) {
        expect(html).toContain("truncate whitespace-nowrap");
      }
      // The stub is never a title attribute — there is no full text behind it.
      expect(withoutDetail).not.toContain("title=");
    });

    it("names the stub word from the start time, so server and client agree", () => {
      const since = "2026-05-04T10:00:00.000Z";
      expect(stubWorkingLabel(since)).toBe(stubWorkingLabel(since));
      expect(STUB_WORKING_WORDS).toContain(stubWorkingLabel(since));
      // No start time at all still renders a word rather than an empty row.
      expect(STUB_WORKING_WORDS).toContain(stubWorkingLabel(null));
    });

    it("shows a pending command label in place of the state label", () => {
      const html = renderToStaticMarkup(
        createElement(
          "div",
          null,
          buildAgentStatusLine("unknown", null, undefined, null, null, "Starting…"),
        ),
      );

      expect(html).toContain('<span role="status">Starting</span>');
      expect(html).not.toContain("Not running");
      expect(html.split("Starting")).toHaveLength(2);
    });

    it("holds a blank second row for a state with nothing to add", () => {
      for (const state of ["idle", "exited", "errored", "unknown"] as const) {
        const html = renderToStaticMarkup(
          createElement("div", null, buildAgentStatusLine(state, null)),
        );
        expect(STUB_WORKING_WORDS.some((w) => html.includes(w))).toBe(false);
        expect(html).toContain('data-testid="status-line-placeholder"');
        expect(html).toContain('aria-hidden="true"');
      }
    });

    it("renders exactly two rows in every state", () => {
      const since = "2026-05-04T10:00:00.000Z";
      const lines = [
        buildAgentStatusLine("idle", null),
        buildAgentStatusLine("working", null, undefined, null, since),
        buildAgentStatusLine("starting", null, undefined, null, null, null, {
          text: "Cloning repository",
          since,
        }),
        buildAgentStatusLine("errored", null, undefined, {
          detail: "nudge_loop",
          providerMessage: null,
        }),
        buildAgentStatusLine(
          "errored",
          null,
          undefined,
          null,
          null,
          null,
          undefined,
          "2099-01-01T00:00:00.000Z",
        ),
      ];
      for (const line of lines) {
        const html = renderToStaticMarkup(createElement("div", null, line));
        expect(html.match(/<p /g)).toHaveLength(1);
        expect(html).toContain("min-h-[1lh]");
      }
    });

    // The countdown is effect-only, like the elapsed counters: the server markup
    // carries the phase it replaces, and no clock-derived text.
    it("keeps the spawn phase in the server render of a scheduled retry", () => {
      const html = renderToStaticMarkup(
        createElement(
          "div",
          null,
          buildAgentStatusLine(
            "starting",
            null,
            undefined,
            null,
            null,
            null,
            { text: "Cloning repository", since: null },
            "2099-01-01T00:00:00.000Z",
          ),
        ),
      );
      expect(html).toContain("Cloning repository");
      expect(html).not.toContain("Retrying at");
      expect(html).not.toContain('data-testid="spawn-retry"');
    });

    it("tints only a broken agent red — a stopped one is an absence, not a crash", () => {
      for (const state of ["errored", "exited-error"] as const) {
        const html = renderToStaticMarkup(
          createElement("div", null, buildAgentStatusLine(state, null)),
        );
        expect(html).toContain("text-destructive/70");
      }
      // `unknown` reads "Not running" and `disconnected` reads "Agent exited";
      // both are simply gone, and the agent's own dot draws nothing for them.
      for (const state of ["unknown", "disconnected", "exited", "idle"] as const) {
        const html = renderToStaticMarkup(
          createElement("div", null, buildAgentStatusLine(state, null)),
        );
        expect(html).not.toContain("text-destructive/70");
      }
    });

    it("shows a cause only where there is an error to have caused it", () => {
      // One gate for the tint and the cause. A detail reaching a non-error state
      // could only be one scanned back past a socket drop, and a clean exit has
      // no cause at all — neither should print an explanation under "Done".
      for (const state of ["errored", "exited-error"] as const) {
        const html = renderToStaticMarkup(
          createElement(
            "div",
            null,
            buildAgentStatusLine(state, null, undefined, {
              detail: "execution_repo_invalidated",
              providerMessage: null,
            }),
          ),
        );
        expect(html).toContain("Execution repository changed");
      }
      for (const state of ["disconnected", "unknown", "exited", "idle"] as const) {
        const html = renderToStaticMarkup(
          createElement(
            "div",
            null,
            buildAgentStatusLine(state, null, undefined, {
              detail: "execution_repo_invalidated",
              providerMessage: null,
            }),
          ),
        );
        expect(html).not.toContain("Execution repository changed");
      }
    });

    it("pulses the bar for a live agent and settles it for a stopped one", () => {
      for (const state of ["working", "idle", "exited"] as const) {
        const html = renderToStaticMarkup(
          createElement("div", null, buildAgentStatusLine(state, null)),
        );
        // Only `starting` and `dreaming` animate: `working` is a settled solid
        // green, matching the dot's marks exactly.
        expect(html.includes("pulse-soft")).toBe(false);
      }
      for (const state of ["starting", "dreaming"] as const) {
        const html = renderToStaticMarkup(
          createElement("div", null, buildAgentStatusLine(state, null)),
        );
        expect(html).toContain("pulse-soft");
      }
    });

    it("leaves explanatory error detail wrapping normally", () => {
      const html = renderToStaticMarkup(
        createElement(
          "div",
          null,
          buildAgentStatusLine("errored", null, undefined, {
            detail: "nudge_loop",
            providerMessage: null,
          }),
        ),
      );

      expect(html).toContain("Stuck in a loop — send a message to recover");
      expect(html).not.toContain("truncate whitespace-nowrap");
      expect(html).not.toContain("title=");
    });

    it("tells a repository-fenced agent what happened and what Start will cost", () => {
      const html = renderToStaticMarkup(
        createElement(
          "div",
          null,
          buildAgentStatusLine("errored", null, undefined, {
            detail: "execution_repo_invalidated",
            providerMessage: null,
          }),
        ),
      );

      // The whole sentence, not a truncated head: the remedy is the second half.
      expect(html).toContain("Execution repository changed");
      expect(html).toContain("this session can&#x27;t be resumed");
      expect(html).toContain("Start begins a fresh session against the current repository.");
      // Never the raw enum, which is what this surface showed before.
      expect(html).not.toContain("execution_repo_invalidated");
      expect(html).not.toContain("truncate whitespace-nowrap");
    });
  });

  // A retracted tool label is held only for a retraction that arrived live:
  // `events` fills asynchronously, so a new key alone proves nothing.
  describe("nextHoldTracker", () => {
    const obs = (o: Partial<HoldTracker> = {}): HoldTracker => ({
      agentId: 1,
      key: null,
      tailId: null,
      settled: true,
      ...o,
    });
    const run = (steps: HoldTracker[]) => {
      let tracker: HoldTracker | null = null;
      return steps.map((step) => {
        const next = nextHoldTracker(tracker, step);
        tracker = next.tracker;
        return next.startHold;
      });
    };

    it("does not hold history that arrives with catch-up after an empty mount", () => {
      expect(
        run([
          obs({ settled: false }),
          obs({ key: "e05", tailId: "e09", settled: true }),
          obs({ key: "e05", tailId: "e09", settled: true }),
        ]),
      ).toEqual([false, false, false]);
    });

    it("holds a live retraction appended past the tail", () => {
      expect(run([obs({ tailId: "e09" }), obs({ key: "e10", tailId: "e10" })])).toEqual([
        false,
        true,
      ]);
    });

    it("does not hold a retraction merged in below the tail", () => {
      expect(run([obs({ tailId: "e09" }), obs({ key: "e04", tailId: "e09" })])).toEqual([
        false,
        false,
      ]);
    });

    it("does not hold across an agent switch", () => {
      expect(
        run([obs({ agentId: 1, tailId: "e09" }), obs({ agentId: 2, key: "e10", tailId: "e10" })]),
      ).toEqual([false, false]);
    });

    it("does not hold while the chat is not settled", () => {
      expect(
        run([obs({ tailId: "e09" }), obs({ key: "e10", tailId: "e10", settled: false })]),
      ).toEqual([false, false]);
    });

    // Accepted bound: a resumed replay after a stale-low persisted target looks
    // like a live tail append, so it holds — for WORKING_ACTIVITY_HOLD_MS at most.
    it("holds a resumed replay appended past a stale-low target", () => {
      expect(
        run([
          obs({ key: null, tailId: "e05", settled: true }),
          obs({ key: "e07", tailId: "e08", settled: true }),
        ]),
      ).toEqual([false, true]);
    });
  });

  describe("displayedWorkingActivity", () => {
    const held = {
      activity: { type: "tool_call" as const, detail: "Bash" },
      since: "2026-05-04T10:00:00.000Z",
      key: "e10",
    };
    const snapshot = { activity: null, since: "2026-05-04T10:00:01.000Z", held };

    it("shows the held label only for the matching key", () => {
      expect(displayedWorkingActivity(snapshot, "e10")).toEqual({
        activity: held.activity,
        since: held.since,
        held: true,
      });
      expect(displayedWorkingActivity(snapshot, "e03")).toEqual({
        activity: null,
        since: held.since,
        held: false,
      });
      expect(displayedWorkingActivity(snapshot, null)?.activity).toBeNull();
    });

    it("anchors at the snapshot's own start without a retraction", () => {
      expect(
        displayedWorkingActivity({ activity: null, since: "2026-05-04T10:00:05.000Z" }, null),
      ).toEqual({ activity: null, since: "2026-05-04T10:00:05.000Z", held: false });
      expect(displayedWorkingActivity(null, "e10")).toBeNull();
    });

    it("marks the held detail row for the e2e hook", () => {
      const html = renderToStaticMarkup(
        createElement(
          "div",
          null,
          buildAgentStatusLine(
            "working",
            "Tool · Bash",
            undefined,
            null,
            held.since,
            null,
            undefined,
            null,
            true,
          ),
        ),
      );
      expect(html).toContain('data-testid="working-detail"');
      expect(html).toContain('data-held="true"');
    });
  });

  describe("formatSpawnRetry", () => {
    const now = Date.parse("2026-11-09T06:00:00.000Z");

    it("names the due time and counts down to it", () => {
      const text = formatSpawnRetry("2026-11-09T06:01:32.000Z", now);
      const at = new Date("2026-11-09T06:01:32.000Z").toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
      });
      expect(text).toBe(`Retrying at ${at} · 1m 32s`);
      expect(formatSpawnRetry("2026-11-09T06:00:30.000Z", now)).toMatch(/ · 30s$/);
    });

    it("shows nothing once the retry is due or for an unreadable instant", () => {
      expect(formatSpawnRetry("2026-11-09T06:00:00.000Z", now)).toBeNull();
      expect(formatSpawnRetry("2026-11-09T05:59:00.000Z", now)).toBeNull();
      expect(formatSpawnRetry("not a date", now)).toBeNull();
    });
  });

  describe("formatActivityElapsed", () => {
    it("stays hidden below the visibility threshold", () => {
      expect(formatActivityElapsed(0)).toBeNull();
      expect(formatActivityElapsed(4_999)).toBeNull();
    });

    it("appears at the threshold and counts seconds up to a minute", () => {
      expect(formatActivityElapsed(5_000)).toBe("5s");
      expect(formatActivityElapsed(41_400)).toBe("41s");
      expect(formatActivityElapsed(59_999)).toBe("59s");
    });

    it("switches to minutes and pads the seconds so the width is stable", () => {
      expect(formatActivityElapsed(60_000)).toBe("1m 00s");
      expect(formatActivityElapsed(96_000)).toBe("1m 36s");
      expect(formatActivityElapsed(221_000)).toBe("3m 41s");
      expect(formatActivityElapsed(3_599_999)).toBe("59m 59s");
    });

    it("switches to hours at the hour boundary", () => {
      expect(formatActivityElapsed(3_600_000)).toBe("1h 00m");
      expect(formatActivityElapsed(3_840_000)).toBe("1h 04m");
    });

    // A viewer whose clock is behind the server's would otherwise see a negative
    // or absurd duration. Nothing is better than a wrong number here: the whole
    // point of the counter is telling a live compaction from a dead agent.
    it("shows nothing for negative or implausible durations", () => {
      expect(formatActivityElapsed(-1_000)).toBeNull();
      expect(formatActivityElapsed(24 * 60 * 60 * 1000 + 1)).toBeNull();
      expect(formatActivityElapsed(Number.NaN)).toBeNull();
      expect(formatActivityElapsed(Number.POSITIVE_INFINITY)).toBeNull();
    });
  });

  describe("elapsed counter rendering", () => {
    const detail = "Compacting conversation";
    const hoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();

    // The counter is filled in by an effect, never during render, so the server
    // markup carries no duration at all. That is what makes hydration safe: there
    // is no clock in the render path for a formatting boundary to land between.
    it("renders no duration on the server, however old the activity is", () => {
      const html = renderToStaticMarkup(
        createElement(
          "div",
          null,
          buildAgentStatusLine("working", detail, undefined, null, hoursAgo),
        ),
      );

      expect(html).toContain(detail);
      expect(html).not.toContain("3h");
      expect(html).not.toContain("tabular-nums");
    });

    it("keeps the detail truncatable and titled when a start time is present", () => {
      const html = renderToStaticMarkup(
        createElement(
          "div",
          null,
          buildAgentStatusLine("working", detail, undefined, null, hoursAgo),
        ),
      );

      expect(html).toContain("truncate whitespace-nowrap");
      expect(html).toContain(`title="${detail}"`);
    });

    it("renders the same markup when no start time is given", () => {
      const withSince = renderToStaticMarkup(
        createElement("div", null, buildAgentStatusLine("working", detail, undefined, null, null)),
      );
      const without = renderToStaticMarkup(
        createElement("div", null, buildAgentStatusLine("working", detail)),
      );

      expect(withSince).toBe(without);
    });
  });

  // React keeps `ActivityElapsed` mounted when only its `since` prop changes, and
  // the effect that recomputes runs after the paint. Without this guard, a tool
  // call starting right after a ten-minute compaction would render "10m 00s"
  // beside its own name for one frame.
  describe("visibleElapsed", () => {
    it("shows the tick that belongs to the activity on screen", () => {
      const since = "2026-05-04T10:00:00.000Z";
      expect(visibleElapsed({ since, text: "10m 00s" }, since)).toBe("10m 00s");
    });

    it("shows nothing while the tick still belongs to the previous activity", () => {
      expect(
        visibleElapsed(
          { since: "2026-05-04T10:00:00.000Z", text: "10m 00s" },
          "2026-05-04T10:10:00.000Z",
        ),
      ).toBeNull();
    });

    it("shows nothing before the first tick lands", () => {
      const since = "2026-05-04T10:00:00.000Z";
      expect(visibleElapsed({ since, text: null }, since)).toBeNull();
    });
  });
});

describe("activity-cluster-summary", () => {
  describe("activityItemSummary", () => {
    it("names a dreaming row as dreaming", () => {
      expect(
        activityItemSummary({
          type: "event",
          idx: 0,
          ev: {
            id: "e1",
            kind: "dreaming",
            createdAt: "2026-07-14T10:00:00.000Z",
            agentId: 7,
          },
        }),
      ).toBe("dreaming");
    });
  });
});

describe("spawn preparation status", () => {
  const now = Date.parse("2026-11-06T12:00:01.000Z");
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const agent = {
    id: 42,
    state: "unknown",
    stopReason: null,
    runtimeId: "rt",
    hasProcess: false,
    executionGeneration: 1,
    spawnIncarnationId: "spawn-1",
    spawnTerminal: false,
    startRequestedAt: "2026-11-06T12:00:00.000Z",
    startPending: false,
    hasStartOwner: true,
  } as const;
  const frame: SpawnProgress = {
    receivedAt: now,
    type: "spawnProgress",
    agentId: 42,
    executionGeneration: 1,
    spawnIncarnationId: "spawn-1",
    phase: "cloning",
    percent: 37,
  };

  it.each([
    ["cloning", 37, "Cloning 37%"],
    ["fetching", 98, "Fetching 98%"],
    ["cloning", undefined, "Cloning"],
    ["fetching", undefined, "Fetching"],
    ["launching", undefined, "Launching"],
  ] as const)("formats %s with percent %s", (phase, percent, text) => {
    expect(startingDetail(agent, { ...frame, phase, percent })).toEqual({
      text,
      since: agent.startRequestedAt,
    });
  });

  it("keeps an elapsed origin without inventing detail before telemetry arrives", () => {
    expect(startingDetail(agent, undefined)).toEqual({ text: null, since: agent.startRequestedAt });
    expect(
      startingDetail({ ...agent, startRequestedAt: new Date(agent.startRequestedAt) }, frame),
    ).toEqual(startingDetail(agent, frame));
    const now = Date.parse(agent.startRequestedAt);
    expect(formatStartingElapsed(agent.startRequestedAt, now)).toBe("0s");
    expect(formatStartingElapsed(agent.startRequestedAt, now + 2_000)).toBe("2s");
    expect(formatStartingElapsed(agent.startRequestedAt, now + 61_000)).toBe("1m 01s");
    expect(formatStartingElapsed(agent.startRequestedAt, now - 1000)).toBe("0s");
    expect(formatStartingElapsed("invalid", now)).toBeNull();
  });

  it.each([
    { hasProcess: true },
    { spawnTerminal: true },
    { spawnIncarnationId: "spawn-2" },
    { executionGeneration: 2 },
  ])("drops obsolete progress for %j", (change) => {
    const row = { ...agent, ...change };
    const frames = new Map([[agent.id, frame]]);
    expect(startingDetail(row, frame).text).toBeNull();
    expect(reconcileSpawnProgress(frames, [row]).size).toBe(0);
    expect(reconcileSpawnProgress(frames, [agent])).toBe(frames);
  });

  it("keeps detail separate from the live label and hides it under a stop command", () => {
    const render = (command: string | null) =>
      renderToStaticMarkup(
        createElement(
          "div",
          null,
          buildAgentStatusLine(
            "starting",
            null,
            undefined,
            null,
            null,
            command,
            startingDetail(agent, frame),
          ),
        ),
      );
    const html = render(null);
    expect(html).toContain('role="status">Starting</span>');
    const detailTag = /<p([^>]*data-testid="starting-detail"[^>]*)>/.exec(html)?.[1];
    expect(detailTag).toBeDefined();
    expect(detailTag).not.toMatch(/role=|aria-live=/);
    expect(render("Stopping…")).toContain('role="status">Stopping</span>');
    expect(render("Stopping…")).not.toContain("Cloning");
    expect(render("Starting…")).toContain("Cloning 37%");
  });

  it("validates raw telemetry before storing it outside the event journal", () => {
    const wireFrame = { ...frame, agentId: String(frame.agentId) };
    expect(parseSpawnProgress(wireFrame)).toEqual(frame);
    expect(parseSpawnProgress({ ...wireFrame, agentId: "not-an-id" })).toBeNull();
    expect(parseSpawnProgress({ ...wireFrame, agentId: "9007199254740992" })).toBeNull();
    expect(parseSpawnProgress({ ...wireFrame, percent: 101 })).toBeNull();
    expect(parseSpawnProgress({ ...wireFrame, phase: "worktree" })).toBeNull();
  });
});
